/**
 * X-Ring Tools service worker.
 *
 * Owns the active Jobs (see `Job` in shared/types.ts): one per 4473, a few at a time.
 *
 * Buyer data lives ONLY in chrome.storage.session (RAM, cleared on browser restart). A job is
 * removed when its final response arrives, the user cancels it, or it expires. Closing the 4473
 * tab does not end it.
 *
 * A final response becomes a held result (see `HeldResult`: name, NTN and response, no buyer
 * record). It goes to its 4473 straight away if that is open; otherwise the 4473 is reopened,
 * and the result waits until a matching 4473 page loads and asks for it (`onFormReady`).
 * Results read from the Check NTN Status page take the same route.
 *
 * Jobs and NICS tabs: a job starts out waiting. It is bound to a NICS tab when autofill starts
 * there (`claimJob`), and from then on only that tab may report for it. If the tab closes or
 * leaves NICS before the search is submitted, the job goes back to waiting.
 */
import * as XRT from "../shared/xrt.ts";
import * as Buyer from "../shared/buyer.ts";
import * as NicsStatus from "../shared/nics-status.ts";
import * as Settings from "../shared/settings.ts";
import { TEST_BUYERS } from "../shared/test-buyers.ts";
import { errorText } from "../shared/messaging.ts";
import type {
  Failure,
  FormReadyMsg,
  HeldResult,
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
  NicsStatusRowMsg,
  NicsStatusRowReply,
  PopupJobView,
  PopupResultView,
  Q27Outcome,
  Q27Results,
  Q27WriteMsg,
  Q27WriteReply,
  Reply,
  ResultClearMsg,
  ResultOpenMsg,
  ResultSettledMsg,
  TabFocusMsg,
  TestStartMsg,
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

async function stored<T>(key: string): Promise<T[]> {
  return ((await chrome.storage.session.get(key))[key] as T[] | undefined) || [];
}

/** The toolbar badge: how many checks are active plus how many results are waiting. */
async function refreshBadge(): Promise<void> {
  const count = (await stored(StorageKey.JOBS)).length + (await stored(StorageKey.RESULTS)).length;
  if (count) await chrome.action.setBadgeBackgroundColor({ color: "#f59e0b" });
  await chrome.action.setBadgeText({ text: count ? String(count) : "" });
}

/** Store the jobs, and keep the toolbar badge and the expiry alarm in step. */
async function saveJobs(jobs: Job[]): Promise<void> {
  if (jobs.length) {
    await chrome.storage.session.set({ [StorageKey.JOBS]: jobs });
    await chrome.alarms.create(TTL_ALARM, { when: Math.min(...jobs.map((j) => j.expiresAt)) });
  } else {
    await chrome.storage.session.remove(StorageKey.JOBS);
    await chrome.alarms.clear(TTL_ALARM);
  }
  await refreshBadge();
}

/** The active jobs. Expired ones are removed on the way (the alarm may not have fired yet). */
async function loadJobs(): Promise<Job[]> {
  const all = await stored<Job>(StorageKey.JOBS);
  const now = Date.now();
  const jobs = all.filter((j) => j.expiresAt > now);
  if (jobs.length !== all.length) {
    await saveJobs(jobs);
    XRT.log("Jobs expired:", all.length - jobs.length);
  }
  return jobs;
}

// ---------------------------------------------------------------------------
// Held results
// ---------------------------------------------------------------------------

const loadResults = (): Promise<HeldResult[]> => stored<HeldResult>(StorageKey.RESULTS);

/** Store the results waiting for their 4473. They stay until taken, discarded, or the browser closes. */
async function saveResults(results: HeldResult[]): Promise<void> {
  const kept = results.slice(-XRT.MAX_RESULTS);
  if (kept.length) await chrome.storage.session.set({ [StorageKey.RESULTS]: kept });
  else await chrome.storage.session.remove(StorageKey.RESULTS);
  await refreshBadge();
}

/** Today's date as a date input holds it (YYYY-MM-DD, local time). */
function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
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
  if (!existing && jobs.length >= XRT.MAX_JOBS) return TOO_MANY;
  // A restart replaces the job: the NICS tab that had the old one is told it is stale.
  const others = jobs.filter((j) => j !== existing);
  const job = newJob({
    sourceTabId: tab.id,
    formUrl: msg.formUrl,
    buyer: msg.buyer,
    warnings: cleanWarnings(msg.warnings),
    ...(msg.test === true && { test: true }),
  });
  const reply = await openNicsFor(job, others, tab);
  if (reply.ok) XRT.log(existing ? "Job restarted" : "Job started", job.id);
  return reply;
}

