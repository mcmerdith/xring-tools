/**
 * X-Ring Tools shared constants and small helpers. Imported as `XRT` by convention.
 */

/** Messages exchanged between extension contexts (chrome.runtime / chrome.tabs). */
export const Msg = {
  /** fastbound.ts → SW: buyer data captured, start a job and open NICS. */
  TEST_START: "xrt/test/start",
  JOB_START: "xrt/job/start",
  /** popup → SW: the active jobs (names and progress, no buyer records). */
  JOB_LIST: "xrt/job/list",
  /** popup → SW: cancel one job. */
  JOB_CLEAR: "xrt/job/clear",
  /** nics.ts → SW: the job for this tab; binds a waiting job to it when a new search starts. */
  JOB_CLAIM: "xrt/job/claim",
  /** nics.ts → SW: is this tab's job still its job? */
  JOB_ACTIVE: "xrt/job/active",
  /** nics.ts → SW: which step is showing and how the fill went (no buyer data). */
  NICS_PROGRESS: "xrt/nics/progress",
  /** nics.ts → SW: NTN and/or status observed on the NICS result page. */
  NICS_RESULT: "xrt/nics/result",
  /** SW → fastbound.ts: write Q27 values into the 4473. */
  Q27_WRITE: "xrt/q27/write",
  /** fastbound.ts → SW: a 4473 loaded; send what is waiting for it. */
  FORM_READY: "xrt/form/ready",
  /** fastbound.ts → SW: the user answered the question about a held result. */
  RESULT_SETTLED: "xrt/result/settled",
  /** nics.ts → SW: a final status on the Check NTN Status page. */
  NICS_STATUS_ROW: "xrt/nics/status-row",
  /** popup → SW: drop a held result. */
  RESULT_CLEAR: "xrt/result/clear",
  /** popup → SW: show the 4473 a held result belongs to. */
  RESULT_OPEN: "xrt/result/open",
  /** nics.ts → SW: switch to the 4473 tab a result was written to. */
  TAB_FOCUS: "xrt/tab/focus",
} as const;

/** Contract with the FastBound 4473 page (see docs/fastbound-handshake.md). */
export const FastBound = {
  EXTENSION_TYPE: "FastBound.Autofill",
  EXTENSION_VERSION: 2,
  MSG_SEND_BUYER_DATA: "SendBuyerDataToExtension",
  PAYLOAD_TYPE: "FastBound",
  PAYLOAD_VERSION: 2,
} as const;

/**
 * Fixed destination. Never open a URL supplied by a page (FastBound's payload says
 * "https://www.cjis.gov/", which often fails to load; the PRServletSSO entry point is reliable).
 */
export const NICS_START_URL = "https://www.cjis.gov/nics/PRServletSSO";

/** chrome.storage.session keys. Session storage is RAM only; never use local/sync. */
export const StorageKey = {
  JOBS: "jobs",
  /** Final responses waiting for their 4473 (see `HeldResult`). */
  RESULTS: "results",
  /** "NTN|response" of results a 4473 has taken, so a re-read of the same row is not held again. */
} as const;

/**
 * Jobs expire after this long even if never completed; the clock restarts when the search is
 * submitted. NICS can take a full 30 minutes to return a status, so this has to be comfortably
 * longer than that.
 */
export const JOB_TTL_MINUTES = 60;

/** Most background checks that can be active at once. */
export const MAX_JOBS = 5;

/** Most results held for their 4473 at once; the oldest is dropped past this. */
export const MAX_RESULTS = 20;

/** NICS E-Check steps, in order, with the titles shown to the user. */
export const STEP_TITLE = {
  subject: "Subject Data",
  race: "Race and Ethnicity",
  addinfo: "Additional Info",
  verify: "Verify",
} as const;

/**
 * False once the extension has been updated or reloaded under an open page: the old content
 * script keeps running but can no longer reach the extension until the page is reloaded.
 */
export function extensionAlive(): boolean {
  try {
    return !!globalThis.chrome?.runtime?.id;
  } catch {
    return false;
  }
}

/** 4473 Q27.c radio values. */
export const Q27cResponse = {
  PROCEED: "Proceed",
  DELAYED: "Delayed",
  DENIED: "Denied",
  CANCELLED: "Cancelled",
} as const;

/**
 * Minimal logger. Never pass buyer data to it. Log events and field *names* only.
 */
export function log(...args: unknown[]): void {
  console.log("[X-Ring Tools]", ...args);
}
export function warn(...args: unknown[]): void {
  console.warn("[X-Ring Tools]", ...args);
}


/** A NICS E-Check step. */
export type Step = keyof typeof STEP_TITLE;
