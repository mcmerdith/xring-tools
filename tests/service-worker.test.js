// Service worker: job store, who may ask for what, binding jobs to NICS tabs, and the Q27
// write-back decisions.
// Runs the built service worker bundle in a vm context with a fake chrome API (pnpm test builds first).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ROOT = path.join(import.meta.dirname, "..");
const SW = "build/background/service-worker.js";
const EXT = "test-ext";
const FORM_BASE = "https://cloud.fastbound.com/100200/Form4473s/R4/Edit/";
const NICS_URL = "https://www.cjis.gov/nics/PRServletSSO/app/x/!ECheckPortal_TabThread_1";
const HOUR = 60 * 60_000;

const plain = (o) => JSON.parse(JSON.stringify(o));
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

const BUYER = { firstName: "Test", lastName: "Tester", middle: { mode: "io", value: "E" }, suffix: "IV", ssn: "123456789" };
/** The 4473 tab and form URL of buyer number `k`. */
const form = (k = 0) => ({ tab: { id: 100 + k, index: 3, url: `${FORM_BASE}form-${k}` }, url: `${FORM_BASE}form-${k}` });

function boot() {
  const store = {}; // chrome.storage.session
  const env = {
    store,
    q27: [], // Q27 writes sent to 4473 tabs
    q27Reply: (m) => ({
      ok: true,
      results: { ...(m.date && { q27a: "written" }), ...(m.ntn && { q27b: "written" }), ...(m.response && { q27c: "written" }) },
    }),
    tabsCreated: [],
    tabUrl: {}, // tab id → URL, for tabs that are not on NICS; null = closed
    formTabs: [], // ids of other tabs showing the 4473 (what tabs.query finds)
    focused: [], // tabs brought into view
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
      get: async (id) => {
        if (env.tabUrl[id] === null) throw new Error("No tab with id");
        return { id, url: env.tabUrl[id] ?? NICS_URL };
      },
      query: async () => env.formTabs.map((id) => ({ id })),
      update: async (id, o) => void (o.active && env.focused.push(id)),
      sendMessage: async (tabId, m) => {
        if (env.tabUrl[tabId] === null) throw new Error("Could not establish connection");
        env.q27.push({ tabId, ...plain(m) });
        return env.q27Reply(m, tabId);
      },
      onRemoved: on("tabRemoved"),
    },
    alarms: {
      create: async (name, o) => void (env.alarms[name] = o),
      clear: async (name) => void delete env.alarms[name],
      onAlarm: on("alarm"),
    },
    windows: { update: async () => {} },
    action: {
      setBadgeText: async ({ text }) => void (env.badge = text),
      setBadgeBackgroundColor: async () => {},
    },
  };

  // Waits (polling a reopened 4473 tab) are cut short.
  const quick = (fn, ms) => setTimeout(fn, Math.min(ms, 1));
  const ctx = vm.createContext({ chrome, console: { log() {}, warn() {} }, crypto: globalThis.crypto, setTimeout: quick, URL });
  vm.runInContext(fs.readFileSync(path.join(ROOT, SW), "utf8"), ctx, { filename: SW });

  env.jobs = () => env.store.jobs || [];
  env.job = (id) => env.jobs().find((j) => j.id === id);

  /** Send a runtime message as a tab (or as the popup when `tab` is omitted). */
  env.send = (msg, tab, id = EXT) =>
    new Promise((resolve) => {
      const willRespond = env.listeners.message(msg, { id, ...(tab && { tab }) }, (r) => resolve(plain(r)));
      if (!willRespond) resolve(undefined);
    });
  env.fromNics = (msg, tabId = 201) => env.send(msg, { id: tabId, url: NICS_URL });
  /** "NICS Web" clicked on 4473 number `k`. */
  env.start = (k = 0, extra = {}) =>
    env.send(
      { type: "xrt/job/start", formUrl: form(k).url, buyer: { ...BUYER, firstName: `Test${k || ""}` }, warnings: [{ level: "manual", text: "w" }], ...extra },
      form(k).tab
    );
  env.claim = (tabId, step = "subject", jobId) => env.fromNics({ type: "xrt/job/claim", step, ...(jobId && { jobId }) }, tabId);
  /** Start a check and let the NICS tab opened for it take the job. */
  env.begin = async (k = 0) => {
    const { jobId } = await env.start(k);
    const tabId = env.job(jobId).openedTabId;
    assert.equal((await env.claim(tabId)).job.id, jobId);
    return { jobId, tabId };
  };
  env.result = (jobId, status, extra = {}, tabId = 201) =>
    env.fromNics({ type: "xrt/nics/result", jobId, ntn: "ABC123XYZ", status, lastName: "TESTER", firstName: "test", ...extra }, tabId);
  env.list = async () => (await env.send({ type: "xrt/job/list" })).jobs;
  env.closeTab = async (tabId) => {
    env.tabUrl[tabId] = null;
    env.listeners.tabRemoved(tabId);
    await tick();
  };
  return env;
}

