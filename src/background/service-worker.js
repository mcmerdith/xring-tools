/**
 * X-Ring Tools service worker.
 *
 * Owns the single active Job:
 *   { id, createdAt, sourceTabId, formUrl, buyer, warnings: [{level, text}], nicsTabId,
 *     written: {a,b,c}, ntn, status?, progress? }
 *
 * Buyer data lives ONLY in chrome.storage.session (RAM, cleared on browser restart) and is
 * removed when the job completes, its 4473 tab closes, the user clears it, or the TTL expires.
 */
importScripts("../shared/xrt.js", "../shared/buyer.js", "../shared/nics-status.js");

const { Msg, StorageKey, Buyer, NicsStatus } = XRT;
const TTL_ALARM = "xrt-job-ttl";

const FASTBOUND_EDIT = /^https:\/\/cloud\.fastbound\.com\/[^/]+\/Form4473s\/R4\/Edit\/[^/?#]+$/i;
const NICS_ORIGIN = "https://www.cjis.gov";

// Session storage defaults to TRUSTED_CONTEXTS, but set it explicitly: content scripts must
// never read buyer data directly; they ask the service worker.
chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }).catch(() => {});

// ---------------------------------------------------------------------------
// Job store
// ---------------------------------------------------------------------------

async function getJob() {
  const { [StorageKey.JOB]: job } = await chrome.storage.session.get(StorageKey.JOB);
  if (!job) return null;
  if (Date.now() - job.createdAt > XRT.JOB_TTL_MINUTES * 60_000) {
    await clearJob("expired");
    return null;
  }
  return job;
}

async function saveJob(job) {
  await chrome.storage.session.set({ [StorageKey.JOB]: job });
}

