/**
 * NICS result status → 4473 Q27 write-back decision. Pure functions (unit-tested).
 *
 * Rules (docs/design.md, "Write-back timing"):
 *   (no status yet)          → wait
 *   New / Researching / Submitted to State → write Q27.a + Q27.b (once there is an NTN), keep watching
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
const PENDING_WRITE_AB = new Set(["new", "researching", "submittedtostate"]);
const WAIT = new Set([""]);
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

/**
 * Could these two spellings of a name be the same person? Only ever used to decide whether to
 * ask the user, never to write without asking.
 *
 * NICS lists a subject as "LAST, FIRST MIDDLE"; the 4473 shows "First M Last Suffix". With a
 * comma, the last name and the first name must both be in the other spelling (the middle name
 * may be an initial there, and a suffix may be missing here). Without one, the words of the
 * shorter spelling must all be in the longer. Initials never count.
 */
export function sameSubject(a: unknown, b: unknown): boolean {
  const words = (s: unknown): string[] =>
    String(s || "").toUpperCase().split(/[^A-Z]+/).filter((w) => w.length > 1);
  const listed = (s: unknown, other: unknown): boolean | null => {
    const text = String(s || "");
    const comma = text.indexOf(",");
    if (comma < 0) return null;
    const last = words(text.slice(0, comma));
    const first = words(text.slice(comma + 1))[0];
    const have = new Set(words(other));
    return last.length > 0 && !!first && [...last, first].every((w) => have.has(w));
  };
  const byComma = listed(a, b) ?? listed(b, a);
  if (byComma !== null) return byComma;
  const [small, large] = [new Set(words(a)), new Set(words(b))].sort((x, y) => x.size - y.size) as [Set<string>, Set<string>];
  return small.size >= 2 && [...small].every((w) => large.has(w));
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * The day in a date NICS shows ("Dec 17, 2026 6:46:44 PM", "12/17/2026 6:46 PM"), as the 4473
 * writes it (MM/DD/YYYY). Empty if it can't be read: never guess a date.
 */
export function nicsDate(raw: unknown): string {
  const s = String(raw || "").replace(/\s+/g, " ").trim();
  let month = 0;
  let day = 0;
  let year = 0;
  const named = /^([A-Za-z]{3})[a-z]*\.? (\d{1,2}), (\d{4})\b/.exec(s);
  const numeric = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\b/.exec(s);
  if (named) {
    month = MONTHS.indexOf(named[1]!.toLowerCase()) + 1;
    day = Number(named[2]);
    year = Number(named[3]);
  } else if (numeric) {
    month = Number(numeric[1]);
    day = Number(numeric[2]);
    year = Number(numeric[3]);
  }
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 2000) return "";
  return `${String(month).padStart(2, "0")}/${String(day).padStart(2, "0")}/${year}`;
}