// --- Starting and ending jobs ---------------------------------------------------------------

test("starting a job stores it in session storage and opens the fixed NICS URL", async () => {
  const env = boot();
  const before = Date.now();
  const res = await env.start();
  assert.equal(res.ok, true);
  const job = env.job(res.jobId);
  assert.equal(env.jobs().length, 1);
  assert.equal(job.openedTabId, 201);
  assert.equal(job.nicsTabId, null, "not bound until autofill starts in a NICS tab");
  assert.deepEqual(plain(env.tabsCreated), [{ url: "https://www.cjis.gov/nics/PRServletSSO", index: 4, openerTabId: 100 }]);
  assert.ok(job.expiresAt >= before + HOUR && job.expiresAt <= Date.now() + HOUR);
  assert.equal(env.alarms["xrt-job-ttl"].when, job.expiresAt);
  assert.equal(env.badge, "1");
});

test("a job can only be started from the 4473 Edit page it names", async () => {
  const env = boot();
  const msg = { type: "xrt/job/start", formUrl: form().url, buyer: BUYER };
  assert.equal((await env.fromNics(msg)).ok, false);
  assert.equal((await env.send(msg)).ok, false); // popup
  assert.equal((await env.send({ ...msg, formUrl: "https://evil.example/x" }, { id: 1, index: 0, url: "https://evil.example/x" })).ok, false);
  assert.equal((await env.send(msg, { id: 1, index: 0, url: form(1).url })).ok, false);
  assert.equal((await env.send({ ...msg, buyer: null }, form().tab)).ok, false);
  assert.equal(env.store.jobs, undefined);
  assert.equal(env.tabsCreated.length, 0);
});

test("messages from other extensions and unknown types are ignored", async () => {
  const env = boot();
  await env.start();
  assert.equal(await env.send({ type: "xrt/job/list" }, undefined, "other-ext"), undefined);
  assert.equal(await env.fromNics({ type: "constructor" }), undefined);
  assert.equal(await env.fromNics({ type: "xrt/job/get" }), undefined); // the old single-job message
  assert.equal(await env.fromNics(null), undefined);
});

test("only a NICS tab gets the buyer record; the popup gets names; other pages get nothing", async () => {
  const env = boot();
  await env.start();

  const nics = (await env.claim(201)).job;
  assert.equal(nics.buyer.ssn, "123456789");
  assert.deepEqual(nics.warnings, [{ level: "manual", text: "w" }]);

  const [popup] = await env.list();
  assert.equal(popup.buyer, undefined);
  assert.equal(popup.buyerName, "Test E Tester IV");
  assert.equal(popup.nicsTabId, 201);
  assert.equal(popup.sourceTabId, 100);
  assert.ok(!JSON.stringify(popup).includes("123456789"));

  // The 4473 page may neither list nor claim; a NICS tab may not list.
  assert.equal((await env.send({ type: "xrt/job/list" }, form().tab)).ok, false);
  assert.equal((await env.send({ type: "xrt/job/claim", step: "subject" }, form().tab)).ok, false);
  assert.equal((await env.fromNics({ type: "xrt/job/list" })).ok, false);
});

