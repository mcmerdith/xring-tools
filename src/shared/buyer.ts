/**
 * Buyer record: turns FastBound's NICS payload + values scraped from the 4473 page into a
 * normalized record. NICS fill logic works from this record, never from FastBound's selectors.
 *
 * Pure functions only (no DOM, no chrome.*), so they can be unit-tested in Node.
 */
import { FastBound } from "./xrt.ts";
import type { BuyerRecord, Dob, MiddleName, Mnu, Residence, Warning } from "./types.ts";

export type { BuyerRecord };

/** FastBound's payload is untrusted input: any property may be missing or the wrong type. */
export interface FastBoundPayload {
  type?: unknown;
  version?: unknown;
  pages?: unknown;
}
interface FastBoundField {
  /** A CSS selector, e.g. "input[name$='LAST_NAME']". */
  id?: unknown;
  value?: unknown;
  checked?: unknown;
  childFields?: unknown;
}

// ---------------------------------------------------------------------------
// Small value helpers
// ---------------------------------------------------------------------------

/** Trimmed string, or "" for null/undefined. Numbers are stringified (weight comes as 228). */
function str(v: unknown): string {
  if (v === null || v === undefined) return "";
  return String(v).trim();
}

/**
 * NICS miscellaneous numbers (ARN and every ID type) may not contain special characters.
 * Uppercase and keep only A-Z / 0-9.
 * @returns {{value: string, changed: boolean}}
 */
export function sanitizeMnu(raw: unknown): { value: string; changed: boolean } {
  const original = str(raw);
  const value = original.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return { value, changed: value !== original.toUpperCase() };
}

/**
 * Infer the NICS MNU type for an alien/admission number from its format (after sanitizing).
 * - 11 alphanumeric characters → "I9" (I-94 admission number)
 * - optional "A" + 7–9 digits  → "AR" (A-number / USCIS#; the "A" is kept)
 * @returns {"I9"|"AR"|null} null when the format is not recognized.
 */
export function classifyArn(sanitized: string): "I9" | "AR" | null {
  if (/^[A-Z0-9]{11}$/.test(sanitized)) return "I9";
  if (/^A?\d{7,9}$/.test(sanitized)) return "AR";
  return null;
}

/**
 * Interpret the middle name according to 4473 rules: exactly one of
 * a full middle name, an initial + "IO", or "NMN".
 * @param {string} raw    middle name text (FastBound sends "NMN" for no middle name)
 * @param {boolean} ioFlag FastBound's IO checkbox value
 * @returns {{mode: "full"|"io"|"nmn"|"missing", value: string}}
 */
