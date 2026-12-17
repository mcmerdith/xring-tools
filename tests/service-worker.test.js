// Service worker: job store, who may ask for what, and the Q27 write-back decisions.
// Runs src/background/service-worker.js in a vm context with a fake chrome API.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const SW = "src/background/service-worker.js";
const EXT = "test-ext";
const FORM_URL = "https://cloud.fastbound.com/100200/Form4473s/R4/Edit/abc-123";
const NICS_URL = "https://www.cjis.gov/nics/PRServletSSO/app/x/!ECheckPortal_TabThread_1";

const plain = (o) => JSON.parse(JSON.stringify(o));
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

const BUYER = { firstName: "Test", lastName: "Tester", middle: { mode: "io", value: "E" }, suffix: "IV", ssn: "123456789" };

function boot() {
  const store = {}; // chrome.storage.session
  const env = {
    store,
    q27: [], // Q27 writes sent to the 4473 tab
    q27Reply: (m) => ({
      ok: true,
      results: { ...(m.date && { q27a: "written" }), ...(m.ntn && { q27b: "written" }), ...(m.response && { q27c: "written" }) },
    }),
    tabsCreated: [],
    alarms: {},
    badge: "",
    listeners: {},
  };
  const on = (name) => ({ addListener: (fn) => (env.listeners[name] = fn) });

  const chrome = {
    runtime: { id: EXT, onMessage: on("message") },
    storage: {
      session: {
        setAccessLevel: async () => {},
        get: async (k) => (k in store ? { [k]: plain(store[k]) } : {}),
        set: async (o) => void Object.assign(store, plain(o)),
        remove: async (k) => void delete store[k],
      },
    },
    tabs: {
      create: async (o) => {
        env.tabsCreated.push(o);
        return { id: 200 + env.tabsCreated.length };
      },
      sendMessage: async (tabId, m) => {
        env.q27.push({ tabId, ...plain(m) });
        return env.q27Reply(m);
      },
      onRemoved: on("tabRemoved"),
    },
    alarms: {
      create: async (name, o) => void (env.alarms[name] = o),
      clear: async (name) => void delete env.alarms[name],
      onAlarm: on("alarm"),
    },
    action: {
      setBadgeText: async ({ text }) => void (env.badge = text),
      setBadgeBackgroundColor: async () => {},
    },
  };

  const ctx = vm.createContext({ chrome, console: { log() {}, warn() {} }, crypto: globalThis.crypto, setTimeout });
  const run = (file) => vm.runInContext(fs.readFileSync(path.join(ROOT, file), "utf8"), ctx, { filename: file });
  ctx.importScripts = (...files) => files.forEach((f) => run(path.posix.join(path.posix.dirname(SW), f)));
  run(SW);

  /** Send a runtime message as a tab (or as the popup when `tab` is omitted). */
  env.send = (msg, tab, id = EXT) =>
    new Promise((resolve) => {
      const willRespond = env.listeners.message(msg, { id, ...(tab && { tab }) }, (r) => resolve(plain(r)));
      if (!willRespond) resolve(undefined);
    });
  env.from4473 = (msg) => env.send(msg, { id: 100, index: 3, url: FORM_URL });
  env.fromNics = (msg) => env.send(msg, { id: 201, url: NICS_URL });
  env.start = () => env.from4473({ type: "xrt/job/start", formUrl: FORM_URL, buyer: BUYER, warnings: [{ level: "manual", text: "w" }] });
  env.result = (jobId, status, extra = {}) =>
    env.fromNics({ type: "xrt/nics/result", jobId, ntn: "ABC123XYZ", status, lastName: "TESTER", firstName: "test", ...extra });
  return env;
}

test("starting a job stores it in session storage and opens the fixed NICS URL", async () => {
  const env = boot();
  const res = await env.start();
  assert.equal(res.ok, true);
  assert.equal(env.store.job.id, res.jobId);
  assert.equal(env.store.job.nicsTabId, 201);
  assert.deepEqual(plain(env.tabsCreated), [{ url: "https://www.cjis.gov/nics/PRServletSSO", index: 4, openerTabId: 100 }]);
  assert.equal(env.alarms["xrt-job-ttl"].delayInMinutes, 60);
  assert.equal(env.badge, "ON");
});