test("cancel is popup-only and per job; a job also ends when it expires", async () => {
  const env = boot();
  const a = (await env.start(0)).jobId;
  const b = (await env.start(1)).jobId;
  assert.equal(env.badge, "2");

  assert.equal((await env.fromNics({ type: "xrt/job/clear", jobId: a })).ok, false);
  assert.equal(env.jobs().length, 2);
  assert.equal((await env.send({ type: "xrt/job/clear", jobId: a })).ok, true);
  assert.deepEqual(env.jobs().map((j) => j.id), [b]);
  assert.equal(env.badge, "1");

  assert.equal((await env.send({ type: "xrt/job/clear", jobId: b })).ok, true);
  assert.equal(env.store.jobs, undefined);
  assert.equal(env.badge, "");
  assert.equal(env.alarms["xrt-job-ttl"], undefined);

  // Expiry: the alarm removes what has expired and is set again for the next one.
  const c = (await env.start(2)).jobId;
  const d = (await env.start(3)).jobId;
  env.job(c).expiresAt = Date.now() - 1;
  env.listeners.alarm({ name: "xrt-job-ttl" });
  await tick();
  assert.deepEqual(env.jobs().map((j) => j.id), [d]);
  assert.equal(env.alarms["xrt-job-ttl"].when, env.job(d).expiresAt);
});

test("an expired job is gone even if the alarm never fired", async () => {
  const env = boot();
  const { jobId } = await env.start();
  env.job(jobId).expiresAt = Date.now() - 1;
  assert.equal((await env.claim(201)).job, null);
  assert.equal(env.store.jobs, undefined);
});

// --- One job per 4473, a few at a time ----------------------------------------------------------

test("a second click on the same 4473 asks before restarting, and a restart replaces the job", async () => {
  const env = boot();
  const first = await env.begin();

  const again = await env.start();
  assert.deepEqual({ ok: again.ok, code: again.code }, { ok: false, code: "in-progress" });
  assert.equal(env.jobs().length, 1);
  assert.equal(env.tabsCreated.length, 1, "no second NICS tab until the user confirms");

  const restarted = await env.start(0, { restart: true });
  assert.equal(restarted.ok, true);
  assert.notEqual(restarted.jobId, first.jobId);
  assert.deepEqual(env.jobs().map((j) => j.id), [restarted.jobId]);
  assert.equal(env.tabsCreated.length, 2);
  // The tab that was filling the old job is told to stop.
  assert.equal((await env.fromNics({ type: "xrt/job/active", jobId: first.jobId }, first.tabId)).stale, true);
});

test("once submitted, the same 4473 cannot start another check until that one is cancelled", async () => {
  const env = boot();
  const { jobId, tabId } = await env.begin();
  await env.fromNics({ type: "xrt/nics/progress", jobId, step: "result", state: "wait" }, tabId);

  for (const extra of [{}, { restart: true }]) {
    const res = await env.start(0, extra);
    assert.deepEqual({ ok: res.ok, code: res.code }, { ok: false, code: "submitted" });
    assert.match(res.error, /already been submitted for this 4473/);
  }
  assert.deepEqual(env.jobs().map((j) => j.id), [jobId]);

  await env.send({ type: "xrt/job/clear", jobId });
  assert.equal((await env.start()).ok, true);
});

test("at most five jobs at once", async () => {
  const env = boot();
  for (let k = 0; k < 5; k++) assert.equal((await env.start(k)).ok, true);
  const sixth = await env.start(5);
  assert.deepEqual({ ok: sixth.ok, code: sixth.code }, { ok: false, code: "limit" });
  assert.equal(env.jobs().length, 5);
  assert.equal(env.tabsCreated.length, 5);
  assert.equal(env.badge, "5");
  // Restarting one of the five is still possible.
  assert.equal((await env.start(2, { restart: true })).ok, true);
  assert.equal(env.jobs().length, 5);
});

// --- Binding jobs to NICS tabs -------------------------------------------------------------------

test("a job is bound when a search form shows in a NICS tab, not before", async () => {
  const env = boot();
  const { jobId } = await env.start();
  // Other steps and the result page never bind a waiting job.
  for (const step of ["race", "addinfo", "verify", "result"]) assert.equal((await env.claim(300, step)).job, null);
  assert.equal(env.job(jobId).nicsTabId, null);

  // The only waiting job is taken by whichever NICS tab starts a search.
  assert.equal((await env.claim(300)).job.id, jobId);
  assert.equal(env.job(jobId).nicsTabId, 300);
  // Asking again (page reloaded, later steps) gives the same job back.
  assert.equal((await env.claim(300, "race")).job.id, jobId);
  // Another tab gets nothing: the job is taken.
  assert.deepEqual(await env.claim(301), { ok: true, job: null });
});

