/**
 * X-Ring Tools shared constants and small helpers. Imported as `XRT` by convention.
 */

/** Messages exchanged between extension contexts (chrome.runtime / chrome.tabs). */
export const Msg = {
  /** fastbound.ts → SW: buyer data captured, start a job and open NICS. */
  JOB_START: "xrt/job/start",
  /** nics.ts / popup → SW: get the active job (or null). */
  JOB_GET: "xrt/job/get",
  /** popup → SW: discard the active job. */
  JOB_CLEAR: "xrt/job/clear",
  /** nics.ts → SW: which step is showing and how the fill went (no buyer data). */
  NICS_PROGRESS: "xrt/nics/progress",
  /** nics.ts → SW: NTN and/or status observed on the NICS result page. */
  NICS_RESULT: "xrt/nics/result",
  /** SW → fastbound.ts: write Q27 values into the 4473. */
  Q27_WRITE: "xrt/q27/write",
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
  JOB: "job",
} as const;

/**
 * Jobs expire after this long even if never completed. NICS can take a full 30 minutes to
 * return a status, so this has to be comfortably longer than that.
 */
export const JOB_TTL_MINUTES = 60;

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
