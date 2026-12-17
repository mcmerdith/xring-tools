/**
 * X-Ring Tools shared namespace and constants.
 *
 * Loaded as a classic script everywhere: content scripts (manifest), the service worker
 * (importScripts) and Node tests (require). Everything hangs off globalThis.XRT.
 */
(function (root) {
  "use strict";

  const XRT = (root.XRT = root.XRT || {});

  /** Messages exchanged between extension contexts (chrome.runtime / chrome.tabs). */
  XRT.Msg = Object.freeze({
    /** fastbound.js → SW: buyer data captured, start a job and open NICS. */
    JOB_START: "xrt/job/start",
    /** nics.js / popup → SW: get the active job (or null). */
    JOB_GET: "xrt/job/get",
    /** popup → SW: discard the active job. */
    JOB_CLEAR: "xrt/job/clear",
    /** nics.js → SW: which step is showing and how the fill went (no buyer data). */
    NICS_PROGRESS: "xrt/nics/progress",
    /** nics.js → SW: NTN and/or status observed on the NICS result page. */
    NICS_RESULT: "xrt/nics/result",
    /** SW → fastbound.js: write Q27 values into the 4473. */
    Q27_WRITE: "xrt/q27/write",
  });

  /** Contract with the FastBound 4473 page (see docs/fastbound-handshake.md). */
  XRT.FastBound = Object.freeze({
    EXTENSION_TYPE: "FastBound.Autofill",
    EXTENSION_VERSION: 2,
    MSG_SEND_BUYER_DATA: "SendBuyerDataToExtension",
    PAYLOAD_TYPE: "FastBound",
    PAYLOAD_VERSION: 2,
  });

  /**
   * Fixed destination. Never open a URL supplied by a page (FastBound's payload says
   * "https://www.cjis.gov/", which often fails to load; the PRServletSSO entry point is reliable).
   */
  XRT.NICS_START_URL = "https://www.cjis.gov/nics/PRServletSSO";

  /** chrome.storage.session keys. Session storage is RAM only; never use local/sync. */
  XRT.StorageKey = Object.freeze({
    JOB: "job",
  });

  // Feature flags (auto-continue, UPIN, ...) live in shared/settings.js and the popup.

  /**
   * Jobs expire after this long even if never completed. NICS can take a full 30 minutes to
   * return a status, so this has to be comfortably longer than that.
   */
  XRT.JOB_TTL_MINUTES = 60;

  /** NICS E-Check steps, in order, with the titles shown to the user. */
  XRT.STEP_TITLE = Object.freeze({
    subject: "Subject Data",
    race: "Race and Ethnicity",
    addinfo: "Additional Info",
    verify: "Verify",
  });

  /**
   * False once the extension has been updated or reloaded under an open page: the old content
   * script keeps running but can no longer reach the extension until the page is reloaded.
   */
  XRT.extensionAlive = function () {
    try {
      return !!(root.chrome && root.chrome.runtime && root.chrome.runtime.id);
    } catch {
      return false;
    }
  };

  /** 4473 Q27.c radio values. */
  XRT.Q27cResponse = Object.freeze({
    PROCEED: "Proceed",
    DELAYED: "Delayed",
    DENIED: "Denied",
    CANCELLED: "Cancelled",
  });

  /**
   * Minimal logger. Never pass buyer data to it. Log events and field *names* only.
   */
  XRT.log = function (...args) {
    console.log("[X-Ring Tools]", ...args);
  };
  XRT.warn = function (...args) {
    console.warn("[X-Ring Tools]", ...args);
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = XRT;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