test("with several jobs waiting, the tab opened for one takes it; any other tab must choose", async () => {
  const env = boot();
  const a = (await env.start(0)).jobId; // opens tab 201
  const b = (await env.start(1)).jobId; // opens tab 202

  const res = await env.claim(300); // a NICS tab the user opened
  assert.equal(res.job, null);
  assert.deepEqual(res.choices, [
    { id: a, name: "Test E Tester IV" },
    { id: b, name: "Test1 E Tester IV" },
  ]);
  assert.ok(!JSON.stringify(res).includes("123456789"), "choices carry names only");
  assert.ok(env.jobs().every((j) => j.nicsTabId === null), "nothing is bound until the user picks");

  assert.equal((await env.claim(202)).job.id, b); // its own tab: no question
  assert.equal((await env.claim(300, "subject", b)).ok, false, "a job that is taken cannot be picked");
  assert.equal((await env.claim(300, "subject", a)).job.id, a);
  assert.deepEqual(env.jobs().map((j) => j.nicsTabId), [300, 202]);
});

test("a job whose NICS tab closes or leaves NICS before submission waits for another tab", async () => {
  const env = boot();
  const { jobId } = await env.begin(); // bound to 201
  await env.closeTab(201);
  assert.equal(env.job(jobId).nicsTabId, null);
  assert.equal((await env.list())[0].nicsTabId, null);

  assert.equal((await env.claim(300)).job.id, jobId);
  env.tabUrl[300] = ""; // tab 300 navigated to a site we can't see
  assert.equal((await env.claim(301)).job.id, jobId);
  assert.equal(env.job(jobId).nicsTabId, 301);
  // The first tab comes back: it no longer has the job.
  assert.equal((await env.fromNics({ type: "xrt/job/active", jobId }, 300)).stale, true);
});

test("after submission the job stays with its result page; a new search there is another buyer's", async () => {
  const env = boot();
  const a = await env.begin(0); // tab 201
  await env.fromNics({ type: "xrt/nics/progress", jobId: a.jobId, step: "result", state: "wait" }, 201);

  // Result page reloaded: still this tab's job, marked submitted.
  const back = (await env.claim(201, "result")).job;
  assert.deepEqual({ id: back.id, submitted: back.submitted }, { id: a.jobId, submitted: true });
  // A new search form in the same tab gets nothing of it...
  assert.deepEqual(await env.claim(201), { ok: true, job: null });
  assert.equal(env.job(a.jobId).nicsTabId, 201);
  // ...and a submitted job is never offered to another tab, even if its own tab closes.
  await env.closeTab(201);
  assert.deepEqual(await env.claim(300), { ok: true, job: null });

  // A waiting job can be taken for a new search in a tab that still shows an old result.
  const b = await env.begin(1); // tab 202
  await env.fromNics({ type: "xrt/nics/progress", jobId: b.jobId, step: "result", state: "wait" }, 202);
  const c = (await env.start(2)).jobId;
  assert.equal((await env.claim(202)).job.id, c);
  assert.equal(env.job(c).nicsTabId, 202);
  assert.equal(env.job(b.jobId).nicsTabId, null);
});

test("NICS messages for a job that is gone, restarted or with another tab are refused as stale", async () => {
  const env = boot();
  const { jobId } = await env.begin(); // tab 201

  const messages = (id) => [
    { type: "xrt/job/active", jobId: id },
    { type: "xrt/nics/progress", jobId: id, step: "race", state: "filled" },
    { type: "xrt/nics/result", jobId: id, ntn: "ABC123XYZ", status: "Proceed", lastName: "Tester", firstName: "Test" },
  ];
  const refused = async (msg, tabId) => {
    const res = await env.fromNics(msg, tabId);
    assert.deepEqual({ ok: res.ok, stale: res.stale }, { ok: false, stale: true }, JSON.stringify(msg));
  };

  for (const msg of messages(jobId)) await refused(msg, 300); // not the tab the job is bound to
  for (const msg of messages(undefined)) await refused(msg, 201); // no id
  assert.equal(env.q27.length, 0);
  assert.equal(env.job(jobId).progress, undefined);
  assert.equal((await env.fromNics({ type: "xrt/job/active", jobId }, 201)).ok, true);

  await env.send({ type: "xrt/job/clear", jobId });
  for (const msg of messages(jobId)) await refused(msg, 201);
  assert.equal(env.q27.length, 0);
});