async function clearJob(reason) {
  await chrome.storage.session.remove(StorageKey.JOB);
  await chrome.alarms.clear(TTL_ALARM);
  await chrome.action.setBadgeText({ text: "" });
  XRT.log("Job cleared:", reason);
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/** Warnings from the 4473 content script: keep well-formed `{level, text}` entries only. */
function cleanWarnings(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((w) => w && typeof w === "object" && typeof w.text === "string")
    .map((w) => ({ level: w.level === "info" ? "info" : "manual", text: w.text }));
}

async function startJob(msg, sender) {
  const tab = sender.tab;
  if (!tab || !FASTBOUND_EDIT.test(msg.formUrl || "") || !(tab.url || "").startsWith(msg.formUrl)) {
    return { ok: false, error: "Not a FastBound 4473 Edit page." };
  }
  if (!msg.buyer || typeof msg.buyer !== "object") return { ok: false, error: "Missing buyer data." };

  const job = {
    id: crypto.randomUUID(),
    createdAt: Date.now(),
    sourceTabId: tab.id,
    formUrl: msg.formUrl,
    buyer: msg.buyer,
    warnings: cleanWarnings(msg.warnings),
    nicsTabId: null,
    written: { a: false, b: false, c: false },
    ntn: null,
  };

  // Save before opening NICS, so the job is there whenever the new tab asks for it.
  await saveJob(job); // replaces any previous job
  try {
    const nicsTab = await chrome.tabs.create({
      url: XRT.NICS_START_URL, // fixed; never a page-supplied URL
      index: tab.index + 1,
      openerTabId: tab.id,
    });
    job.nicsTabId = nicsTab.id;
  } catch (err) {
    await clearJob("could not open NICS");
    return { ok: false, error: "Could not open the NICS tab." };
  }
  await saveJob(job);
  await chrome.alarms.create(TTL_ALARM, { delayInMinutes: XRT.JOB_TTL_MINUTES });
  await chrome.action.setBadgeBackgroundColor({ color: "#f59e0b" });
  await chrome.action.setBadgeText({ text: "ON" });
  XRT.log("Job started", job.id);
  return { ok: true, jobId: job.id };
}

/** Return the active job to the NICS content script or popup. */
async function getJobFor(sender) {
  const job = await getJob();
  if (!job) return { ok: true, job: null };
  const fromNics = sender.tab && (sender.tab.url || "").startsWith(NICS_ORIGIN + "/");
  const fromExtension = !sender.tab; // popup
  if (!fromNics && !fromExtension) return { ok: false, error: "Not allowed." };
  const view = {
    id: job.id,
    warnings: job.warnings,
    written: job.written,
    ntn: job.ntn,
    // This buyer's search already reached the result page. A search form showing after that
    // is a NEW search (e.g. "Submit a Search" in the same tab) and must not get this buyer.
    submitted: !!job.ntn || !!(job.progress && job.progress.step === "result"),
  };
  if (fromNics) {
    view.buyer = job.buyer; // only the tab that fills the form gets the record
  } else {
    // Popup status panel: the buyer's name, never the record.
    Object.assign(view, {
      buyerName: Buyer.displayName(job.buyer),
      createdAt: job.createdAt,
      expiresAt: job.createdAt + XRT.JOB_TTL_MINUTES * 60_000,
      sourceTabId: job.sourceTabId,
      nicsTabId: job.nicsTabId,
      progress: job.progress || null,
      status: job.status || "",
    });
  }
  return { ok: true, job: view };
}

/**
 * The active job, if `msg` comes from a NICS tab that is working on it. A NICS tab keeps the
 * job it loaded with, so after a cancel, expiry or a newer check it may report for a job that
 * is gone: those get `stale: true` and the tab drops its copy.
 * @returns {Promise<{job: object}|{error: object}>}
 */
async function jobForNicsMessage(msg, sender) {
  if (!sender.tab || !(sender.tab.url || "").startsWith(NICS_ORIGIN + "/")) {
    return { error: { ok: false, error: "Not allowed." } };
  }
  const job = await getJob();
  if (!job) return { error: { ok: false, stale: true, error: "No active background check." } };
  if (msg.jobId !== job.id) {
    return { error: { ok: false, stale: true, error: "This NICS tab belongs to a different background check." } };
  }
  return { job };
}

/**
 * NICS reported which step is showing and how its fill went.
 * @param {{jobId: string, step: string, state: string, problems?: number}} msg  no buyer data
 */
async function onNicsProgress(msg, sender) {
  const { job, error } = await jobForNicsMessage(msg, sender);
  if (error) return error;
  job.progress = {
    step: String(msg.step || ""),
    state: String(msg.state || ""),
    problems: Number(msg.problems) || 0,
    at: Date.now(),
  };
  await saveJob(job);
  return { ok: true };
}

/**
 * NICS result page reported an NTN and/or status. Decide what to write to the 4473.
 * @param {{jobId: string, ntn?: string, status?: string, lastName?: string, firstName?: string}} msg
 */
async function onNicsResult(msg, sender) {
  const { job, error } = await jobForNicsMessage(msg, sender);
  if (error) return error;

  // Sanity check: the result page must name the buyer, and the names must match.
  const b = job.buyer;
  const same = (x, y) => String(x || "").trim().toUpperCase() === String(y || "").trim().toUpperCase();
  if (!msg.lastName || !msg.firstName) {
    return { ok: false, error: "Could not read the buyer's name on the NICS result page. Nothing was written; update the 4473 manually." };
  }
  if (!same(msg.lastName, b.lastName) || !same(msg.firstName, b.firstName)) {
    return { ok: false, error: "NICS result name does not match the buyer on the 4473. Nothing was written." };
  }

  const decision = NicsStatus.decide(msg.status);
  if (msg.ntn) job.ntn = String(msg.ntn).trim();
  if (msg.status) job.status = String(msg.status).trim();
  job.progress = { step: "result", state: decision.action, problems: 0, at: Date.now() };

  const write = { type: Msg.Q27_WRITE, formUrl: job.formUrl };
  if (decision.action === "writeAB" || decision.action === "final") {
    if (!job.written.a) write.date = Buyer.formatDate4473(new Date());
    if (job.ntn && !job.written.b) write.ntn = job.ntn;
  }
  if (decision.action === "final" && !job.written.c) write.response = decision.response;

  if (!write.date && !write.ntn && !write.response) {
    await saveJob(job);
    return { ok: true, decision: decision.action, wrote: false };
  }

  let res;
  try {
    res = await chrome.tabs.sendMessage(job.sourceTabId, write);
  } catch (err) {
    return { ok: false, error: "The 4473 tab is not available. Was it closed or navigated away?" };
  }
  if (!res || !res.ok) return { ok: false, error: (res && res.error) || "4473 did not respond." };

  const r = res.results || {};
  // "pending" counts as handled: the field already held a different value, and the 4473 tab
  // now shows the NICS value with Replace / Keep buttons. The choice is the user's from here.
  const handled = (v) => v === "written" || v === "unchanged" || v === "pending";
  if (handled(r.q27a)) job.written.a = true;
  if (handled(r.q27b)) job.written.b = true;
  if (handled(r.q27c)) job.written.c = true;

  if (decision.action === "final" && job.written.c) {
    await clearJob("completed");
    return { ok: true, decision: decision.action, wrote: true, done: true, results: r };
  }
  await saveJob(job);
  return { ok: true, decision: decision.action, wrote: true, done: false, results: r };
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

const handlers = {
  [Msg.JOB_START]: startJob,
  [Msg.JOB_GET]: (msg, sender) => getJobFor(sender),
  [Msg.JOB_CLEAR]: async (msg, sender) => {
    if (sender.tab) return { ok: false, error: "Not allowed." }; // popup only
    await clearJob("user");
    return { ok: true };
  },
  [Msg.NICS_RESULT]: onNicsResult,
  [Msg.NICS_PROGRESS]: onNicsProgress,
};

/**
 * Everything that reads or changes the job runs one at a time, in arrival order. Handlers
 * read the job, await something (a storage write, the 4473 tab's answer) and save it back;
 * run side by side, one could bring back a job another just cleared, or overwrite a newer one.
 */
let queue = Promise.resolve();
function serialized(fn) {
  const run = queue.then(fn);
  queue = run.catch(() => {}); // a failed task must not block the ones behind it
  return run;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !msg || !Object.hasOwn(handlers, msg.type)) return false;
  serialized(() => handlers[msg.type](msg, sender))
    .then(sendResponse)
    .catch((err) => {
      XRT.warn("Handler failed:", msg.type, err && err.message);
      sendResponse({ ok: false, error: "Internal error." });
    });
  return true; // async response
});

chrome.tabs.onRemoved.addListener((tabId) => {
  serialized(async () => {
    const job = await getJob();
    if (job && job.sourceTabId === tabId) await clearJob("4473 tab closed");
  }).catch((err) => XRT.warn("Tab cleanup failed:", err && err.message));
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== TTL_ALARM) return;
  serialized(() => clearJob("expired")).catch((err) => XRT.warn("Expiry failed:", err && err.message));
});
