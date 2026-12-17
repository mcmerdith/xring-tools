/**
 * Shared data shapes: the buyer record, the job the service worker keeps, and the messages
 * exchanged between extension contexts.
 */

/** A note from reading the 4473. Never contains buyer values (field names only). */
export interface Warning {
  /** "manual": the user must enter or check something. "info": already corrected for them. */
  level: "manual" | "info";
  text: string;
}

/** Middle name per 4473 rules: a full name, an initial ("IO"), "NMN", or missing (invalid). */
export interface MiddleName {
  mode: "full" | "io" | "nmn" | "missing";
  value: string;
}

export interface Dob {
  year: number;
  month: number;
  day: number;
}

/** A NICS miscellaneous number: the alien/admission number (Q20) or an ID (Q26.a). */
export interface Mnu {
  /** NICS MNU type code (e.g. "DL", "AR", "I9"), or null/"" when it could not be determined. */
  type: string | null;
  number: string;
  /** Special characters were stripped from what the 4473 had. */
  sanitized: boolean;
}

/** 4473 Q10. */
export interface Residence {
  street: string;
  city: string;
  /** "Yes" | "No" | "Unknown" | "" */
  cityLimits: string;
  state: string;
  zip: string;
  county: string;
}

/** Normalized buyer record: what the NICS fill logic works from. */
export interface BuyerRecord {
  lastName: string;
  firstName: string;
  middle: MiddleName;
  suffix: string;
  /** 2-letter state code. */
  stateOfResidence: string;
  /** 2-letter state code, or a country name (resolved to a NICS code at fill time). */
  placeOfBirth: string;
  height: string;
  weight: string;
  sex: string;
  dob: Dob | null;
  ssn: string;
  upin: string;
  hispanic: boolean | null;
  /** NICS Race list indexes. */
  races: number[];
  /** "C" | "F" | "" */
  citizenship: string;
  /** Country name (resolved to a NICS code at fill time). */
  citizenshipCountry: string;
  /** "Y" | "N" | "X" | "" */
  visaException: string;
  arn: Mnu | null;
  id: Mnu | null;
  /** NICS TransPurpose list indexes. */
  purposes: number[];
  residence: Residence;
}

/** Which NICS page a tab is on and how its fill went. No buyer data. */
export interface Progress {
  /** A step key from STEP_TITLE, or "result". */
  step: string;
  state: string;
  problems: number;
  at: number;
}

/** Which Q27 fields have been dealt with on the 4473. */
export interface Written {
  a: boolean;
  b: boolean;
  c: boolean;
}

/** The background check the service worker keeps in chrome.storage.session. */
export interface Job {
  id: string;
  createdAt: number;
  /** The 4473 tab the check came from, and its form URL (origin + path). */
  sourceTabId: number;
  formUrl: string;
  buyer: BuyerRecord;
  warnings: Warning[];
  nicsTabId: number | null;
  written: Written;
  ntn: string | null;
  status?: string;
  progress?: Progress;
}

/** The job as a NICS tab sees it. */
export interface NicsJobView {
  id: string;
  buyer: BuyerRecord;
  warnings: Warning[];
  written: Written;
  ntn: string | null;
  /** This buyer's search already reached the result page. */
  submitted: boolean;
}

/** The job as the popup sees it: the buyer's name, never the record. */
export interface PopupJobView {
  id: string;
  buyerName: string;
  warnings: Warning[];
  written: Written;
  ntn: string | null;
  submitted: boolean;
  createdAt: number;
  expiresAt: number;
  sourceTabId: number;
  nicsTabId: number | null;
  progress: Progress | null;
  status: string;
}

/** What the 4473 did with one Q27 field. "pending": it held another value; the user is choosing. */
export type Q27Outcome = "written" | "unchanged" | "pending" | "missing";

export interface Q27Results {
  q27a?: Q27Outcome;
  q27b?: Q27Outcome;
  q27c?: Q27Outcome;
}

// --- Messages -------------------------------------------------------------------------------

export interface JobStartMsg {
  type: "xrt/job/start";
  buyer: BuyerRecord;
  warnings: Warning[];
  formUrl: string;
}
export interface JobGetMsg {
  type: "xrt/job/get";
}
export interface JobClearMsg {
  type: "xrt/job/clear";
}
export interface NicsProgressMsg {
  type: "xrt/nics/progress";
  jobId: string;
  step: string;
  state: string;
  problems?: number;
}
export interface NicsResultMsg {
  type: "xrt/nics/result";
  jobId: string;
  ntn?: string;
  status?: string;
  lastName?: string;
  firstName?: string;
}
/** Service worker → 4473 tab. */
export interface Q27WriteMsg {
  type: "xrt/q27/write";
  formUrl: string;
  date?: string;
  ntn?: string;
  response?: string;
}

export type Message = JobStartMsg | JobGetMsg | JobClearMsg | NicsProgressMsg | NicsResultMsg | Q27WriteMsg;

/** Every reply is one of these: failure carries a user-facing reason. */
export interface Failure {
  ok: false;
  error: string;
  /** The sender's job is gone or replaced; it should drop its copy. */
  stale?: boolean;
}
export type Reply<T extends object = object> = ({ ok: true } & T) | Failure;

export type JobStartReply = Reply<{ jobId: string }>;
export type JobGetReply<View> = Reply<{ job: View | null }>;
export type NicsResultReply = Reply<{ decision: string; wrote: boolean; done?: boolean; results?: Q27Results }>;
export type Q27WriteReply = Reply<{ results: Q27Results }>;