test("progress is recorded; reaching the result page marks the job submitted and restarts its expiry", async () => {
  const env = boot();
  const { jobId } = await env.begin();
  await env.fromNics({ type: "xrt/nics/progress", jobId, step: "race", state: "attention", problems: 2 });
  const p = env.job(jobId).progress;
  assert.deepEqual({ step: p.step, state: p.state, problems: p.problems }, { step: "race", state: "attention", problems: 2 });
  assert.equal(env.job(jobId).submitted, false);

  env.job(jobId).expiresAt = Date.now() + 60_000; // nearly expired
  await env.fromNics({ type: "xrt/nics/progress", jobId, step: "result", state: "wait" });
  assert.equal(env.job(jobId).submitted, true);
  assert.ok(env.job(jobId).expiresAt > Date.now() + HOUR - 5000, "a full hour again");
  assert.equal(env.alarms["xrt-job-ttl"].when, env.job(jobId).expiresAt);

  // Only the first time: later reports don't keep pushing it out.
  const at = (env.job(jobId).expiresAt -= 1000);
  await env.fromNics({ type: "xrt/nics/progress", jobId, step: "result", state: "wait" });
  assert.equal(env.job(jobId).expiresAt, at);
});

// --- Q27 write-back ------------------------------------------------------------------------------

test("Researching writes Q27.a + b once; the final status adds Q27.c and ends the job", async () => {
  const env = boot();
  const { jobId } = await env.begin();

  let res = await env.result(jobId, "Researching");
  assert.deepEqual({ ok: res.ok, done: res.done, results: res.results }, { ok: true, done: false, results: { q27a: "written", q27b: "written" } });
  assert.equal(env.q27.length, 1);
  assert.equal(env.q27[0].tabId, 100);
  assert.equal(env.q27[0].formUrl, form().url);
  assert.match(env.q27[0].date, /^\d\d\/\d\d\/\d{4}$/);
  assert.equal(env.q27[0].ntn, "ABC123XYZ");
  assert.equal(env.q27[0].response, undefined);
  assert.deepEqual(env.job(jobId).written, { a: true, b: true, c: false });
  assert.equal(env.job(jobId).submitted, true);

  assert.equal(res.formTabId, 100, "the NICS tab is told where the values went");
  assert.equal(res.reopened, false);

  // Later results repeat everything known (the 4473 page may have been reloaded since).
  res = await env.result(jobId, "Canceled");
  assert.equal(res.done, true);
  assert.deepEqual(
    { date: env.q27[1].date, ntn: env.q27[1].ntn, response: env.q27[1].response },
    { date: env.q27[0].date, ntn: "ABC123XYZ", response: "Cancelled" }
  );
  assert.equal(env.store.jobs, undefined);
  assert.equal(env.badge, "");
});

test("each job's result goes to its own 4473 and leaves the other jobs alone", async () => {
  const env = boot();
  const a = await env.begin(0); // 4473 tab 100, NICS tab 201
  const b = await env.begin(1); // 4473 tab 101, NICS tab 202

  await env.result(a.jobId, "Researching", {}, a.tabId);
  const res = await env.result(b.jobId, "Proceed", { ntn: "BBB222BBB", firstName: "Test1" }, b.tabId);
  assert.equal(res.done, true);

  assert.deepEqual(
    env.q27.map((w) => [w.tabId, w.formUrl, w.ntn, w.response]),
    [
      [100, form(0).url, "ABC123XYZ", undefined],
      [101, form(1).url, "BBB222BBB", "Proceed"],
    ]
  );
  assert.deepEqual(env.jobs().map((j) => j.id), [a.jobId]);
  assert.deepEqual(env.job(a.jobId).written, { a: true, b: true, c: false });
  // One tab cannot report for the other's job.
  assert.equal((await env.result(a.jobId, "Proceed", {}, b.tabId)).stale, true);
});

