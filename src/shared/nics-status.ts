/**
 * NICS result status → 4473 Q27 write-back decision. Pure functions (unit-tested).
 *
 * Rules (docs/design.md, "Write-back timing"):
 *   New                      → wait (user hasn't retrieved a status yet)
 *   Researching / Submitted to State → write Q27.a + Q27.b, keep watching
 *   Proceed / Denied / Canceled / Delayed → write Q27.a + b (if needed) + Q27.c, finish
 *   Open                     → ignore (only on the separate Check NTN Status page)
 *   Expired / unknown        → warn, no write
 */
import { Q27cResponse } from "./xrt.ts";

export type Decision =
  | { action: "wait" }
  | { action: "writeAB" }
  | { action: "ignore" }
  | { action: "warn" }
  /** `response` is the 4473 Q27.c radio value. */
  | { action: "final"; response: string };

const FINAL: Record<string, string> = {
  proceed: Q27cResponse.PROCEED,
  delayed: Q27cResponse.DELAYED,
  denied: Q27cResponse.DENIED,
  canceled: Q27cResponse.CANCELLED,
  cancelled: Q27cResponse.CANCELLED,
};
const PENDING_WRITE_AB = new Set(["researching", "submittedtostate"]);
const WAIT = new Set(["new", ""]);
const IGNORE = new Set(["open"]);

/** "Submitted to State" / "ntn-status-submittedtostate" → "submittedtostate" */
export function normalize(raw: unknown): string {
  return String(raw || "").toLowerCase().replace(/^ntn-status-/, "").replace(/[^a-z]/g, "");
}

/** @param rawStatus status text or class suffix from the NICS result page */
export function decide(rawStatus: unknown): Decision {
  const s = normalize(rawStatus);
  if (WAIT.has(s)) return { action: "wait" };
  if (PENDING_WRITE_AB.has(s)) return { action: "writeAB" };
  if (Object.hasOwn(FINAL, s)) return { action: "final", response: FINAL[s]! };
  if (IGNORE.has(s)) return { action: "ignore" };
  return { action: "warn" }; // expired or anything unrecognized
}

/** Soft NTN check: typically 9 alphanumeric characters. Never blocks. */
export function ntnLooksValid(ntn: unknown): boolean {
  return /^[A-Z0-9]{9}$/i.test(String(ntn || "").trim());
}