const TOO_MANY: Failure = {
  ok: false,
  code: "limit",
  error: `${XRT.MAX_JOBS} background checks are already active. Finish or cancel one in the X-Ring Tools popup first.`,
};

function newJob(fields: Pick<Job, "sourceTabId" | "formUrl" | "buyer" | "warnings" | "test">): Job {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    createdAt: now,
    expiresAt: now + TTL_MS,
    openedTabId: null,
    nicsTabId: null,
    submitted: false,
    written: { a: false, b: false, c: false },
    ntn: null,
    ...fields,
  };
}

/** Store a new job beside `others` and open the NICS tab for it, next to `opener`. */
async function openNicsFor(job: Job, others: Job[], opener: chrome.tabs.Tab | undefined): Promise<JobStartReply> {
  // Save before opening NICS, so the job is there whenever the new tab asks for it.
  await saveJobs([...others, job]);
  try {
    const nicsTab = await chrome.tabs.create({
      url: XRT.NICS_START_URL, // fixed; never a page-supplied URL
      ...(opener?.id !== undefined && { index: opener.index + 1, openerTabId: opener.id }),
    });
    job.openedTabId = nicsTab.id ?? null;
  } catch {
    await saveJobs(others);
    return { ok: false, error: "Could not open the NICS tab." };
  }
  await saveJobs([...others, job]);
  return { ok: true, jobId: job.id };
}

/** No 4473: a test buyer started from the options page. */
const NO_FORM = { sourceTabId: -1, formUrl: "" } as const;

/**
 * Dev Mode, from the options page: start a check with one of the made-up buyers and no 4473
 * at all (a 4473 made for testing can never be deleted from FastBound). The buyer is read
 * here from its payload, the way a real one is on the 4473 page.
 */
async function startTestJob(msg: TestStartMsg, sender: Sender): Promise<JobStartReply> {
  if (!(sender.url || "").startsWith(`chrome-extension://${chrome.runtime.id}/`)) return NOT_ALLOWED;
  if (!(await Settings.load()).devMode) return { ok: false, error: "Test buyers are only available in Dev Mode." };
  const chosen = TEST_BUYERS.find((t) => t.id === msg.buyerId);
  if (!chosen) return { ok: false, error: "Unknown test buyer." };
  const jobs = await loadJobs();
  if (jobs.length >= XRT.MAX_JOBS) return TOO_MANY;

  const { buyer, warnings } = Buyer.normalize(chosen.payload, chosen.scraped);
  const job = newJob({ ...NO_FORM, buyer, warnings, test: true });
  const reply = await openNicsFor(job, jobs, sender.tab);
  if (reply.ok) XRT.log("Test job started", job.id);
  return reply;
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
        test: job.test === true,
        hasForm: !!job.formUrl,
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
  const results = (await loadResults()).map(
    (r): PopupResultView => ({
      id: r.id,
      name: r.name,
      ntn: r.ntn,
      response: r.response,
      createdAt: r.createdAt,
      hasForm: !!r.formUrl,
    })
  );
  return { ok: true, jobs: views, results };
}