test("New, Open and unknown statuses write nothing", async () => {
  const env = boot();
  const { jobId } = await env.begin();
  for (const status of ["New", "Open", "Expired", ""]) {
    const res = await env.result(jobId, status);
    assert.equal(res.wrote, false, status);
  }
  assert.equal(env.q27.length, 0);
  assert.ok(env.job(jobId));
});

test("nothing is written unless the result page names this buyer", async () => {
  const env = boot();
  const { jobId } = await env.begin();
  for (const extra of [{ lastName: "Other" }, { firstName: "Other" }, { lastName: "" }, { firstName: undefined }]) {
    const res = await env.result(jobId, "Proceed", extra);
    assert.equal(res.ok, false, JSON.stringify(extra));
    assert.ok(!res.stale);
  }
  assert.equal(env.q27.length, 0);
  assert.ok(env.job(jobId));
});

test("a value awaiting the user's choice on the 4473 counts as handled", async () => {
  const env = boot();
  const { jobId } = await env.begin();
  env.q27Reply = () => ({ ok: true, results: { q27a: "unchanged", q27b: "pending", q27c: "pending" } });
  const res = await env.result(jobId, "Denied");
  assert.equal(res.done, true);
  assert.deepEqual(res.results, { q27a: "unchanged", q27b: "pending", q27c: "pending" });
  assert.equal(env.store.jobs, undefined);
});

test("a missing Q27.c keeps the job open and is reported, not called done", async () => {
  const env = boot();
  const { jobId } = await env.begin();
  env.q27Reply = () => ({ ok: true, results: { q27a: "written", q27b: "written", q27c: "missing" } });
  const res = await env.result(jobId, "Proceed");
  assert.equal(res.ok, true);
  assert.equal(res.done, false);
  assert.equal(res.results.q27c, "missing");
  assert.deepEqual(env.job(jobId).written, { a: true, b: true, c: false });
});

test("the 4473 refusing the write is an error and leaves the job as it was", async () => {
  const env = boot();
  const { jobId } = await env.begin();
  env.q27Reply = () => ({ ok: false, error: "Something went wrong on the 4473." });
  const res = await env.result(jobId, "Proceed");
  assert.equal(res.ok, false);
  assert.match(res.error, /Something went wrong/);
  assert.deepEqual(env.job(jobId).written, { a: false, b: false, c: false });
  assert.equal(env.tabsCreated.length, 1, "no 4473 tab is opened for that");
});

// --- Finding the 4473 again -------------------------------------------------------------------

test("closing the 4473 does not end its check, submitted or not", async () => {
  const env = boot();
  const a = await env.begin(0); // 4473 tab 100, not submitted
  const b = await env.begin(1); // 4473 tab 101
  await env.result(b.jobId, "Researching", { firstName: "Test1" }, b.tabId);

  await env.closeTab(100);
  await env.closeTab(101);
  assert.deepEqual(env.jobs().map((j) => j.id), [a.jobId, b.jobId]);
  assert.equal((await env.fromNics({ type: "xrt/job/active", jobId: a.jobId }, a.tabId)).ok, true);

  // The check started from the closed 4473 can still be completed: the 4473 is reopened.
  const res = await env.result(a.jobId, "Proceed", {}, a.tabId);
  assert.deepEqual({ done: res.done, reopened: res.reopened }, { done: true, reopened: true });
  assert.equal(env.tabsCreated.at(-1).url, form(0).url);
});

test("a result for a 4473 that was closed reopens it in the background and writes everything again", async () => {
  const env = boot();
  const { jobId } = await env.begin(); // 4473 tab 100, NICS tab 201
  await env.result(jobId, "Researching");
  await env.closeTab(100);

  const res = await env.result(jobId, "Proceed");
  assert.deepEqual(plain(env.tabsCreated[1]), { url: form().url, active: false });
  assert.deepEqual({ ok: res.ok, done: res.done, formTabId: res.formTabId, reopened: res.reopened }, { ok: true, done: true, formTabId: 202, reopened: true });
  // The reopened page has none of the unsaved values: all three are sent.
  const last = env.q27.at(-1);
  assert.deepEqual(
    { tabId: last.tabId, date: last.date, ntn: last.ntn, response: last.response },
    { tabId: 202, date: env.q27[0].date, ntn: "ABC123XYZ", response: "Proceed" }
  );
  assert.equal(env.store.jobs, undefined);
});

