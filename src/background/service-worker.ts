/**
 * X-Ring Tools service worker.
 *
 * Owns the active Jobs (see `Job` in shared/types.ts): one per 4473, a few at a time.
 *
 * Buyer data lives ONLY in chrome.storage.session (RAM, cleared on browser restart). A job is
 * removed when it completes, the user cancels it, it expires, or its 4473 tab closes before
 * the search was submitted.
 *
 * Jobs and NICS tabs: a job starts out waiting. It is bound to a NICS tab when autofill starts
 * there (`claimJob`), and from then on only that tab may report for it. If the tab closes or
 * leaves NICS before the search is submitted, the job goes back to waiting.
 */
import * as XRT from "../shared/xrt.ts";
import * as Buyer from "../shared/buyer.ts";
import * as NicsStatus from "../shared/nics-status.ts";
import { errorText } from "../shared/messaging.ts";
import type {
  Failure,
  Job,
  JobActiveMsg,
  JobClaimMsg,
  JobClaimReply,
  JobClearMsg,
  JobListReply,
  JobStartMsg,
  JobStartReply,
  Message,
  NicsJobView,
  NicsProgressMsg,
  NicsResultMsg,
  NicsResultReply,
  PopupJobView,
  Q27Outcome,
  Q27Results,
  Q27WriteMsg,
  Q27WriteReply,
  Reply,
  TabFocusMsg,
  Warning,
} from "../shared/types.ts";

const { Msg, StorageKey } = XRT;
type Sender = chrome.runtime.MessageSender;

const TTL_ALARM = "xrt-job-ttl";
const TTL_MS = XRT.JOB_TTL_MINUTES * 60_000;

const FASTBOUND_EDIT = /^https:\/\/cloud\.fastbound\.com\/[^/]+\/Form4473s\/R4\/Edit\/[^/?#]+$/i;
const NICS_ORIGIN = "https://www.cjis.gov";

const NOT_ALLOWED: Failure = { ok: false, error: "Not allowed." };
const isNicsUrl = (url: string | undefined): boolean => (url || "").startsWith(NICS_ORIGIN + "/");
const fromNics = (sender: Sender): boolean => isNicsUrl(sender.tab?.url);

// Session storage defaults to TRUSTED_CONTEXTS, but set it explicitly: content scripts must
// never read buyer data directly; they ask the service worker.
chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }).catch(() => {});

// ---------------------------------------------------------------------------
// Job store
// ---------------------------------------------------------------------------

/** Store the jobs, and keep the toolbar badge (job count) and the expiry alarm in step. */
async function saveJobs(jobs: Job[]): Promise<void> {
  if (jobs.length) {
    await chrome.storage.session.set({ [StorageKey.JOBS]: jobs });
    await chrome.alarms.create(TTL_ALARM, { when: Math.min(...jobs.map((j) => j.expiresAt)) });
    await chrome.action.setBadgeBackgroundColor({ color: "#f59e0b" });
  } else {
    await chrome.storage.session.remove(StorageKey.JOBS);
    await chrome.alarms.clear(TTL_ALARM);
  }
  await chrome.action.setBadgeText({ text: jobs.length ? String(jobs.length) : "" });
}

/** The active jobs. Expired ones are removed on the way (the alarm may not have fired yet). */
async function loadJobs(): Promise<Job[]> {
  const stored = await chrome.storage.session.get(StorageKey.JOBS);
  const all = (stored[StorageKey.JOBS] as Job[] | undefined) || [];
  const now = Date.now();
  const jobs = all.filter((j) => j.expiresAt > now);
  if (jobs.length !== all.length) {
    await saveJobs(jobs);
    XRT.log("Jobs expired:", all.length - jobs.length);
  }
  return jobs;
}

/** The search reached the result page: no more filling, and the expiry clock starts over. */
function markSubmitted(job: Job): void {
  if (job.submitted) return;
  job.submitted = true;
  job.expiresAt = Date.now() + TTL_MS;
}

// ---------------------------------------------------------------------------
// From the 4473
// ---------------------------------------------------------------------------

/** Warnings from the 4473 content script: keep well-formed `{level, text}` entries only. */
function cleanWarnings(raw: unknown): Warning[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((w): w is { level?: unknown; text: string } => !!w && typeof w === "object" && typeof w.text === "string")
    .map((w) => ({ level: w.level === "info" ? "info" : "manual", text: w.text }));
}