test("a job can only be started from the 4473 Edit page it names", async () => {
  const env = boot();
  const msg = { type: "xrt/job/start", formUrl: FORM_URL, buyer: BUYER };
  assert.equal((await env.fromNics(msg)).ok, false);
  assert.equal((await env.send(msg)).ok, false); // popup
  assert.equal((await env.send({ ...msg, formUrl: "https://evil.example/x" }, { id: 1, index: 0, url: "https://evil.example/x" })).ok, false);
  assert.equal((await env.send(msg, { id: 1, index: 0, url: FORM_URL.replace("abc-123", "other") })).ok, false);
  assert.equal((await env.from4473({ ...msg, buyer: null })).ok, false);
  assert.equal(env.store.job, undefined);
  assert.equal(env.tabsCreated.length, 0);
});

test("messages from other extensions and unknown types are ignored", async () => {
  const env = boot();
  await env.start();
  assert.equal(await env.send({ type: "xrt/job/get" }, undefined, "other-ext"), undefined);
  assert.equal(await env.fromNics({ type: "constructor" }), undefined);
  assert.equal(await env.fromNics(null), undefined);
});

test("only NICS gets the buyer record; the popup gets the name; other pages get nothing", async () => {
  const env = boot();
  await env.start();

  const nics = (await env.fromNics({ type: "xrt/job/get" })).job;
  assert.equal(nics.buyer.ssn, "123456789");
  assert.deepEqual(nics.warnings, [{ level: "manual", text: "w" }]);

  const popup = (await env.send({ type: "xrt/job/get" })).job;
  assert.equal(popup.buyer, undefined);
  assert.equal(popup.buyerName, "Test E Tester IV");
  assert.equal(popup.nicsTabId, 201);
  assert.ok(!JSON.stringify(popup).includes("123456789"));

  assert.equal((await env.from4473({ type: "xrt/job/get" })).ok, false);
});

test("cancel is popup-only; the job also ends when the 4473 tab closes or the alarm fires", async () => {
  const env = boot();
  await env.start();
  assert.equal((await env.fromNics({ type: "xrt/job/clear" })).ok, false);
  assert.ok(env.store.job);
  assert.equal((await env.send({ type: "xrt/job/clear" })).ok, true);
  assert.equal(env.store.job, undefined);
  assert.equal(env.badge, "");

  await env.start();
  env.listeners.tabRemoved(999); // some other tab
  await tick();
  assert.ok(env.store.job);
  env.listeners.tabRemoved(100);
  await tick();
  assert.equal(env.store.job, undefined);

  await env.start();
  env.listeners.alarm({ name: "xrt-job-ttl" });
  await tick();
  assert.equal(env.store.job, undefined);
});

test("an expired job is gone even if the alarm never fired", async () => {
  const env = boot();
  await env.start();
  env.store.job.createdAt = Date.now() - 61 * 60_000;
  assert.equal((await env.fromNics({ type: "xrt/job/get" })).job, null);
  assert.equal(env.store.job, undefined);
});

test("NICS messages for a job that is gone or replaced are refused as stale", async () => {
  const env = boot();
  const first = (await env.start()).jobId;
  const second = (await env.start()).jobId; // a newer check replaces it
  assert.notEqual(first, second);

  for (const msg of [
    { type: "xrt/nics/progress", jobId: first, step: "race", state: "filled" },
    { type: "xrt/nics/result", jobId: first, ntn: "ABC123XYZ", status: "Proceed", lastName: "Tester", firstName: "Test" },
    { type: "xrt/nics/result", ntn: "ABC123XYZ", status: "Proceed", lastName: "Tester", firstName: "Test" }, // no id
  ]) {
    const res = await env.fromNics(msg);
    assert.equal(res.ok, false);
    assert.equal(res.stale, true);
  }
  assert.equal(env.q27.length, 0);
  assert.equal(env.store.job.progress, undefined);

  await env.send({ type: "xrt/job/clear" });
  assert.equal((await env.result(second, "Proceed")).stale, true);
  assert.equal(env.q27.length, 0);
});

test("progress is recorded; reaching the result page marks the job submitted", async () => {
  const env = boot();
  const { jobId } = await env.start();
  await env.fromNics({ type: "xrt/nics/progress", jobId, step: "race", state: "attention", problems: 2 });
  assert.equal((await env.fromNics({ type: "xrt/job/get" })).job.submitted, false);
  assert.deepEqual(
    { step: env.store.job.progress.step, state: env.store.job.progress.state, problems: env.store.job.progress.problems },
    { step: "race", state: "attention", problems: 2 }
  );
  await env.fromNics({ type: "xrt/nics/progress", jobId, step: "result", state: "wait" });
  assert.equal((await env.fromNics({ type: "xrt/job/get" })).job.submitted, true);
});