test("a reopened 4473 that never becomes ready is reported, and is not opened a second time", async () => {
  const env = boot();
  const { jobId } = await env.begin();
  await env.result(jobId, "Researching");
  await env.closeTab(100);
  env.q27Reply = () => {
    throw new Error("Could not establish connection"); // e.g. FastBound shows its sign-in page
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await env.result(jobId, "Proceed");
    assert.equal(res.ok, false);
    assert.ok(!res.stale);
    assert.match(res.error, /reopened in a new tab, but that tab is not ready/);
  }
  assert.equal(env.tabsCreated.length, 2, "one NICS tab, one reopened 4473");
  assert.equal(env.job(jobId).reopenedTabId, 202);
  assert.deepEqual(env.job(jobId).written, { a: true, b: true, c: false });

  // Once it answers (the user signed in), trying again works.
  delete env.q27Reply;
  env.q27Reply = (m) => ({ ok: true, results: { q27a: "written", q27b: "written", ...(m.response && { q27c: "written" }) } });
  const res = await env.result(jobId, "Proceed");
  assert.deepEqual({ done: res.done, formTabId: res.formTabId }, { done: true, formTabId: 202 });
  assert.equal(env.tabsCreated.length, 2);
});

test("a 4473 the user moved to another tab is found there; a tab showing another 4473 is not written to", async () => {
  const env = boot();
  const { jobId } = await env.begin();
  env.formTabs = [150];
  // Tab 100 now shows a different 4473: its content script refuses.
  env.q27Reply = (m, tabId) =>
    tabId === 100 ? { ok: false, code: "wrong-form", error: "This tab is not the 4473 the background check came from." } : { ok: true, results: { q27a: "written", q27b: "written" } };

  const res = await env.result(jobId, "Researching");
  assert.deepEqual({ ok: res.ok, formTabId: res.formTabId, reopened: res.reopened }, { ok: true, formTabId: 150, reopened: false });
  assert.equal(env.job(jobId).sourceTabId, 150);
  assert.equal(env.tabsCreated.length, 1, "nothing reopened");
  assert.equal((await env.list())[0].sourceTabId, 150);
});

test("'Go to the 4473' only switches to a tab showing a 4473, and only for a NICS tab", async () => {
  const env = boot();
  env.tabUrl[100] = form().url + "?x=1";
  env.tabUrl[300] = "https://cloud.fastbound.com/100200/Items";

  assert.equal((await env.fromNics({ type: "xrt/tab/focus", tabId: 100 })).ok, true);
  assert.deepEqual(env.focused, [100]);
  assert.equal((await env.fromNics({ type: "xrt/tab/focus", tabId: 300 })).ok, false); // not a 4473
  assert.equal((await env.fromNics({ type: "xrt/tab/focus", tabId: 201 })).ok, false); // a NICS tab
  assert.equal((await env.fromNics({ type: "xrt/tab/focus", tabId: "100" })).ok, false);
  env.tabUrl[100] = null;
  assert.equal((await env.fromNics({ type: "xrt/tab/focus", tabId: 100 })).ok, false); // closed
  assert.equal((await env.send({ type: "xrt/tab/focus", tabId: 100 }, form().tab)).ok, false); // not from NICS
  assert.deepEqual(env.focused, [100]);
});

test("a cancel that arrives while a Q27 write is in flight is not undone by it", async () => {
  const env = boot();
  const { jobId } = await env.begin();
  let release;
  env.q27Reply = () => new Promise((r) => (release = () => r({ ok: true, results: { q27a: "written", q27b: "written" } })));

  const writing = env.result(jobId, "Researching"); // waits on the 4473 tab
  await tick();
  const cancelling = env.send({ type: "xrt/job/clear", jobId }); // user cancels meanwhile
  await tick();
  release();
  await Promise.all([writing, cancelling]);

  assert.equal(env.store.jobs, undefined, "the cancelled job must not come back");
  assert.equal(env.badge, "");
});
