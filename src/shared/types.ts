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

/**
 * A background check. The service worker keeps the active ones (one per 4473) in
 * chrome.storage.session.
 */
export interface Job {
  id: string;
  createdAt: number;
  /** Restarts when the search is submitted. */
  expiresAt: number;
  /**
   * The tab showing the 4473 (the one the check came from, or wherever the 4473 was last
   * found or reopened for the write-back), and the 4473's form URL (origin + path).
   */
  sourceTabId: number;
  formUrl: string;
  /** A tab the extension opened to bring a closed 4473 back; not opened twice. */
  reopenedTabId?: number;
  /** Q27.a: the date the first result was written back (kept, so later writes repeat it). */
  date?: string;
  buyer: BuyerRecord;
  warnings: Warning[];
  /** The tab "NICS Web" opened for this check: it takes this job without asking. */
  openedTabId: number | null;
  /**
   * The NICS tab working on this job ("bound"). Set when autofill starts there; cleared if
   * that tab closes or leaves NICS, which frees an unsubmitted job for another tab.
   */
  nicsTabId: number | null;
  /** The search reached the NICS result page. */
  submitted: boolean;
  written: Written;
  ntn: string | null;
  status?: string;
  progress?: Progress;
}

/** The job as the NICS tab working on it sees it. */
export interface NicsJobView {
  id: string;
  buyer: BuyerRecord;
  warnings: Warning[];
  /** This buyer's search already reached the result page. */
  submitted: boolean;
}

/** A job a NICS tab may pick when several are waiting: the buyer's name only. */
export interface JobChoice {
  id: string;
  name: string;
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

/**
 * What the 4473 did with one Q27 field. "pending": it held another value; the user is
 * choosing. "kept": the user already chose to keep their value over this one.
 */
export type Q27Outcome = "written" | "unchanged" | "pending" | "kept" | "missing";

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
  /** Replace this 4473's check that is in progress (the user confirmed). */
  restart?: boolean;
}
/** Popup → SW. */
export interface JobListMsg {
  type: "xrt/job/list";
}
/** Popup → SW. */
export interface JobClearMsg {
  type: "xrt/job/clear";
  jobId: string;
}
/** NICS tab → SW: the job for this tab (see `claimJob` in the service worker). */
export interface JobClaimMsg {
  type: "xrt/job/claim";
  /** The page showing: a step key, or "result". */
  step: string;
  /** The user's pick, when several jobs were waiting. */
  jobId?: string;
}
/** NICS tab → SW: is this still my job? */
export interface JobActiveMsg {
  type: "xrt/job/active";
  jobId: string;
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
/** NICS tab → SW: bring the 4473 tab a result was written to into view. */
export interface TabFocusMsg {
  type: "xrt/tab/focus";
  tabId: number;
}

export type Message =
  | JobStartMsg
  | JobListMsg
  | JobClearMsg
  | JobClaimMsg
  | JobActiveMsg
  | NicsProgressMsg
  | NicsResultMsg
  | Q27WriteMsg
  | TabFocusMsg;

/** Every reply is one of these: failure carries a user-facing reason. */
export interface Failure {
  ok: false;
  error: string;
  /** The sender's job is gone, replaced or with another tab; it should drop its copy. */
  stale?: boolean;
  /**
   * Why a job could not be started. "in-progress": this 4473 has a check that isn't submitted
   * yet (ask the user, then send `restart`). "submitted": it has one that is. "limit": too many
   * active checks. "wrong-form": (from a 4473 tab) this tab shows a different 4473.
   */
  code?: "in-progress" | "submitted" | "limit" | "wrong-form";
}
export type Reply<T extends object = object> = ({ ok: true } & T) | Failure;

export type JobStartReply = Reply<{ jobId: string }>;
export type JobListReply = Reply<{ jobs: PopupJobView[] }>;
/** `choices`: several jobs are waiting and the user has to pick one (then `job` is null). */
export type JobClaimReply = Reply<{ job: NicsJobView | null; choices?: JobChoice[] }>;
export type NicsResultReply = Reply<{
  decision: string;
  wrote: boolean;
  done?: boolean;
  results?: Q27Results;
  /** The 4473 tab that was written to, and whether it had to be reopened first. */
  formTabId?: number;
  reopened?: boolean;
}>;
export type Q27WriteReply = Reply<{ results: Q27Results }>;
