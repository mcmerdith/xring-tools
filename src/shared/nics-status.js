/**
 * NICS result status → 4473 Q27 write-back decision. Pure function (unit-tested).
 *
 * Rules (docs/design.md, "Write-back timing"):
 *   New                      → wait (user hasn't retrieved a status yet)
 *   Researching / Submitted to State → write Q27.a + Q27.b, keep watching
 *   Proceed / Denied / Canceled      → write Q27.a + b (if needed) + Q27.c, finish
 *   Delayed                  → same as final (Delayed modal is handled on the NICS page)
 *   Open                     → ignore (only on the separate Check NTN Status page)
 *   Expired / unknown        → warn, no write
 */
(function (root) {
  "use strict";

  const XRT = (root.XRT = root.XRT || {});
  const NicsStatus = (XRT.NicsStatus = {});

  const FINAL = {
    proceed: "Proceed",
    delayed: "Delayed",
    denied: "Denied",
    canceled: "Cancelled",
    cancelled: "Cancelled",
  };
  const PENDING_WRITE_AB = new Set(["researching", "submittedtostate"]);
  const WAIT = new Set(["new", ""]);
  const IGNORE = new Set(["open"]);

  /** "Submitted to State" / "ntn-status-submittedtostate" → "submittedtostate" */
  NicsStatus.normalize = function (raw) {
    return String(raw || "").toLowerCase().replace(/^ntn-status-/, "").replace(/[^a-z]/g, "");
  };

  /**
   * @param {string} rawStatus status text or class suffix from the NICS result page
   * @returns {{action: "wait"|"writeAB"|"final"|"ignore"|"warn", response?: string}}
   */
  NicsStatus.decide = function (rawStatus) {
    const s = NicsStatus.normalize(rawStatus);
    if (WAIT.has(s)) return { action: "wait" };
    if (PENDING_WRITE_AB.has(s)) return { action: "writeAB" };
    if (FINAL[s]) return { action: "final", response: FINAL[s] };
    if (IGNORE.has(s)) return { action: "ignore" };
    return { action: "warn" }; // expired or anything unrecognized
  };

  /** Soft NTN check: typically 9 alphanumeric characters. Never blocks. */
  NicsStatus.ntnLooksValid = function (ntn) {
    return /^[A-Z0-9]{9}$/i.test(String(ntn || "").trim());
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = NicsStatus;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