async function startJob(msg: JobStartMsg, sender: Sender): Promise<JobStartReply> {
  const tab = sender.tab;
  if (!tab || tab.id === undefined || !FASTBOUND_EDIT.test(msg.formUrl || "") || !(tab.url || "").startsWith(msg.formUrl)) {
    return { ok: false, error: "Not a FastBound 4473 Edit page." };
  }
  if (!msg.buyer || typeof msg.buyer !== "object") return { ok: false, error: "Missing buyer data." };

  // One job per 4473.
  const jobs = await loadJobs();
  const existing = jobs.find((j) => j.formUrl.toLowerCase() === msg.formUrl.toLowerCase());
  if (existing?.submitted) {
    return {
      ok: false,
      code: "submitted",
      error: "A NICS check has already been submitted for this 4473. To run another, cancel it in the X-Ring Tools popup first.",
    };
  }
  if (existing && msg.restart !== true) {
    return { ok: false, code: "in-progress", error: "A NICS check is in progress for this 4473." };
  }
  if (!existing && jobs.length >= XRT.MAX_JOBS) {
    return {
      ok: false,
      code: "limit",
      error: `${XRT.MAX_JOBS} background checks are already active. Finish or cancel one in the X-Ring Tools popup first.`,
    };
  }
  // A restart replaces the job: the NICS tab that had the old one is told it is stale.
  const others = jobs.filter((j) => j !== existing);

  const now = Date.now();
  const job: Job = {
    id: crypto.randomUUID(),
    createdAt: now,
    expiresAt: now + TTL_MS,
    sourceTabId: tab.id,
    formUrl: msg.formUrl,
    buyer: msg.buyer,
    warnings: cleanWarnings(msg.warnings),
    openedTabId: null,
    nicsTabId: null,
    submitted: false,
    written: { a: false, b: false, c: false },
    ntn: null,
  };

  // Save before opening NICS, so the job is there whenever the new tab asks for it.
  await saveJobs([...others, job]);
  try {
    const nicsTab = await chrome.tabs.create({
      url: XRT.NICS_START_URL, // fixed; never a page-supplied URL
      index: tab.index + 1,
      openerTabId: tab.id,
    });
    job.openedTabId = nicsTab.id ?? null;
  } catch {
    await saveJobs(others);
    return { ok: false, error: "Could not open the NICS tab." };
  }
  await saveJobs([...others, job]);
  XRT.log(existing ? "Job restarted" : "Job started", job.id);
  return { ok: true, jobId: job.id };
}

// ---------------------------------------------------------------------------
// From the popup
// ---------------------------------------------------------------------------

/** The popup's status list: buyers' names, never their records. */
async function listJobs(sender: Sender): Promise<JobListReply> {
  if (sender.tab) return NOT_ALLOWED;
  const jobs = await loadJobs();
  const views = jobs
    .sort((a, b) => a.createdAt - b.createdAt)
    .map(
      (job): PopupJobView => ({
        id: job.id,
        buyerName: Buyer.displayName(job.buyer),
        warnings: job.warnings,
        written: job.written,
        ntn: job.ntn,
        submitted: job.submitted,
        createdAt: job.createdAt,
        expiresAt: job.expiresAt,
        sourceTabId: job.sourceTabId,
        nicsTabId: job.nicsTabId,
        progress: job.progress || null,
        status: job.status || "",
      })
    );
  return { ok: true, jobs: views };
}