export function parseMiddleName(raw: unknown, ioFlag: boolean): MiddleName {
  const rawText = str(raw).replace(/\s+/g, " ");
  const text = rawText.replace(/["“”]/g, "").trim();
  if (/^NMN$/i.test(text)) return { mode: "nmn", value: "NMN" };

  // Initial + IO marker: `E "IO"`, `E"IO"`, `E. IO`. A bare `EIO` is NOT treated as IO
  // (could be a real name), unless FastBound's IO flag says so.
  const ioMarked = /^([A-Za-z])\.?\s*(?:["“”]IO["“”]|\sIO)$/i.exec(rawText);
  if (ioMarked) return { mode: "io", value: ioMarked[1].toUpperCase() };
  if (ioFlag && /^[A-Za-z]\.?$/.test(text)) {
    return { mode: "io", value: text[0].toUpperCase() };
  }
  if (ioFlag && text) {
    // IO flagged but more than one letter given; NICS only takes the initial.
    return { mode: "io", value: text[0].toUpperCase() };
  }
  if (!text) return { mode: "missing", value: "" };
  return { mode: "full", value: text };
}

/**
 * Parse FastBound's DOB "yyyymmdd".
 * @returns {{year:number, month:number, day:number}|null}
 */
export function parseDob(raw: unknown): Dob | null {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(str(raw));
  if (!m) return null;
  const year = +m[1], month = +m[2], day = +m[3];
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return null;
  }
  return { year, month, day };
}

/** NICS DatePicker format: M/d/yyyy (no zero padding). */
export function formatDobForNics(dob: Dob | null): string {
  return dob ? `${dob.month}/${dob.day}/${dob.year}` : "";
}

/** 4473 Q27.a format: MM/DD/YYYY. */
export function formatDate4473(date: Date): string {
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${mm}/${dd}/${date.getFullYear()}`;
}

// ---------------------------------------------------------------------------
// Payload field extraction
// ---------------------------------------------------------------------------

/**
 * FastBound field selectors look like:
 *   input[name$='LAST_NAME']
 *   input[name$='Race$l2$pisChecked'][type='checkbox']
 *   input[name$='isHispanicOrLatino'][value='false']
 * Extract the name suffix and an optional [value='…'] qualifier.
 */
function parseSelector(selector: unknown): { suffix: string | null; valueAttr: string | null } {
  const s = str(selector);
  const name = /\[name\$='([^']+)'\]/.exec(s);
  const value = /\[value='([^']*)'\]/.exec(s);
  return { suffix: name ? name[1] : null, valueAttr: value ? value[1] : null };
}

/** Flatten pages → fields (including childFields), in payload order. */
function allFields(payload: FastBoundPayload): FastBoundField[] {
  const out: FastBoundField[] = [];
  const walk = (fields: unknown[]): void => {
    for (const item of fields) {
      if (!item || typeof item !== "object") continue;
      const f = item as FastBoundField;
      out.push(f);
      if (Array.isArray(f.childFields) && f.childFields.length) walk(f.childFields);
    }
  };
  for (const page of Array.isArray(payload.pages) ? payload.pages : []) {
    if (page && typeof page === "object" && Array.isArray(page.fields)) walk(page.fields);
  }
  return out;
}

/**
 * Validate the decoded FastBound payload shape.
 * @returns error message, or null if acceptable
 */
export function validatePayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return "Payload is not an object.";
  const p = payload as FastBoundPayload;
  if (p.type !== FastBound.PAYLOAD_TYPE) return "Unexpected payload type.";
  if (p.version !== FastBound.PAYLOAD_VERSION) return "Unsupported payload version.";
  if (!Array.isArray(p.pages) || p.pages.length === 0) return "Payload has no pages.";
  return null;
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

/**
 * Build the normalized buyer record.
 *
 * @param payload  decoded FastBound dataJson (already through validatePayload)
 * @param scraped  values read from the 4473 DOM (Q20 and Q10 are not in the payload)
 * @returns warnings are user-facing and must not contain PII (field names only)
 */
export function normalize(
  payload: FastBoundPayload,
  scraped?: { arn?: string; residence?: Partial<Residence> }
): { buyer: BuyerRecord; warnings: Warning[] } {
  const warnings: Warning[] = [];
  const manual = (text: string): void => void warnings.push({ level: "manual", text });
  const info = (text: string): void => void warnings.push({ level: "info", text });
  const first = new Map<string, FastBoundField>(); // suffix → first field with that suffix
  const races = new Set<number>();
  const purposes = new Set<number>();
  let hispanic: boolean | null = null;

  for (const f of allFields(payload)) {
    const { suffix, valueAttr } = parseSelector(f.id);
    if (!suffix) continue;

    let m;
    if ((m = /Race\$l(\d+)\$pisChecked$/.exec(suffix))) {
      if (f.checked === true) races.add(+m[1]);
      continue;
    }
    if ((m = /pTransPurpose\$l(\d+)\$pisChecked$/.exec(suffix))) {
      if (f.checked === true) purposes.add(+m[1]);
      continue;
    }
    if (suffix === "isHispanicOrLatino") {
      if (f.checked === true && (valueAttr === "true" || valueAttr === "false")) {
        hispanic = valueAttr === "true";
      }
      continue;
    }
    if (!first.has(suffix)) first.set(suffix, f);
  }

  const val = (suffix: string): string => str(first.get(suffix)?.value);
  const checked = (suffix: string): boolean => first.get(suffix)?.checked === true;

  // --- Name -----------------------------------------------------------------
  const middle = parseMiddleName(val("MIDDLE_NAME"), checked("$pIOChecked"));
  if (checked("$pNMNChecked")) {
    middle.mode = "nmn";
    middle.value = "NMN";
  }
  if (middle.mode === "missing") {
    manual("Middle name is blank on the 4473 (must be a name, initial \"IO\", or \"NMN\"). Enter it manually.");
  }

  // --- DOB ------------------------------------------------------------------
  const dob = parseDob(val("DOB"));
  if (!dob) manual("Date of birth missing or unreadable. Enter it manually.");

  // --- Citizenship / ARN ----------------------------------------------------
  const citizenship = val("CITIZEN_STATUS_CODE"); // "C" | "F" | ""
  let arn: Mnu | null = null;
  const arnRaw = str(scraped && scraped.arn);
  if (citizenship === "F") {
    if (!arnRaw) {
      manual("Non-U.S. citizen but Q20 (alien/admission number) is blank. Enter it manually.");
    } else {
      const s = sanitizeMnu(arnRaw);
      const type = classifyArn(s.value);
      arn = { type, number: s.value, sanitized: s.changed };
      if (s.changed) info("Q20 alien/admission number had special characters removed.");
      if (!type) {
        manual("Q20 alien/admission number format not recognized (AR# vs I-94). Select the type and enter it manually.");
      }
    }
  }

  // --- Q26.a identification (FastBound's MNU fields) ------------------------
  let id: Mnu | null = null;
  if (val("MNU_TYPE_CODE") || val("MNU")) {
    const s = sanitizeMnu(val("MNU"));
    id = { type: val("MNU_TYPE_CODE"), number: s.value, sanitized: s.changed };
    if (s.changed) info("ID number had special characters removed.");
    if (!id.type || !id.number) manual("ID type or number missing. Enter it manually.");
  } else {
    manual("No identification (Q26.a) in FastBound data. Enter it manually.");
  }

  // --- SSN (optional) -------------------------------------------------------
  let ssn = val("SSN").replace(/\D/g, "");
  if (ssn && ssn.length !== 9) {
    ssn = ""; // never send NICS a partial number
    manual("SSN on the 4473 is not 9 digits, so it was not filled. Enter it manually if the buyer gave one.");
  }

  const buyer = {
    lastName: val("LAST_NAME"),
    firstName: val("FIRST_NAME"),
    middle, // {mode, value}
    suffix: val("pCADENCE_CODE"),
    stateOfResidence: val("STATE_CODE"),
    placeOfBirth: val("POB_CODE"), // country name or state; resolved to a NICS code at fill time
    height: val("pHeightString"),
    weight: val("pWeightString"),
    sex: val("GENDER_CODE"),
    dob,
    ssn,
    upin: val("UPIN"),
    hispanic, // true | false | null
    races: [...races].sort((a, b) => a - b), // NICS Race list indexes
    citizenship, // "C" | "F" | ""
    citizenshipCountry: val("CITIZEN_COUNTRY_CODE"), // name; resolved at fill time
    visaException: val("EXC_CODE"), // "Y" | "N" | "X" | ""
    arn, // {type, number, sanitized} | null
    id, // {type, number, sanitized} | null
    purposes: [...purposes].sort((a, b) => a - b), // NICS TransPurpose indexes
    residence: normalizeResidence(scraped && scraped.residence, val("STATE_CODE")),
  };

  if (!buyer.lastName || !buyer.firstName) manual("First or last name missing.");
  if (buyer.height && !/^\d{3}$/.test(buyer.height)) manual("Height is not in NICS format (e.g. 604).");

  return { buyer, warnings };
}

function normalizeResidence(r: Partial<Residence> = {}, payloadState: string): Residence {
  return {
    street: str(r.street),
    city: str(r.city),
    cityLimits: str(r.cityLimits), // "Yes" | "No" | "Unknown" | ""
    state: str(r.state) || payloadState || "",
    zip: str(r.zip),
    county: str(r.county),
  };
}

/**
 * The whole record as "Label: value" lines, for showing on the 4473 page it was read from
 * (Dev Mode). This is buyer data: show it, never log or store it.
 */
export function describe(buyer: BuyerRecord): string[] {
  const text = (v: string | null | undefined): string => v || "(blank)";
  const list = (v: number[]): string => (v.length ? v.join(", ") : "(none)");
  const mnu = (m: BuyerRecord["arn"]): string =>
    m ? `${text(m.number)}, NICS type ${text(m.type)}${m.sanitized ? ", special characters removed" : ""}` : "(none)";
  const middle: Record<MiddleName["mode"], string> = {
    full: buyer.middle.value,
    io: `${buyer.middle.value} (initial only)`,
    nmn: "NMN (no middle name)",
    missing: "(blank)",
  };
  const yesNo = buyer.hispanic === null ? "(not answered)" : buyer.hispanic ? "Yes" : "No";
  const r = buyer.residence;
  return [
    `Last name: ${text(buyer.lastName)}`,
    `First name: ${text(buyer.firstName)}`,
    `Middle name: ${middle[buyer.middle.mode]}`,
    `Suffix: ${text(buyer.suffix)}`,
    `Date of birth: ${text(formatDobForNics(buyer.dob))}`,
    `Place of birth: ${text(buyer.placeOfBirth)}`,
    `State of residence: ${text(buyer.stateOfResidence)}`,
    `Height: ${text(buyer.height)}`,
    `Weight: ${text(buyer.weight)}`,
    `Sex: ${text(buyer.sex)}`,
    `SSN: ${text(buyer.ssn)}`,
    `UPIN: ${text(buyer.upin)}`,
    `Hispanic or Latino: ${yesNo}`,
    `Race (positions in the NICS list): ${list(buyer.races)}`,
    `Citizenship: ${text(buyer.citizenship)}`,
    `Country of citizenship: ${text(buyer.citizenshipCountry)}`,
    `Visa exception: ${text(buyer.visaException)}`,
    `Alien or admission number: ${mnu(buyer.arn)}`,
    `ID: ${mnu(buyer.id)}`,
    `Purpose (positions in the NICS list): ${list(buyer.purposes)}`,
    `Residence street: ${text(r.street)}`,
    `Residence city: ${text(r.city)}`,
    `Within city limits: ${text(r.cityLimits)}`,
    `Residence state: ${text(r.state)}`,
    `Residence ZIP: ${text(r.zip)}`,
    `Residence county: ${text(r.county)}`,
  ];
}

/** Display name for UI and sanity checks, e.g. "Test E Tester IV". */
export function displayName(buyer: Pick<BuyerRecord, "firstName" | "lastName" | "middle" | "suffix">): string {
  const parts = [buyer.firstName];
  if (buyer.middle && (buyer.middle.mode === "full" || buyer.middle.mode === "io")) {
    parts.push(buyer.middle.value);
  }
  parts.push(buyer.lastName);
  if (buyer.suffix) parts.push(buyer.suffix);
  return parts.filter(Boolean).join(" ");
}

