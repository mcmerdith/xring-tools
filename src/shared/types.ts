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
  /** "" (and `sourceTabId` -1) for a test buyer started from the options page: no 4473. */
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
  /** A made-up Dev Mode buyer (see shared/test-buyers.ts): never submitted, never written back. */
  test?: boolean;
  written: Written;
  ntn: string | null;
  status?: string;
  progress?: Progress;
}

/**
 * A final NICS response on its way to a 4473. Kept (in session storage) until the 4473 has
 * taken it: straight away if the form is open, otherwise when the right form is next opened.
 * Holds the name, NTN and response only, never the buyer's record.
 */
export interface HeldResult {
  id: string;
  createdAt: number;
  /** The buyer's name, as the 4473 or NICS gave it. */
  name: string;
  ntn: string;
  /** A Q27 response value: Proceed, Denied, Cancelled or Delayed. */
  response: string;
  /** Q27.a, MM/DD/YYYY, when known. */
  date?: string;
  /** The day the response was retrieved, YYYY-MM-DD (the Q27.d date). */
  received: string;
  /**
   * "check": seen on the check's own result page, so it is the initial response (Q27.c).
   * "status": seen on Check NTN Status, or on a result page with no job behind it; the 4473
   * decides between Q27.c and Q27.d.
   */
  source: "check" | "status";
  /** The 4473 it belongs to, when the check was started from one in this browser. */
  formUrl?: string;
  /** The tab that 4473 was last seen in. */
  formTabId?: number;
  /** A tab the extension opened to bring that 4473 back; not opened twice. */
  reopenedTabId?: number;
  /** A 4473 tab that is asking the user about this result right now. */
  askingTabId?: number;
}

/** A held result as the popup sees it. */
export interface PopupResultView {
  id: string;
  name: string;
  ntn: string;
  response: string;
  createdAt: number;
  /** Its 4473 is known and can be opened. */
  hasForm: boolean;
}

/** The job as the NICS tab working on it sees it. */
export interface NicsJobView {
  id: string;
  buyer: BuyerRecord;
  warnings: Warning[];
  /** This buyer's search already reached the result page. */
  submitted: boolean;
  /** A made-up Dev Mode buyer: the NICS tab blocks submitting it. */
  test?: boolean;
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
  /** A made-up Dev Mode buyer. */
  test: boolean;
  /** False for a test buyer started from the options page: there is no 4473. */
  hasForm: boolean;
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
  q27d?: Q27Outcome;
}

// --- Messages -------------------------------------------------------------------------------

export interface JobStartMsg {
  type: "xrt/job/start";
  buyer: BuyerRecord;
  warnings: Warning[];
  formUrl: string;
  /** Replace this 4473's check that is in progress (the user confirmed). */
  restart?: boolean;
  /** A made-up Dev Mode buyer: never to be submitted to NICS or written to the 4473. */
  test?: boolean;
}
/** Options page → SW (Dev Mode only): start a check with a made-up buyer and no 4473. */
export interface TestStartMsg {
  type: "xrt/test/start";
  /** A `TestBuyer.id` from shared/test-buyers.ts. */
  buyerId: string;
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
/**
 * Service worker → 4473 tab. With `formUrl`, only that 4473 takes it. Without, a 4473 takes
 * it if its Q27.b holds this NTN, or (after asking the user) if its buyer has this `name`.
 */
export interface Q27WriteMsg {
  type: "xrt/q27/write";
  formUrl?: string;
  name?: string;
  date?: string;
  ntn?: string;
  response?: string;
  /** The held result this is, if any: the 4473 reports back with it (see ResultSettledMsg). */
  resultId?: string;
  /**
   * Where `response` goes. "initial" (default): Q27.c. "ask": it came from Check NTN Status,
   * so the 4473 works out, or asks, whether it is the initial response or one after a delay.
   */
  place?: "initial" | "ask";
  /** Q27.d date (YYYY-MM-DD), for a response after a delay. */
  received?: string;
}
/** 4473 tab → SW: this 4473 just loaded; send whatever is waiting for it. */
export interface FormReadyMsg {
  type: "xrt/form/ready";
  formUrl: string;
}
/** 4473 tab → SW: the user answered the question about a held result. */
export interface ResultSettledMsg {
  type: "xrt/result/settled";
  resultId: string;
  /** False: the user turned it down for this form (it stays held). */
  accepted: boolean;
}
/**
 * NICS tab → SW: a check NICS shows that this tab has no job for. Either a row of the Check
 * NTN Status list, or a result page nobody here started. Sent as read; the service worker
 * decides whether there is a response in it, and the 4473 whether to take it.
 */
export interface NicsStatusRowMsg {
  type: "xrt/nics/status-row";
  /** Where it was read. In the list, Delayed is a check still waiting, not a response. */
  page: "list" | "result";
  ntn: string;
  status: string;
  /** "LAST, FIRST MIDDLE". */
  name: string;
  /** The row's create date, as shown ("" on a result page). */
  created: string;
}
/** Popup → SW: drop a held result. */
export interface ResultClearMsg {
  type: "xrt/result/clear";
  resultId: string;
}
/** Popup → SW: show (or reopen) the 4473 a held result belongs to. */
export interface ResultOpenMsg {
  type: "xrt/result/open";
  resultId: string;
}
/** NICS tab → SW: bring the 4473 tab a result was written to into view. */
export interface TabFocusMsg {
  type: "xrt/tab/focus";
  tabId: number;
}

export type Message =
  | JobStartMsg
  | TestStartMsg
  | JobListMsg
  | JobClearMsg
  | JobClaimMsg
  | JobActiveMsg
  | NicsProgressMsg
  | NicsResultMsg
  | Q27WriteMsg
  | FormReadyMsg
  | ResultSettledMsg
  | NicsStatusRowMsg
  | ResultClearMsg
  | ResultOpenMsg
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
   * active checks. "wrong-form": (from a 4473 tab) this tab shows a different 4473. "no-match":
   * (from a 4473 tab) the result offered is not for this 4473's buyer.
   */
  code?: "in-progress" | "submitted" | "limit" | "wrong-form" | "no-match";
}
export type Reply<T extends object = object> = ({ ok: true } & T) | Failure;

export type JobStartReply = Reply<{ jobId: string }>;
export type JobListReply = Reply<{ jobs: PopupJobView[]; results: PopupResultView[] }>;
/** `choices`: several jobs are waiting and the user has to pick one (then `job` is null). */
export type JobClaimReply = Reply<{ job: NicsJobView | null; choices?: JobChoice[] }>;
export type NicsResultReply = Reply<{
  decision: string;
  wrote: boolean;
  done?: boolean;
  results?: Q27Results;
  /** The 4473 tab that was written to. */
  formTabId?: number;
  /** The 4473 was not open: the values wait until it is. `reopened`: a tab was opened for it. */
  held?: boolean;
  reopened?: boolean;
}>;
/** `asking`: nothing is written yet; the 4473 is asking the user first. */
export type Q27WriteReply = Reply<{ results: Q27Results; asking?: boolean }>;
/**
 * What became of a Check NTN Status row. "none": not a response to record. "sent": a 4473
 * took it. "asking": a 4473 is asking the user about it. "held": no 4473 for it is open.
 */
export type NicsStatusRowReply = Reply<{
  state: "none" | "sent" | "asking" | "held";
  response?: string;
  results?: Q27Results;
  formTabId?: number;
  reopened?: boolean;
}>;