async function cancelJob(msg: JobClearMsg, sender: Sender): Promise<Reply> {
  if (sender.tab) return NOT_ALLOWED;
  const jobs = await loadJobs();
  const rest = jobs.filter((j) => j.id !== msg.jobId);
  if (rest.length !== jobs.length) {
    await saveJobs(rest);
    XRT.log("Job cancelled", String(msg.jobId));
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// From NICS tabs
// ---------------------------------------------------------------------------

/** Is this tab still showing NICS? (We only see the URLs of sites we have access to.) */
async function tabOnNics(tabId: number): Promise<boolean> {
  try {
    return isNicsUrl((await chrome.tabs.get(tabId)).url);
  } catch {
    return false; // closed
  }
}

/**
 * The job for a NICS tab.
 *
 * - The tab already has one: give it back (the page was reloaded, or it is on its result page).
 * - Otherwise, only when a new search form is showing (step "subject"), a waiting job is bound
 *   to the tab: the one "NICS Web" opened this tab for, else the only one waiting, else the
 *   one the user picked. With several waiting and no pick, the names are returned to choose from.
 */
async function claimJob(msg: JobClaimMsg, sender: Sender): Promise<JobClaimReply> {
  const tabId = sender.tab?.id;
  if (!fromNics(sender) || tabId === undefined) return NOT_ALLOWED;

  const view = (job: Job): NicsJobView => ({ id: job.id, buyer: job.buyer, warnings: job.warnings, submitted: job.submitted });

  const jobs = await loadJobs();
  const bound = jobs.find((j) => j.nicsTabId === tabId);
  // A submitted job is only this tab's while its result page shows; a search form after that
  // is a new search, for another buyer.
  if (bound && (msg.step === "result" || !bound.submitted)) return { ok: true, job: view(bound) };
  if (msg.step !== "subject") return { ok: true, job: null };

  // Jobs whose tab went away before submitting are waiting again.
  let changed = false;
  for (const job of jobs) {
    if (job.nicsTabId !== null && job.nicsTabId !== tabId && !job.submitted && !(await tabOnNics(job.nicsTabId))) {
      job.nicsTabId = null;
      changed = true;
    }
  }

  const waiting = jobs.filter((j) => j.nicsTabId === null && !j.submitted);
  let pick: Job | undefined;
  if (msg.jobId !== undefined) {
    pick = waiting.find((j) => j.id === msg.jobId);
    if (!pick) {
      if (changed) await saveJobs(jobs);
      return { ok: false, error: "That background check is no longer waiting." };
    }
  } else {
    pick = waiting.find((j) => j.openedTabId === tabId) ?? (waiting.length === 1 ? waiting[0] : undefined);
  }
  if (!pick) {
    if (changed) await saveJobs(jobs);
    const choices = waiting.map((j) => ({ id: j.id, name: Buyer.displayName(j.buyer) }));
    return { ok: true, job: null, ...(choices.length > 1 && { choices }) };
  }

  if (bound) bound.nicsTabId = null; // its result page is gone from this tab
  pick.nicsTabId = tabId;
  await saveJobs(jobs);
  XRT.log("Job bound to a NICS tab", pick.id);
  return { ok: true, job: view(pick) };
}

interface Held {
  jobs: Job[];
  job: Job;
}

/**
 * The job `msg` is about, if it comes from the NICS tab working on it. A NICS tab keeps the
 * job it took, so after a cancel, expiry, restart or a move to another tab it may report for a
 * job that is no longer its own: those get `stale: true` and the tab drops its copy.
 */
async function jobForNicsMessage(msg: { jobId?: unknown }, sender: Sender): Promise<Held | Failure> {
  const tabId = sender.tab?.id;
  if (!fromNics(sender) || tabId === undefined) return NOT_ALLOWED;
  const jobs = await loadJobs();
  const job = jobs.find((j) => j.id === msg.jobId);
  if (!job) return { ok: false, stale: true, error: "This background check is no longer active." };
  if (job.nicsTabId !== tabId) {
    return { ok: false, stale: true, error: "This background check now belongs to a different NICS tab." };
  }
  return { jobs, job };
}

const isFailure = (x: Held | Failure): x is Failure => "ok" in x;

async function checkActive(msg: JobActiveMsg, sender: Sender): Promise<Reply> {
  const held = await jobForNicsMessage(msg, sender);
  return isFailure(held) ? held : { ok: true };
}

/** NICS reported which step is showing and how its fill went. No buyer data. */
async function onNicsProgress(msg: NicsProgressMsg, sender: Sender): Promise<Reply> {
  const held = await jobForNicsMessage(msg, sender);
  if (isFailure(held)) return held;
  const { jobs, job } = held;
  job.progress = {
    step: String(msg.step || ""),
    state: String(msg.state || ""),
    problems: Number(msg.problems) || 0,
    at: Date.now(),
  };
  if (job.progress.step === "result") markSubmitted(job);
  await saveJobs(jobs);
  return { ok: true };
}

/** NICS result page reported an NTN and/or status. Decide what to write to the 4473. */
async function onNicsResult(msg: NicsResultMsg, sender: Sender): Promise<NicsResultReply> {
  const held = await jobForNicsMessage(msg, sender);
  if (isFailure(held)) return held;
  const { jobs, job } = held;

  // Sanity check: the result page must name the buyer, and the names must match.
  const b = job.buyer;
  const same = (x: unknown, y: unknown): boolean =>
    String(x || "").trim().toUpperCase() === String(y || "").trim().toUpperCase();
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
  markSubmitted(job);

  // Everything known so far is sent every time, not only what is new: the 4473 page may have
  // been reloaded or reopened since the last write, losing values that were never saved. The
  // 4473 reports fields that already hold the value as "unchanged".
  const write: Q27WriteMsg = { type: Msg.Q27_WRITE, formUrl: job.formUrl };
  if (decision.action === "writeAB" || decision.action === "final") {
    job.date ??= Buyer.formatDate4473(new Date());
    write.date = job.date;
    if (job.ntn) write.ntn = job.ntn;
  }
  if (decision.action === "final") write.response = decision.response;

  if (!write.date && !write.ntn && !write.response) {
    await saveJobs(jobs);
    return { ok: true, decision: decision.action, wrote: false };
  }

  const sent = await writeTo4473(job, write);
  if ("ok" in sent) {
    await saveJobs(jobs); // a reopened tab is remembered even if it wasn't ready
    return sent;
  }

  const r = sent.results;
  // "pending" counts as handled: the field already held a different value, and the 4473 tab
  // now shows the NICS value with Replace / Keep buttons. The choice is the user's from here.
  const handled = (v: Q27Outcome | undefined): boolean => v !== undefined && v !== "missing";
  job.written = { a: handled(r.q27a), b: handled(r.q27b), c: handled(r.q27c) };

  const where = { formTabId: sent.tabId, reopened: sent.reopened };
  if (decision.action === "final" && job.written.c) {
    await saveJobs(jobs.filter((j) => j !== job));
    XRT.log("Job completed", job.id);
    return { ok: true, decision: decision.action, wrote: true, done: true, results: r, ...where };
  }
  await saveJobs(jobs);
  return { ok: true, decision: decision.action, wrote: true, done: false, results: r, ...where };
}

// ---------------------------------------------------------------------------
// Reaching the 4473
// ---------------------------------------------------------------------------

/** A reopened 4473 is tried this often, for about 15 s while it loads (3 s on a later attempt). */
const REOPEN_POLL_MS = 500;
const REOPEN_TRIES = 30;
const REOPEN_RETRIES = 6;

const isFormUrl = (url: string | undefined): boolean => {
  try {
    const u = new URL(url || "");
    return FASTBOUND_EDIT.test(u.origin + u.pathname);
  } catch {
    return false;
  }
};

/** Ask one tab to write Q27. Null if it can't: closed, not a 4473 page, or a different 4473. */
async function tryWrite(tabId: number, write: Q27WriteMsg): Promise<Q27WriteReply | null> {
  try {
    const res = await chrome.tabs.sendMessage<Q27WriteMsg, Q27WriteReply>(tabId, write);
    return !res || (!res.ok && res.code === "wrong-form") ? null : res;
  } catch {
    return null;
  }
}

/** Tabs showing this 4473 (we can see the URLs of FastBound tabs). */
async function tabsShowing(formUrl: string): Promise<number[]> {
  try {
    const tabs = await chrome.tabs.query({ url: formUrl + "*" });
    return tabs.map((t) => t.id).filter((id): id is number => id !== undefined);
  } catch {
    return [];
  }
}

async function tabExists(tabId: number): Promise<boolean> {
  try {
    await chrome.tabs.get(tabId);
    return true;
  } catch {
    return false;
  }
}

interface Written4473 {
  tabId: number;
  reopened: boolean;
  results: Q27Results;
}

/**
 * Write Q27 values into the job's 4473, wherever it is: the tab it was last seen in, any other
 * tab showing it, or, if it was closed or navigated away, a new background tab opened for it.
 * (`formUrl` was checked to be a FastBound 4473 Edit URL, and the sender's own, when the job
 * started.) Updates `job.sourceTabId` to the tab that took the values.
 */
async function writeTo4473(job: Job, write: Q27WriteMsg): Promise<Written4473 | Failure> {
  const answer = (tabId: number, res: Q27WriteReply, reopened: boolean): Written4473 | Failure => {
    if (!res.ok) return { ok: false, error: res.error || "The 4473 did not respond." };
    job.sourceTabId = tabId;
    return { tabId, reopened, results: res.results || {} };
  };

  for (const tabId of new Set([job.sourceTabId, ...(await tabsShowing(job.formUrl))])) {
    const res = await tryWrite(tabId, write);
    if (res) return answer(tabId, res, false);
  }

  // Not open anywhere. Reopen it, but only once: if the tab we opened is still there and
  // still not answering (FastBound wants a sign-in, say), opening more won't help.
  let tabId = job.reopenedTabId;
  let tries = REOPEN_RETRIES;
  if (tabId === undefined || !(await tabExists(tabId))) {
    try {
      tabId = (await chrome.tabs.create({ url: job.formUrl, active: false })).id;
    } catch {
      tabId = undefined;
    }
    if (tabId === undefined) {
      return { ok: false, error: "The 4473 tab was closed and could not be reopened. Open the 4473 again, then use Try again." };
    }
    job.reopenedTabId = tabId;
    tries = REOPEN_TRIES;
    XRT.log("Reopened the 4473 for job", job.id);
  }
  for (let n = 0; n < tries; n++) {
    if (n) await new Promise((resolve) => setTimeout(resolve, REOPEN_POLL_MS));
    const res = await tryWrite(tabId, write);
    if (res) return answer(tabId, res, true);
  }
  return {
    ok: false,
    error:
      "The 4473 tab was closed. It was reopened in a new tab, but that tab is not ready (FastBound may need you to sign in). Check it, then use Try again.",
  };
}

/** A NICS tab's "Go to the 4473" button. Only ever switches to a tab showing a 4473. */
async function focusFormTab(msg: TabFocusMsg, sender: Sender): Promise<Reply> {
  if (!fromNics(sender) || typeof msg.tabId !== "number") return NOT_ALLOWED;
  try {
    const tab = await chrome.tabs.get(msg.tabId);
    if (!isFormUrl(tab.url)) return { ok: false, error: "That tab no longer shows the 4473." };
    await chrome.tabs.update(msg.tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return { ok: true };
  } catch {
    return { ok: false, error: "The 4473 tab is closed." };
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

/** Route a message to its handler; undefined for anything that isn't ours to answer. */
function handle(msg: Message, sender: Sender): Promise<Reply> | undefined {
  switch (msg.type) {
    case Msg.JOB_START:
      return startJob(msg, sender);
    case Msg.JOB_LIST:
      return listJobs(sender);
    case Msg.JOB_CLEAR:
      return cancelJob(msg, sender);
    case Msg.JOB_CLAIM:
      return claimJob(msg, sender);
    case Msg.JOB_ACTIVE:
      return checkActive(msg, sender);
    case Msg.NICS_RESULT:
      return onNicsResult(msg, sender);
    case Msg.NICS_PROGRESS:
      return onNicsProgress(msg, sender);
    case Msg.TAB_FOCUS:
      return focusFormTab(msg, sender);
    default:
      return undefined;
  }
}

const HANDLED = new Set<string>([
  Msg.JOB_START,
  Msg.JOB_LIST,
  Msg.JOB_CLEAR,
  Msg.JOB_CLAIM,
  Msg.JOB_ACTIVE,
  Msg.NICS_RESULT,
  Msg.NICS_PROGRESS,
  Msg.TAB_FOCUS,
]);

/**
 * Everything that reads or changes the jobs runs one at a time, in arrival order. Handlers
 * read the jobs, await something (a storage write, the 4473 tab's answer) and save them back;
 * run side by side, one could bring back a job another just removed, or undo its changes.
 */
let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn);
  queue = run.catch(() => {}); // a failed task must not block the ones behind it
  return run;
}

chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  const type = msg && typeof msg === "object" ? (msg as { type?: unknown }).type : undefined;
  if (sender.id !== chrome.runtime.id || typeof type !== "string" || !HANDLED.has(type)) return false;
  serialized(async () => handle(msg as Message, sender))
    .then(sendResponse)
    .catch((err: unknown) => {
      XRT.warn("Handler failed:", type, errorText(err));
      sendResponse({ ok: false, error: "Internal error." } satisfies Failure);
    });
  return true; // async response
});

chrome.tabs.onRemoved.addListener((tabId) => {
  serialized(async () => {
    const jobs = await loadJobs();
    // 4473 closed before the search was submitted: the check is abandoned. After submission
    // the job stays, and the 4473 is reopened when there is a result to write (writeTo4473).
    // NICS tab closed: its job waits again.
    const rest = jobs.filter((j) => j.sourceTabId !== tabId || j.submitted);
    let changed = rest.length !== jobs.length;
    for (const job of rest) {
      if (job.nicsTabId === tabId || job.openedTabId === tabId) {
        if (job.nicsTabId === tabId) job.nicsTabId = null;
        if (job.openedTabId === tabId) job.openedTabId = null;
        changed = true;
      }
    }
    if (changed) await saveJobs(rest);
  }).catch((err: unknown) => XRT.warn("Tab cleanup failed:", errorText(err)));
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== TTL_ALARM) return;
  // Loading drops what has expired; saving sets the alarm for the next one.
  serialized(async () => saveJobs(await loadJobs())).catch((err: unknown) => XRT.warn("Expiry failed:", errorText(err)));
});