async function discardResult(msg: ResultClearMsg, sender: Sender): Promise<Reply> {
  if (sender.tab) return NOT_ALLOWED;
  const results = await loadResults();
  const rest = results.filter((r) => r.id !== msg.resultId);
  if (rest.length !== results.length) {
    await saveResults(rest);
    XRT.log("Held result discarded");
  }
  return { ok: true };
}

/** The popup's "Open the 4473": show the tab with that 4473, or open it (it then asks for its result). */
async function openResultForm(msg: ResultOpenMsg, sender: Sender): Promise<Reply> {
  if (sender.tab) return NOT_ALLOWED;
  const results = await loadResults();
  const result = results.find((r) => r.id === msg.resultId);
  if (!result?.formUrl) return { ok: false, error: "The 4473 for this result is not known. Open it in FastBound." };
  try {
    const [open] = await tabsShowing(result.formUrl);
    if (open !== undefined) {
      const tab = await chrome.tabs.update(open, { active: true });
      if (tab?.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
    } else {
      const tab = await chrome.tabs.create({ url: result.formUrl });
      if (tab.id !== undefined) result.reopenedTabId = tab.id;
      await saveResults(results);
    }
    return { ok: true };
  } catch {
    return { ok: false, error: "Could not open the 4473." };
  }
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

  const view = (job: Job): NicsJobView => ({
    id: job.id,
    buyer: job.buyer,
    warnings: job.warnings,
    submitted: job.submitted,
    ...(job.test && { test: true }),
  });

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

/** A job together with the list it came from (to save back). */
interface JobRef {
  jobs: Job[];
  job: Job;
}

/**
 * The job `msg` is about, if it comes from the NICS tab working on it. A NICS tab keeps the
 * job it took, so after a cancel, expiry, restart or a move to another tab it may report for a
 * job that is no longer its own: those get `stale: true` and the tab drops its copy.
 */
async function jobForNicsMessage(msg: { jobId?: unknown }, sender: Sender): Promise<JobRef | Failure> {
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

const isFailure = (x: JobRef | Failure): x is Failure => "ok" in x;

async function checkActive(msg: JobActiveMsg, sender: Sender): Promise<Reply> {
  const ref = await jobForNicsMessage(msg, sender);
  return isFailure(ref) ? ref : { ok: true };
}

/** NICS reported which step is showing and how its fill went. No buyer data. */
async function onNicsProgress(msg: NicsProgressMsg, sender: Sender): Promise<Reply> {
  const ref = await jobForNicsMessage(msg, sender);
  if (isFailure(ref)) return ref;
  const { jobs, job } = ref;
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

const handled = (v: Q27Outcome | undefined): boolean => v !== undefined && v !== "missing";

/** NICS result page reported an NTN and/or status. Decide what to write to the 4473. */
async function onNicsResult(msg: NicsResultMsg, sender: Sender): Promise<NicsResultReply> {
  const ref = await jobForNicsMessage(msg, sender);
  if (isFailure(ref)) return ref;
  const { jobs, job } = ref;

  // The NICS tab blocks submitting a test buyer; should a result show up for one all the same,
  // it goes nowhere near the 4473.
  if (job.test) return { ok: false, error: "This is a Dev Mode test buyer. Nothing is written to the 4473." };

  // Sanity check: the result page must name the buyer, and the names must match.
  const b = job.buyer;
  const same = (x: unknown, y: unknown): boolean =>
    String(x || "").trim().toUpperCase() === String(y || "").trim().toUpperCase();
  // The result page always shows an NTN, a status and the buyer's name.
  if (!msg.ntn || !msg.status || !msg.lastName || !msg.firstName) {
    return { ok: false, error: "Could not read the NTN, status and buyer's name on the NICS result page. Nothing was written; update the 4473 manually." };
  }
  if (!same(msg.lastName, b.lastName) || !same(msg.firstName, b.firstName)) {
    return { ok: false, error: "NICS result name does not match the buyer on the 4473. Nothing was written." };
  }

  const decision = NicsStatus.decide(msg.status);
  job.ntn = String(msg.ntn).trim();
  job.status = String(msg.status).trim();
  job.progress = { step: "result", state: decision.action, problems: 0, at: Date.now() };
  markSubmitted(job);

  // Q27.a and Q27.b go to the 4473 straight away; Q27.c follows when a final status is
  // retrieved. (Open and Expired are not recorded.)
  const final = decision.action === "final";
  if (!final && decision.action !== "writeAB") {
    await saveJobs(jobs);
    return { ok: true, decision: decision.action, wrote: false };
  }
  job.date ??= Buyer.formatDate4473(new Date());

  if (!final) {
    const sent = await writeJobValues(job);
    if (!sent) {
      const reopened = await reopenForm(job);
      await saveJobs(jobs);
      return { ok: true, decision: decision.action, wrote: false, held: true, reopened };
    }
    await saveJobs(jobs);
    if ("error" in sent) return { ok: false, error: sent.error };
    return { ok: true, decision: decision.action, wrote: true, done: false, results: sent.results, formTabId: sent.tabId };
  }

  // Final: the job ends here and the buyer's record goes with it. What is left is the result,
  // which is kept until the 4473 has it.
  const result: HeldResult = {
    id: crypto.randomUUID(),
    createdAt: Date.now(),
    name: Buyer.displayName(b),
    ntn: job.ntn || "",
    response: decision.response,
    date: job.date,
    received: todayIso(),
    source: "check",
    formUrl: job.formUrl,
    formTabId: job.sourceTabId,
    ...(job.reopenedTabId !== undefined && { reopenedTabId: job.reopenedTabId }),
  };
  const results = (await loadResults()).filter((r) => r.formUrl?.toLowerCase() !== job.formUrl.toLowerCase());
  results.push(result);
  await saveJobs(jobs.filter((j) => j !== job));
  XRT.log("Job completed", job.id);

  const d = await deliver(result);
  await afterDelivery(results, result, d);
  if (d.state === "held") return { ok: true, decision: "final", wrote: false, done: true, held: true, reopened: d.reopened };
  if (d.state === "asking") return { ok: true, decision: "final", wrote: true, done: true, formTabId: d.tabId };
  return { ok: true, decision: "final", wrote: true, done: d.taken, results: d.results, formTabId: d.tabId };
}

/**
 * A check a NICS tab shows without having a job for it: a row of the Check NTN Status list, or
 * a result page. If it carries a response, that is passed on. The check may have been started
 * in another browser, or long ago, so there may be no job and no known 4473: the result is
 * then offered to the open 4473s and otherwise held. Whether to take it, where it goes and
 * what it may replace is for the 4473 to decide (see fastbound.ts), every time it is seen.
 */
async function onStatusRow(msg: NicsStatusRowMsg, sender: Sender): Promise<NicsStatusRowReply> {
  if (!fromNics(sender)) return NOT_ALLOWED;
  const decision = NicsStatus.decide(msg.status);
  const ntn = String(msg.ntn || "").trim();
  if (decision.action !== "final" || !ntn) return { ok: true, state: "none" };
  const response = decision.response;
  // In the list, Delayed marks a check that is still waiting for its response.
  if (response === XRT.Q27cResponse.DELAYED && msg.page !== "result") return { ok: true, state: "none" };

  const results = await loadResults();
  let result = results.find((r) => r.ntn.toUpperCase() === ntn.toUpperCase());
  if (result && result.response === response && result.askingTabId !== undefined && (await stillAsking(result))) {
    return { ok: true, state: "asking", response, formTabId: result.askingTabId };
  }

  // A check started here whose response was picked up on this page instead of its own.
  const jobs = await loadJobs();
  const job = jobs.find((j) => (j.ntn || "").toUpperCase() === ntn.toUpperCase());

  if (!result || result.response !== response) {
    // The date already sent to the 4473 for this check, else the day NICS says it was created.
    const date = job?.date || NicsStatus.nicsDate(msg.created);
    const formUrl = job?.formUrl ?? result?.formUrl;
    const fresh: HeldResult = {
      id: crypto.randomUUID(),
      createdAt: Date.now(),
      name: String(msg.name || "").replace(/\s+/g, " ").trim().slice(0, 120) || (job ? Buyer.displayName(job.buyer) : ""),
      ntn,
      response,
      received: todayIso(),
      source: "status",
      ...(date && { date }),
      ...(formUrl && { formUrl }),
      ...(job && { formTabId: job.sourceTabId }),
    };
    if (result) results.splice(results.indexOf(result), 1);
    results.push(fresh);
    result = fresh;
  }
  delete result.askingTabId;
  if (job) {
    await saveJobs(jobs.filter((j) => j !== job));
    XRT.log("Job completed from Check NTN Status", job.id);
  }

  const d = await deliver(result);
  await afterDelivery(results, result, d);
  if (d.state === "held") return { ok: true, state: "held", response, reopened: d.reopened };
  if (d.state === "asking") return { ok: true, state: "asking", response, formTabId: d.tabId };
  return { ok: true, state: "sent", response, results: d.results, formTabId: d.tabId };
}

// ---------------------------------------------------------------------------
// Reaching the 4473
// ---------------------------------------------------------------------------

const FORM_TABS = "https://cloud.fastbound.com/*/Form4473s/R4/Edit/*";

const isFormUrl = (url: string | undefined): boolean => {
  try {
    const u = new URL(url || "");
    return FASTBOUND_EDIT.test(u.origin + u.pathname);
  } catch {
    return false;
  }
};

/**
 * Ask one tab to write Q27. Null if it isn't the place for it: closed, not a 4473 page, a
 * different 4473, or (for a result with no known 4473) not this buyer's. A failure reply means
 * the right 4473 answered but could not do it.
 */
async function tryWrite(tabId: number, write: Q27WriteMsg): Promise<Q27WriteReply | null> {
  try {
    const res = await chrome.tabs.sendMessage<Q27WriteMsg, Q27WriteReply>(tabId, write);
    return !res || (!res.ok && (res.code === "wrong-form" || res.code === "no-match")) ? null : res;
  } catch {
    return null;
  }
}

/** Tabs showing this 4473, or any 4473 (we can see the URLs of FastBound tabs). */
async function tabsShowing(formUrl?: string): Promise<number[]> {
  try {
    const tabs = await chrome.tabs.query({ url: formUrl ? formUrl + "*" : FORM_TABS });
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

/** Is the 4473 tab that put a question about this result to the user still showing a 4473? */
async function stillAsking(result: HeldResult): Promise<boolean> {
  if (result.askingTabId === undefined) return false;
  try {
    return isFormUrl((await chrome.tabs.get(result.askingTabId)).url);
  } catch {
    return false; // closed
  }
}

/**
 * Open a closed 4473 again in a background tab, once: if the tab opened for it is still there
 * (FastBound wants a sign-in, say), opening more won't help. When the page has loaded it asks
 * for what is waiting (`onFormReady`). (`formUrl` was checked to be a FastBound 4473 Edit URL,
 * and the sender's own, when the job started.)
 * @returns whether a tab was opened
 */
async function reopenForm(owner: { formUrl?: string; reopenedTabId?: number }): Promise<boolean> {
  if (!owner.formUrl) return false;
  if (owner.reopenedTabId !== undefined && (await tabExists(owner.reopenedTabId))) return false;
  try {
    const tab = await chrome.tabs.create({ url: owner.formUrl, active: false });
    if (tab.id === undefined) return false;
    owner.reopenedTabId = tab.id;
    XRT.log("Reopened a 4473");
    return true;
  } catch {
    return false;
  }
}

/**
 * Write a job's Q27.a and Q27.b into its 4473, in the tab it was last seen in or any other
 * tab showing it. Everything known is sent every time: the 4473 page may have been reloaded
 * since the last write, losing values that were never saved; fields that already hold the
 * value come back as "unchanged". Null if the 4473 is not open.
 */
async function writeJobValues(
  job: Job,
  onlyTabId?: number
): Promise<{ tabId: number; results: Q27Results } | { error: string } | null> {
  if (!job.date || !job.ntn) return null;
  const write: Q27WriteMsg = { type: Msg.Q27_WRITE, formUrl: job.formUrl, date: job.date, ntn: job.ntn };
  const tabs = onlyTabId !== undefined ? [onlyTabId] : new Set([job.sourceTabId, ...(await tabsShowing(job.formUrl))]);
  for (const tabId of tabs) {
    const res = await tryWrite(tabId, write);
    if (!res) continue;
    if (!res.ok) return { error: res.error || "The 4473 did not respond." };
    const results = res.results || {};
    job.sourceTabId = tabId;
    // "pending" counts as handled: the field held a different value and the 4473 is asking.
    job.written = { a: handled(results.q27a), b: handled(results.q27b), c: false };
    return { tabId, results };
  }
  return null;
}

type Delivery =
  /** `taken`: the response is on the 4473 (or the user is choosing there); false if its field could not be filled. */
  | { state: "sent"; tabId: number; results: Q27Results; taken: boolean }
  | { state: "asking"; tabId: number }
  | { state: "held"; reopened: boolean };

/**
 * Offer a result to the 4473 it belongs to: the tabs showing its 4473 when that is known,
 * every open 4473 otherwise (a form only takes a result that is its own; see fastbound.ts).
 * If its 4473 is known but closed, it is reopened.
 */
async function deliver(result: HeldResult, onlyTabId?: number): Promise<Delivery> {
  const write: Q27WriteMsg = {
    type: Msg.Q27_WRITE,
    resultId: result.id,
    name: result.name,
    response: result.response,
    received: result.received,
    place: result.source === "status" ? "ask" : "initial",
    ...(result.formUrl && { formUrl: result.formUrl }),
    ...(result.date && { date: result.date }),
    ...(result.ntn && { ntn: result.ntn }),
  };
  const known = result.formTabId !== undefined && result.formUrl ? [result.formTabId] : [];
  const tabs = onlyTabId !== undefined ? [onlyTabId] : new Set([...known, ...(await tabsShowing(result.formUrl))]);
  for (const tabId of tabs) {
    const res = await tryWrite(tabId, write);
    if (!res) continue;
    // The right 4473, but it could not write: keep the result for its next load.
    if (!res.ok) return { state: "held", reopened: false };
    if (result.formUrl) result.formTabId = tabId;
    if (res.asking) {
      result.askingTabId = tabId;
      return { state: "asking", tabId };
    }
    const results = res.results || {};
    return { state: "sent", tabId, results, taken: handled(results.q27d ?? results.q27c) };
  }
  return { state: "held", reopened: onlyTabId === undefined && (await reopenForm(result)) };
}

/**
 * Store the results after a delivery attempt. A result a 4473 took is done; one whose response
 * could not be filled in stays held, like one that was not delivered at all.
 */
async function afterDelivery(results: HeldResult[], result: HeldResult, d: Delivery): Promise<void> {
  if (d.state !== "sent" || !d.taken) return saveResults(results);
  await saveResults(results.filter((r) => r !== result));
}

/** The sender, if it is a tab showing a 4473 Edit page. */
function formTab(sender: Sender): { id: number; url: string } | null {
  const tab = sender.tab;
  return tab?.id !== undefined && isFormUrl(tab.url) ? { id: tab.id, url: tab.url || "" } : null;
}

/**
 * A 4473 page loaded: give it what is waiting for it. That is the Q27.a/b of a check still in
 * progress for this 4473, and any held result that is this form's or has no known form (the
 * page itself decides whether one of those is its own).
 */
async function onFormReady(msg: FormReadyMsg, sender: Sender): Promise<Reply> {
  const tab = formTab(sender);
  if (!tab || !FASTBOUND_EDIT.test(msg.formUrl || "") || !tab.url.startsWith(msg.formUrl)) return NOT_ALLOWED;
  const here = msg.formUrl.toLowerCase();

  const jobs = await loadJobs();
  const job = jobs.find((j) => j.formUrl.toLowerCase() === here);
  if (job) {
    job.sourceTabId = tab.id;
    await writeJobValues(job, tab.id);
    await saveJobs(jobs);
  }

  const results = await loadResults();
  if (!results.length) return { ok: true };
  let left = results;
  for (const result of results) {
    if (result.formUrl && result.formUrl.toLowerCase() !== here) continue;
    // This page loading anew took its own question away. Another 4473 still asking about the
    // result keeps it: the same question is not put in two places.
    if (result.askingTabId === tab.id) delete result.askingTabId;
    else if (await stillAsking(result)) continue;
    else delete result.askingTabId;
    const d = await deliver(result, tab.id);
    if (d.state === "sent" && d.taken) left = left.filter((r) => r !== result);
  }
  await saveResults(left);
  return { ok: true };
}

/** The user answered a 4473's question about a held result (is it this form's, and where it goes). */
async function onResultSettled(msg: ResultSettledMsg, sender: Sender): Promise<Reply> {
  const tab = formTab(sender);
  if (!tab) return NOT_ALLOWED;
  const results = await loadResults();
  const result = results.find((r) => r.id === msg.resultId && r.askingTabId === tab.id);
  if (!result) return { ok: true };
  delete result.askingTabId;
  if (msg.accepted !== true) {
    await saveResults(results); // turned down here: it stays held
    return { ok: true };
  }
  await saveResults(results.filter((r) => r !== result));
  return { ok: true };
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
    case Msg.TEST_START:
      return startTestJob(msg, sender);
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
    case Msg.NICS_STATUS_ROW:
      return onStatusRow(msg, sender);
    case Msg.FORM_READY:
      return onFormReady(msg, sender);
    case Msg.RESULT_SETTLED:
      return onResultSettled(msg, sender);
    case Msg.RESULT_CLEAR:
      return discardResult(msg, sender);
    case Msg.RESULT_OPEN:
      return openResultForm(msg, sender);
    case Msg.TAB_FOCUS:
      return focusFormTab(msg, sender);
    default:
      return undefined;
  }
}

const HANDLED = new Set<string>([
  Msg.JOB_START,
  Msg.TEST_START,
  Msg.JOB_LIST,
  Msg.JOB_CLEAR,
  Msg.JOB_CLAIM,
  Msg.JOB_ACTIVE,
  Msg.NICS_RESULT,
  Msg.NICS_PROGRESS,
  Msg.NICS_STATUS_ROW,
  Msg.FORM_READY,
  Msg.RESULT_SETTLED,
  Msg.RESULT_CLEAR,
  Msg.RESULT_OPEN,
  Msg.TAB_FOCUS,
]);

/**
 * Everything that reads or changes the jobs or held results runs one at a time, in arrival order. Handlers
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
    // NICS tab closed: its job waits again. (A closed 4473 tab changes nothing: the 4473 is
    // found or reopened when there is a result to write.)
    let changed = false;
    for (const job of jobs) {
      if (job.nicsTabId === tabId || job.openedTabId === tabId) {
        if (job.nicsTabId === tabId) job.nicsTabId = null;
        if (job.openedTabId === tabId) job.openedTabId = null;
        changed = true;
      }
    }
    if (changed) await saveJobs(jobs);
  }).catch((err: unknown) => XRT.warn("Tab cleanup failed:", errorText(err)));
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== TTL_ALARM) return;
  // Loading drops what has expired; saving sets the alarm for the next one.
  serialized(async () => saveJobs(await loadJobs())).catch((err: unknown) => XRT.warn("Expiry failed:", errorText(err)));
});
