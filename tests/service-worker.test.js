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
    settings: {}, // chrome.storage.local: the feature flags
  };
  const on = (name) => ({ addListener: (fn) => (env.listeners[name] = fn) });

  const chrome = {
    runtime: { id: EXT, onMessage: on("message") },
    storage: {
      local: { get: async () => ({ settings: plain(env.settings) }), set: async () => {} },
      onChanged: on("storage"),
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

  const ctx = vm.createContext({ chrome, console: { log() {}, warn() {} }, crypto: globalThis.crypto, setTimeout, URL });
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
  env.results = () => env.store.results || [];
  /** A 4473 page finished loading in `tabId`. */
  env.formReady = (k = 0, tabId = form(k).tab.id) =>
    env.send({ type: "xrt/form/ready", formUrl: form(k).url }, { id: tabId, url: form(k).url });
  /** A row on the Check NTN Status page. */
  env.row = (status, extra = {}) =>
    env.fromNics({ type: "xrt/nics/status-row", page: "list", ntn: "ABC123XYZ", status, name: "TESTER, TEST E", created: "Dec 17, 2026 6:46:44 PM", ...extra }, 400);
  /** No 4473 takes a write that isn't addressed to it. */
  env.noMatch = () => ({ ok: false, code: "no-match", error: "This result is not for this 4473." });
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

// --- Q27 write-back, continued ---------------------------------------------------------------

test("Q27.a + b are written as soon as there is an NTN; the final status adds Q27.c and ends the job", async () => {
  const env = boot();
  const { jobId } = await env.begin();

  // The result page always has an NTN: without one, nothing is written and it is an error.
  assert.equal((await env.result(jobId, "New", { ntn: "" })).ok, false);
  assert.equal(env.q27.length, 0);

  let res = await env.result(jobId, "New");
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

  // Later results repeat everything known (the 4473 page may have been reloaded since).
  res = await env.result(jobId, "Canceled");
  assert.equal(res.done, true);
  assert.deepEqual(
    { tabId: env.q27[1].tabId, date: env.q27[1].date, ntn: env.q27[1].ntn, response: env.q27[1].response, place: env.q27[1].place },
    { tabId: 100, date: env.q27[0].date, ntn: "ABC123XYZ", response: "Cancelled", place: "initial" }
  );
  assert.equal(env.store.jobs, undefined);
  assert.equal(env.store.results, undefined, "the 4473 took it: nothing is held");
  assert.equal(env.badge, "");
});

test("Open and Expired write nothing; a result page with no status is an error", async () => {
  const env = boot();
  const { jobId } = await env.begin();
  for (const status of ["Open", "Expired"]) {
    const res = await env.result(jobId, status);
    assert.equal(res.wrote, false, status);
  }
  assert.equal((await env.result(jobId, "")).ok, false);
  assert.equal(env.q27.length, 0);
  assert.ok(env.job(jobId));
});

test("a final result whose Q27.c could not be filled ends the job, is not called done, and stays held", async () => {
  const env = boot();
  const { jobId } = await env.begin();
  env.q27Reply = () => ({ ok: true, results: { q27a: "written", q27b: "written", q27c: "missing" } });
  const res = await env.result(jobId, "Proceed");
  assert.equal(res.ok, true);
  assert.equal(res.done, false);
  assert.equal(res.results.q27c, "missing");
  assert.equal(env.store.jobs, undefined);
  assert.equal(env.results().length, 1, "the response is not on the 4473 yet");

  // The 4473 is loaded again and can take it now.
  env.q27Reply = () => ({ ok: true, results: { q27a: "unchanged", q27b: "unchanged", q27c: "written" } });
  await env.formReady(0, 100);
  assert.equal(env.store.results, undefined);
});

test("the 4473 failing to write Q27.a/b is an error and leaves the job as it was", async () => {
  const env = boot();
  const { jobId } = await env.begin();
  env.q27Reply = () => ({ ok: false, error: "Something went wrong on the 4473." });
  const res = await env.result(jobId, "Researching");
  assert.equal(res.ok, false);
  assert.match(res.error, /Something went wrong/);
  assert.deepEqual(env.job(jobId).written, { a: false, b: false, c: false });
  assert.equal(env.tabsCreated.length, 1, "no 4473 tab is opened for that");
});

test("a 4473 the user moved to another tab is found there; a tab showing another 4473 is not written to", async () => {
  const env = boot();
  const { jobId } = await env.begin();
  env.formTabs = [150];
  // Tab 100 now shows a different 4473: its content script refuses.
  env.q27Reply = (m, tabId) =>
    tabId === 100 ? { ok: false, code: "wrong-form", error: "This tab is not the 4473 the background check came from." } : { ok: true, results: { q27a: "written", q27b: "written" } };

  const res = await env.result(jobId, "Researching");
  assert.deepEqual({ ok: res.ok, formTabId: res.formTabId, held: res.held }, { ok: true, formTabId: 150, held: undefined });
  assert.equal(env.job(jobId).sourceTabId, 150);
  assert.equal(env.tabsCreated.length, 1, "nothing reopened");
  assert.equal((await env.list())[0].sourceTabId, 150);
});

// --- Held results ---------------------------------------------------------------------------------

test("a final result for a closed 4473 is held without the buyer record, the 4473 is reopened, and it is written when the page loads", async () => {
  const env = boot();
  const { jobId } = await env.begin(); // 4473 tab 100, NICS tab 201
  await env.result(jobId, "Researching");
  await env.closeTab(100);

  const res = await env.result(jobId, "Proceed");
  assert.deepEqual({ ok: res.ok, done: res.done, held: res.held, reopened: res.reopened }, { ok: true, done: true, held: true, reopened: true });
  assert.deepEqual(plain(env.tabsCreated[1]), { url: form().url, active: false });
  assert.equal(env.store.jobs, undefined, "the job, and the buyer's record with it, is gone");
  assert.equal(env.results().length, 1);
  const held = env.results()[0];
  assert.deepEqual(
    { name: held.name, ntn: held.ntn, response: held.response, source: held.source, formUrl: held.formUrl },
    { name: "Test E Tester IV", ntn: "ABC123XYZ", response: "Proceed", source: "check", formUrl: form().url }
  );
  assert.ok(!JSON.stringify(env.store).includes("123456789"), "no SSN left in storage");
  assert.equal(env.badge, "1");

  // The popup shows it.
  const listed = (await env.send({ type: "xrt/job/list" })).results;
  assert.deepEqual(listed.map((r) => [r.name, r.ntn, r.response, r.hasForm]), [["Test E Tester IV", "ABC123XYZ", "Proceed", true]]);

  // The reopened page has none of the unsaved values: all three are sent when it loads.
  const before = env.q27.length;
  assert.equal((await env.formReady(0, 202)).ok, true);
  const last = env.q27.at(-1);
  assert.equal(env.q27.length, before + 1);
  assert.deepEqual(
    { tabId: last.tabId, formUrl: last.formUrl, date: last.date, ntn: last.ntn, response: last.response },
    { tabId: 202, formUrl: form().url, date: env.q27[0].date, ntn: "ABC123XYZ", response: "Proceed" }
  );
  assert.equal(env.store.results, undefined);
  assert.equal(env.badge, "");
});

test("Q27.a/b for a closed 4473 wait with the job; the 4473 is reopened once and gets them when it loads", async () => {
  const env = boot();
  const { jobId } = await env.begin();
  await env.closeTab(100);

  let res = await env.result(jobId, "New");
  assert.deepEqual({ ok: res.ok, wrote: res.wrote, held: res.held, reopened: res.reopened }, { ok: true, wrote: false, held: true, reopened: true });
  env.tabUrl[202] = "https://cloud.fastbound.com/Account/Login"; // signed out: the page there is not the 4473
  env.q27Reply = () => {
    throw new Error("Could not establish connection");
  };
  res = await env.result(jobId, "Researching");
  assert.deepEqual({ held: res.held, reopened: res.reopened }, { held: true, reopened: false });
  assert.equal(env.tabsCreated.length, 2, "one NICS tab, one reopened 4473: not opened twice");
  assert.equal(env.job(jobId).reopenedTabId, 202);
  assert.deepEqual(env.job(jobId).written, { a: false, b: false, c: false });

  // The user signs in and the 4473 loads.
  delete env.q27Reply;
  env.q27Reply = () => ({ ok: true, results: { q27a: "written", q27b: "written" } });
  await env.formReady(0, 202);
  assert.deepEqual(env.job(jobId).written, { a: true, b: true, c: false });
  assert.equal(env.job(jobId).sourceTabId, 202);
  assert.equal(env.q27.at(-1).tabId, 202);
});

test("a 4473 that loads gets only what is its own; other pages may not ask", async () => {
  const env = boot();
  const a = await env.begin(0);
  await env.closeTab(100);
  await env.result(a.jobId, "Denied", {}, a.tabId); // held for form 0
  const before = env.q27.length;

  await env.formReady(1); // another 4473
  assert.equal(env.q27.length, before, "a result with a known 4473 is not offered to another");
  assert.equal(env.results().length, 1);

  const ready = { type: "xrt/form/ready", formUrl: form(0).url };
  assert.equal((await env.fromNics(ready)).ok, false);
  assert.equal((await env.send(ready)).ok, false); // popup
  assert.equal((await env.send(ready, form(1).tab)).ok, false, "a 4473 cannot ask for another's");
  assert.equal((await env.send({ ...ready, formUrl: "https://evil.example/x" }, { id: 9, url: "https://evil.example/x" })).ok, false);
  assert.equal(env.results().length, 1);
});

test("held results can be discarded or their 4473 opened, from the popup only", async () => {
  const env = boot();
  const a = await env.begin(0);
  await env.closeTab(100);
  await env.result(a.jobId, "Proceed", {}, a.tabId);
  const id = env.results()[0].id;

  assert.equal((await env.fromNics({ type: "xrt/result/clear", resultId: id })).ok, false);
  assert.equal((await env.fromNics({ type: "xrt/result/open", resultId: id })).ok, false);
  assert.equal(env.results().length, 1);

  // The tab reopened for it is still there: it is shown rather than opened again.
  env.formTabs = [202];
  assert.equal((await env.send({ type: "xrt/result/open", resultId: id })).ok, true);
  assert.deepEqual(env.focused, [202]);
  env.formTabs = [];
  assert.equal((await env.send({ type: "xrt/result/open", resultId: id })).ok, true);
  assert.equal(env.tabsCreated.at(-1).url, form(0).url);

  assert.equal((await env.send({ type: "xrt/result/clear", resultId: id })).ok, true);
  assert.equal(env.store.results, undefined);
  assert.equal(env.badge, "");
});

// --- Check NTN Status ---------------------------------------------------------------------------

test("only final responses on Check NTN Status are picked up, and only from NICS", async () => {
  const env = boot();
  for (const status of ["Researching", "New", "Open", "Delayed", "Expired", ""]) {
    assert.deepEqual(await env.row(status), { ok: true, state: "none" }, status);
  }
  assert.deepEqual(await env.row("Proceed", { ntn: "" }), { ok: true, state: "none" });
  const msg = { type: "xrt/nics/status-row", ntn: "ABC123XYZ", status: "Proceed", name: "X", created: "" };
  assert.equal((await env.send(msg, form().tab)).ok, false);
  assert.equal((await env.send(msg)).ok, false);
  assert.equal(env.store.results, undefined);
  assert.equal(env.q27.length, 0);
});

test("a Check NTN Status result with no check on record is offered to the open 4473s and held if none takes it", async () => {
  const env = boot();
  env.formTabs = [150, 151];
  env.q27Reply = env.noMatch;

  const res = await env.row("Proceed");
  assert.deepEqual(res, { ok: true, state: "held", response: "Proceed", reopened: false });
  assert.deepEqual(env.q27.map((w) => w.tabId), [150, 151]);
  const offer = env.q27[0];
  assert.deepEqual(
    { formUrl: offer.formUrl, name: offer.name, ntn: offer.ntn, date: offer.date, response: offer.response, place: offer.place },
    { formUrl: undefined, name: "TESTER, TEST E", ntn: "ABC123XYZ", date: "12/17/2026", response: "Proceed", place: "ask" }
  );
  assert.match(offer.received, /^\d{4}-\d\d-\d\d$/);
  assert.equal(env.tabsCreated.length, 0, "no 4473 is known, so none is opened");
  assert.equal(env.results().length, 1);
  assert.equal(env.badge, "1");

  // The same row seen again (the page re-rendered) does not hold it twice.
  await env.row("Proceed");
  assert.equal(env.results().length, 1);

  // The buyer's 4473 is opened: it takes the result.
  env.q27Reply = () => ({ ok: true, results: { q27a: "written", q27b: "written", q27c: "written" } });
  await env.formReady(3, 160);
  assert.equal(env.q27.at(-1).tabId, 160);
  assert.equal(env.store.results, undefined);

  // NICS showing that row again is passed on again: the 4473 has it already and says so.
  env.q27Reply = () => ({ ok: true, results: { q27a: "unchanged", q27b: "unchanged", q27c: "unchanged" } });
  const again = await env.row("Proceed");
  assert.equal(again.state, "sent");
  assert.deepEqual(again.results, { q27a: "unchanged", q27b: "unchanged", q27c: "unchanged" });
  assert.equal(env.store.results, undefined);
});

test("a result page with no job is passed on like a Check NTN Status row, Delayed included", async () => {
  const env = boot();
  env.formTabs = [150];
  env.tabUrl[150] = form(3).url;
  env.q27Reply = () => ({ ok: true, results: {}, asking: true });

  // In the list, Delayed is a check still waiting; on a result page it is the response.
  assert.deepEqual(await env.row("Delayed"), { ok: true, state: "none" });
  const res = await env.row("Delayed", { page: "result", created: "" });
  assert.equal(res.state, "asking");
  const w = env.q27.at(-1);
  assert.deepEqual(
    { formUrl: w.formUrl, ntn: w.ntn, response: w.response, place: w.place, date: w.date },
    { formUrl: undefined, ntn: "ABC123XYZ", response: "Delayed", place: "ask", date: undefined }
  );
});

test("a 4473 that has to ask the user keeps the result held until they answer", async () => {
  const env = boot();
  env.formTabs = [150];
  env.tabUrl[150] = form(3).url;
  env.q27Reply = () => ({ ok: true, results: {}, asking: true });

  const res = await env.row("Denied");
  assert.deepEqual(res, { ok: true, state: "asking", response: "Denied", formTabId: 150 });
  const id = env.results()[0].id;
  assert.equal(env.results()[0].askingTabId, 150);

  // Seen again while the question is open: not offered a second time.
  assert.equal((await env.row("Denied")).state, "asking");
  assert.equal(env.q27.length, 1);

  const asker = { id: 150, url: form(3).url };
  const settled = (accepted, tab = asker) => env.send({ type: "xrt/result/settled", resultId: id, accepted }, tab);
  // Only the tab that is asking can answer.
  await settled(true, { id: 151, url: form(4).url });
  assert.equal((await env.fromNics({ type: "xrt/result/settled", resultId: id, accepted: true })).ok, false);
  assert.equal(env.results().length, 1);

  // Another 4473 loading while the first is still asking is not asked the same thing.
  await env.formReady(4, 151);
  assert.equal(env.q27.length, 1);
  assert.equal(env.results()[0].askingTabId, 150);

  // "Not this 4473": it stays held.
  await settled(false);
  assert.equal(env.results().length, 1);
  assert.equal(env.results()[0].askingTabId, undefined);

  // Offered again on the next load; this time the user takes it.
  await env.formReady(3, 150);
  assert.equal(env.results()[0].askingTabId, 150);
  await settled(true);
  assert.equal(env.store.results, undefined);
  assert.equal(env.badge, "");
});

test("a Check NTN Status result for a check started here goes to that check's 4473 and ends the job", async () => {
  const env = boot();
  const { jobId } = await env.begin(); // 4473 tab 100
  await env.result(jobId, "Researching");
  const date = env.q27[0].date;

  const res = await env.row("Proceed");
  assert.equal(res.state, "sent");
  assert.equal(res.formTabId, 100);
  const w = env.q27.at(-1);
  assert.deepEqual(
    { tabId: w.tabId, formUrl: w.formUrl, ntn: w.ntn, response: w.response, place: w.place },
    { tabId: 100, formUrl: form().url, ntn: "ABC123XYZ", response: "Proceed", place: "ask" }
  );
  assert.equal(w.date, date, "Q27.a stays the date already sent for this check");
  assert.equal(env.store.jobs, undefined);
  assert.equal(env.store.results, undefined);
});

test("a Dev Mode test buyer is marked for the NICS tab and the popup, and is never written to the 4473", async () => {
  const env = boot();
  const started = await env.start(0, { test: true });
  assert.equal(started.ok, true);
  const tabId = env.job(started.jobId).openedTabId;
  const claim = await env.claim(tabId);
  assert.equal(claim.job.test, true);
  assert.equal((await env.list())[0].test, true);

  const res = await env.result(started.jobId, "Proceed", {}, tabId);
  assert.deepEqual({ ok: res.ok, error: res.error }, { ok: false, error: "This is a Dev Mode test buyer. Nothing is written to the 4473." });
  assert.equal(env.q27.length, 0);
  assert.equal(env.results().length, 0);
});

test("an ordinary check is not marked as a test", async () => {
  const env = boot();
  const { jobId, tabId } = await env.begin();
  assert.equal(env.job(jobId).test, undefined);
  assert.equal((await env.claim(tabId)).job.test, undefined);
  assert.equal((await env.list())[0].test, false);
});

// ---------------------------------------------------------------------------
// Test buyers from the options page (Dev Mode)

const OPTIONS_TAB = { id: 500, index: 7, url: `chrome-extension://${EXT}/options/options.html` };
const startTest = (env, buyerId, sender = { tab: OPTIONS_TAB, url: OPTIONS_TAB.url }) =>
  new Promise((resolve) => env.listeners.message({ type: "xrt/test/start", buyerId }, { id: EXT, ...sender }, (r) => resolve(plain(r))));

test("Dev Mode: the options page starts a check with a made-up buyer and no 4473", async () => {
  const env = boot();
  env.settings = { devMode: true };
  const res = await startTest(env, "alien");
  assert.equal(res.ok, true);
  assert.deepEqual(plain(env.tabsCreated), [{ url: "https://www.cjis.gov/nics/PRServletSSO", index: 8, openerTabId: 500 }]);

  const job = env.job(res.jobId);
  assert.deepEqual({ test: job.test, formUrl: job.formUrl, sourceTabId: job.sourceTabId }, { test: true, formUrl: "", sourceTabId: -1 });
  // Read from its payload here, the way the 4473 page reads a real one.
  assert.deepEqual([job.buyer.lastName, job.buyer.citizenship], ["Specimen", "F"]);
  assert.deepEqual(job.buyer.arn, { type: "AR", number: "A012345678", sanitized: true });

  // The NICS tab opened for it takes it, marked as a test.
  const claim = await env.claim(job.openedTabId);
  assert.deepEqual([claim.job.id, claim.job.test], [res.jobId, true]);
  const [view] = await env.list();
  assert.deepEqual({ test: view.test, hasForm: view.hasForm }, { test: true, hasForm: false });

  // Several at once are fine (no 4473 to be "the same"), up to the usual limit.
  for (const id of ["citizen", "nmn", "i94", "names"]) assert.equal((await startTest(env, id)).ok, true);
  assert.deepEqual({ ok: false, code: "limit" }, (({ ok, code }) => ({ ok, code }))(await startTest(env, "gaps")));
});

test("test buyers are refused outside Dev Mode, from other pages, and for unknown ids", async () => {
  const env = boot();
  assert.match((await startTest(env, "citizen")).error, /only available in Dev Mode/);

  env.settings = { devMode: true };
  assert.equal((await startTest(env, "nobody")).ok, false);
  // A FastBound or NICS page can't ask for one.
  assert.equal((await startTest(env, "citizen", { tab: form().tab, url: form().url })).error, "Not allowed.");
  assert.equal((await startTest(env, "citizen", { tab: { id: 201, url: NICS_URL }, url: NICS_URL })).error, "Not allowed.");
  assert.equal((await startTest(env, "citizen", {})).error, "Not allowed.");
  assert.equal(env.store.jobs, undefined);
  assert.equal(env.tabsCreated.length, 0);
});

test("a 4473 loading or a NICS result never matches a test buyer that has no 4473", async () => {
  const env = boot();
  env.settings = { devMode: true };
  const { jobId } = await startTest(env, "citizen");
  const tabId = env.job(jobId).openedTabId;
  await env.claim(tabId);

  await env.formReady(0, 100);
  assert.equal(env.q27.length, 0);
  const res = await env.result(jobId, "Proceed", {}, tabId);
  assert.equal(res.ok, false);
  assert.equal(env.q27.length, 0);
  assert.equal(env.tabsCreated.length, 1, "no 4473 is ever opened for it");
});