test("Researching writes Q27.a + b once; the final status adds Q27.c and ends the job", async () => {
  const env = boot();
  const { jobId } = await env.start();

  let res = await env.result(jobId, "Researching");
  assert.deepEqual({ ok: res.ok, done: res.done, results: res.results }, { ok: true, done: false, results: { q27a: "written", q27b: "written" } });
  assert.equal(env.q27.length, 1);
  assert.equal(env.q27[0].tabId, 100);
  assert.equal(env.q27[0].formUrl, FORM_URL);
  assert.match(env.q27[0].date, /^\d\d\/\d\d\/\d{4}$/);
  assert.equal(env.q27[0].ntn, "ABC123XYZ");
  assert.equal(env.q27[0].response, undefined);
  assert.deepEqual(env.store.job.written, { a: true, b: true, c: false });

  res = await env.result(jobId, "Researching"); // nothing new to write
  assert.equal(res.wrote, false);
  assert.equal(env.q27.length, 1);

  res = await env.result(jobId, "Canceled");
  assert.equal(res.done, true);
  assert.deepEqual({ date: env.q27[1].date, ntn: env.q27[1].ntn, response: env.q27[1].response }, { date: undefined, ntn: undefined, response: "Cancelled" });
  assert.equal(env.store.job, undefined);
});

test("New, Open and unknown statuses write nothing", async () => {
  const env = boot();
  const { jobId } = await env.start();
  for (const status of ["New", "Open", "Expired", ""]) {
    const res = await env.result(jobId, status);
    assert.equal(res.wrote, false, status);
  }
  assert.equal(env.q27.length, 0);
  assert.ok(env.store.job);
});

test("nothing is written unless the result page names this buyer", async () => {
  const env = boot();
  const { jobId } = await env.start();
  for (const extra of [{ lastName: "Other" }, { firstName: "Other" }, { lastName: "" }, { firstName: undefined }]) {
    const res = await env.result(jobId, "Proceed", extra);
    assert.equal(res.ok, false, JSON.stringify(extra));
    assert.ok(!res.stale);
  }
  assert.equal(env.q27.length, 0);
  assert.ok(env.store.job);
});

test("a value awaiting the user's choice on the 4473 counts as handled", async () => {
  const env = boot();
  const { jobId } = await env.start();
  env.q27Reply = () => ({ ok: true, results: { q27a: "unchanged", q27b: "pending", q27c: "pending" } });
  const res = await env.result(jobId, "Denied");
  assert.equal(res.done, true);
  assert.deepEqual(res.results, { q27a: "unchanged", q27b: "pending", q27c: "pending" });
  assert.equal(env.store.job, undefined);
});

test("a missing Q27.c keeps the job open and is reported, not called done", async () => {
  const env = boot();
  const { jobId } = await env.start();
  env.q27Reply = () => ({ ok: true, results: { q27a: "written", q27b: "written", q27c: "missing" } });
  const res = await env.result(jobId, "Proceed");
  assert.equal(res.ok, true);
  assert.equal(res.done, false);
  assert.equal(res.results.q27c, "missing");
  assert.deepEqual(env.store.job.written, { a: true, b: true, c: false });
});

test("the 4473 tab being gone, or refusing, is an error and leaves the job as it was", async () => {
  const env = boot();
  const { jobId } = await env.start();
  env.q27Reply = () => {
    throw new Error("Could not establish connection");
  };
  assert.equal((await env.result(jobId, "Proceed")).ok, false);
  env.q27Reply = () => ({ ok: false, error: "This tab is not the 4473 the background check came from." });
  const res = await env.result(jobId, "Proceed");
  assert.equal(res.ok, false);
  assert.match(res.error, /not the 4473/);
  assert.deepEqual(env.store.job.written, { a: false, b: false, c: false });
});

test("a cancel that arrives while a Q27 write is in flight is not undone by it", async () => {
  const env = boot();
  const { jobId } = await env.start();
  let release;
  env.q27Reply = () => new Promise((r) => (release = () => r({ ok: true, results: { q27a: "written", q27b: "written" } })));

  const writing = env.result(jobId, "Researching"); // waits on the 4473 tab
  await tick();
  const cancelling = env.send({ type: "xrt/job/clear" }); // user cancels meanwhile
  await tick();
  release();
  await Promise.all([writing, cancelling]);

  assert.equal(env.store.job, undefined, "the cancelled job must not come back");
  assert.equal(env.badge, "");
});
