/**
 * NICS E-Check content script.
 *
 * - Detects which page is showing (steps render in place; the URL never changes).
 * - Auto-fills each step once from the active job. With the auto-continue setting on, clicks
 *   Continue after a step fills cleanly; always stops at Verify and never clicks Finish.
 * - On the result page, watches NTN + status and reports them to the service worker,
 *   which decides what to write back to the 4473.
 * - On the Check NTN Status page, reports rows that show a final response, so it can be
 *   written to its 4473 (or held until that 4473 is opened).
 * - When Retrieve Status opens the residence-address modal (a check that is about to be
 *   Delayed), fills it when it can identify the fields.
 */
import * as XRT from "../shared/xrt.ts";
import * as Buyer from "../shared/buyer.ts";
import * as NicsStatus from "../shared/nics-status.ts";
import * as CountryCodes from "../shared/country-codes.ts";
import * as Settings from "../shared/settings.ts";
import * as UI from "../shared/ui.ts";
import { send, errorText } from "../shared/messaging.ts";
import * as F from "./nics-fill.ts";
import type {
  BuyerRecord,
  JobChoice,
  JobClaimReply,
  MiddleName,
  Mnu,
  NicsJobView,
  NicsResultReply,
  NicsStatusRowReply,
  Q27Outcome,
  Reply,
  Residence,
  Warning,
} from "../shared/types.ts";

const { Msg, STEP_TITLE } = XRT;
type Step = XRT.Step;

/** TaskSectionReference values (NICS's own spelling, typos included). */
const STEP_BY_REF: Record<string, Step> = {
  SearchRequestSubjectData: "subject",
  SearchReuestSubjectRaceAndEth: "race",
  SearchReuestAddInfo: "addinfo",
  VerifySearchInformationSFWrapper: "verify",
};

/**
 * This tab's copy of the job it is working on. Taken from the SW when a search form (or this
 * job's result page) shows, re-checked before each step, dropped when done.
 */
interface TabJob {
  id: string;
  warnings: Warning[];
  /** Display name, for the tab title and banners. */
  name: string;
  /** For the Delayed address modal. */
  residence: Residence;
  /** The full record, until the search is submitted; null after (SSN, DOB and IDs let go). */
  record: BuyerRecord | null;
  /** A made-up Dev Mode buyer: its search must never be submitted. */
  test: boolean;
}

const state = {
  job: null as TabJob | null,
  filled: new Set<Step>(), // steps already auto-filled for this job
  busy: false,
  /** Something changed on the page while busy: look again afterwards. */
  dirty: false,
  /** The kind of page the SW was last asked about a job for; asked once per form / result page. */
  asked: null as "form" | "result" | null,
  lastResultKey: "",
  /** Check NTN Status rows already reported from this page ("NTN|response"). */
  statusSeen: new Set<string>(),
  delayedModalHandled: false,
  settings: { ...Settings.DEFAULTS } as Settings.Settings,
};

// ---------------------------------------------------------------------------
// Page detection
// ---------------------------------------------------------------------------

type Page = { kind: "step"; step: Step } | { kind: "result" } | { kind: "status" } | { kind: "other" };

/**
 * The Check NTN Status list: its per-row button, or (should NICS take the button away from a
 * row once its status is retrieved) the row's own cells, which no other page has.
 */
const STATUS_LIST = "[data-node-id='ECheckRetrieveInfoButton'], tr:has(> td[data-attribute-name='NTN']):has(> td[data-attribute-name='Status'])";

function detectPage(): Page {
  const ref = F.$<HTMLInputElement>("input[name='TaskSectionReference']");
  const step = ref ? STEP_BY_REF[ref.value] : undefined;
  if (step) return { kind: "step", step };
  if (F.$(STATUS_LIST)) return { kind: "status" };
  if (F.$("input[name='Purpose'][value='Confirm']") && F.$("[data-node-id='ECheckAnotherRequestAddInfo']")) {
    return { kind: "result" };
  }
  return { kind: "other" };
}

const currentStep = (): Step | null => {
  const page = detectPage();
  return page.kind === "step" ? page.step : null;
};

// ---------------------------------------------------------------------------
// Shared fill pieces
// ---------------------------------------------------------------------------

/** Selectors of the middle-name block (it appears on Subject Data and again on Verify). */
interface MiddleSelectors {
  middle: string;
  io: string;
  nmn: string;
  initial: string;
}

const input = (sel: string): HTMLInputElement | null => F.$<HTMLInputElement>(sel);
const isChecked = (sel: string): boolean => !!input(sel)?.checked;

/**
 * Middle name, honoring NICS's order of operations:
 *  - NMN: tick NMN only (NICS writes "NMN" and disables the field).
 *  - IO: type the initial into Middle Name (full events incl. blur), wait, tick IO,
 *        then make sure the Initial Only field holds the initial.
 *  - full: make sure NMN/IO are off, type the name.
 */
async function fillMiddleName(sel: MiddleSelectors, middle: MiddleName): Promise<F.Report[]> {
  const out: F.Report[] = [];

  switch (middle.mode) {
    case "nmn": {
      if (isChecked(sel.io)) out.push(await F.check(sel.io, false, "Initial only"));
      out.push(await F.check(sel.nmn, true, "No middle name"));
      const mid = input(sel.middle);
      if (mid && mid.value.trim().toUpperCase() !== "NMN") {
        out.push({ label: "Middle name", status: "failed", note: "NICS did not set NMN" });
      }
      break;
    }
    case "io": {
      if (isChecked(sel.nmn)) out.push(await F.check(sel.nmn, false, "No middle name"));
      // forceWait: NICS only carries the initial into Initial Only after it has fully
      // processed Middle Name's blur. Ticking IO immediately is unreliable.
      if (!isChecked(sel.io)) out.push(await F.text(sel.middle, middle.value, "Middle initial", { forceWait: true }));
      out.push(await F.check(sel.io, true, "Initial only"));
      const io = await F.waitFor(
        () => {
          const el = input(sel.initial);
          return el && F.isVisible(el) ? el : null;
        },
        { timeout: F.config.appearTimeout }
      );
      if (!io) out.push({ label: "Initial only middle name", status: "failed", note: "field did not appear" });
      else if (io.value !== middle.value) out.push(await F.text(sel.initial, middle.value, "Initial only middle name"));
      break;
    }
    case "full": {
      if (isChecked(sel.nmn)) out.push(await F.check(sel.nmn, false, "No middle name"));
      if (isChecked(sel.io)) out.push(await F.check(sel.io, false, "Initial only"));
      out.push(await F.text(sel.middle, middle.value, "Middle name"));
      break;
    }
    default:
      out.push({ label: "Middle name", status: "manual", note: "blank on the 4473" });
  }
  return out;
}

/** Is the middle-name block in the state the 4473 calls for? */
function middleNameOk(sel: MiddleSelectors, middle: MiddleName): boolean {
  const holds = (s: string): boolean => input(s)?.value === middle.value;
  switch (middle.mode) {
    case "nmn":
      return isChecked(sel.nmn);
    case "io":
      return isChecked(sel.io) && (holds(sel.initial) || holds(sel.middle));
    case "full":
      return !isChecked(sel.io) && !isChecked(sel.nmn) && holds(sel.middle);
    default:
      return true;
  }
}

/**
 * Final check after the rest of the step: a later section refresh (height/weight, radios)
 * can undo IO/NMN. Re-apply once if needed.
 */
async function ensureMiddleName(sel: MiddleSelectors, middle: MiddleName): Promise<F.Report[]> {
  await F.waitIdle();
  if (middleNameOk(sel, middle)) return [];
  XRT.log("Middle name block reset by a refresh; re-applying");
  const redo = await fillMiddleName(sel, middle);
  await F.waitIdle();
  if (middleNameOk(sel, middle)) return redo;
  return [...redo, { label: "Middle name / Initial only", status: "failed", note: "did not stay set; check it" }];
}

/**
 * Resolve a place (state of residence, place of birth, country) to its NICS 2-letter code
 * locally, so it can be written directly instead of going through the search popup.
 *
 * FastBound sends U.S. states as 2-letter codes and countries as full names, so anything
 * longer than 2 letters is a country name. State names are never looked up: "GEORGIA" is the
 * country (GD), not the state (GA).
 *
 * @param allowCountry false for State of Residence, which only takes a state code
 */
function placeCode(value: string, allowCountry: boolean): string | null {
  const v = String(value || "").trim().toUpperCase();
  if (!v) return null;
  if (/^[A-Z]{2}$/.test(v)) return v; // already a code
  return allowCountry ? CountryCodes.codeFor(v) : null;
}

/** A place field in a burst: written directly as `code` when resolved, else via the popup. */
interface PlaceEntry {
  kind: "place";
  sel: string;
  /** The place as the 4473 has it. */
  value: string;
  label: string;
  code: string | null;
}

/** One field of a burst. Falsy entries (a field that doesn't apply) are skipped. */
type Entry = F.Item | PlaceEntry | null | false | "";

function place(sel: string, value: string, label: string, { allowCountry = true } = {}): Entry {
  if (!value) return { kind: "text", sel, value: "", label }; // reports "skipped"
  return { kind: "place", sel, value, label, code: placeCode(value, allowCountry) };
}

/** Slow path: the NICS autocomplete popup, with the FBI table as a fallback. */
async function fillPlace({ sel, value, label }: PlaceEntry): Promise<F.Report> {
  const v = value.trim();
  const tableCode = CountryCodes.codeFor(v);
  const tableName = tableCode ? CountryCodes.nameFor(tableCode) : null;
  const isCode = /^[A-Z0-9]{2}$/i.test(v);
  const present = (list: (string | null)[]): string[] => list.filter((x): x is string => !!x);

  // 1) Type the value as given; accept a row whose code or description matches.
  const first = await F.autocomplete(
    sel,
    { type: v, codes: present([isCode ? v : null, tableCode]), names: present([v, tableName]) },
    label
  );
  if (first.status === "ok" || !tableCode || isCode) return first;

  // 2) Name didn't match a NICS description: type the FBI code instead.
  return F.autocomplete(sel, { type: tableCode, codes: [tableCode] }, label);
}

/**
 * Run a stacked burst, then send any place fields that failed (or couldn't be resolved
 * locally) through the popup.
 * @returns report entries in entry order
 */
async function stacked(entries: Entry[]): Promise<F.Report[]> {
  const list = entries.filter((e): e is F.Item | PlaceEntry => !!e);
  // The item that goes into the burst for each entry; null for places that need the popup.
  const items = list.map((e): F.Item | null => {
    if (e.kind !== "place") return e;
    return e.code ? { kind: "code", sel: e.sel, value: e.code, label: e.label } : null;
  });
  const burst = await F.batch(items.filter((it): it is F.Item => !!it));

  const out: F.Report[] = [];
  let next = 0;
  for (const [i, entry] of list.entries()) {
    const report = items[i] ? burst[next++]! : null;
    if (entry.kind === "place" && (!report || report.status === "failed")) out.push(await fillPlace(entry));
    else out.push(report!);
  }
  return out;
}

/**
 * Middle-name text as a burst item (so it lands in the same burst as everything else);
 * the IO/NMN checkbox handling happens afterwards in fillMiddleName.
 */
function middleTextItem(sel: MiddleSelectors, middle: MiddleName): Entry {
  if (isChecked(sel.io) || isChecked(sel.nmn)) return null; // let fillMiddleName sort it out
  if (middle.mode === "io" || middle.mode === "full") {
    return { kind: "text", sel: sel.middle, value: middle.value, label: middle.mode === "io" ? "Middle initial" : "Middle name" };
  }
  return null;
}

/** Burst items that bring a Pega checkbox list (`…$l{n}$pisChecked`) in line with `wanted`. */
function checkboxListItems(listName: string, wanted: number[], label: string): F.Item[] {
  const items: F.Item[] = [];
  const index = new RegExp(`\\$p${listName}\\$l(\\d+)\\$pisChecked$`);
  for (const box of F.$$<HTMLInputElement>(`input[type=checkbox][name*='$p${listName}$l'][name$='$pisChecked']`)) {
    const n = Number(index.exec(box.name)?.[1]);
    if (!n) continue;
    const want = wanted.includes(n);
    if (box.checked !== want) {
      items.push({ kind: "check", sel: `input[type=checkbox][name$='$p${listName}$l${n}$pisChecked']`, value: want, label: `${label} #${n}` });
    }
  }
  return items;
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------
//
// Each step is stacked: put every value in and fire every change in one burst (Pega queues
// its own server actions and each request serializes the DOM, which already holds all our
// values), wait once, verify, retry stragglers. Only actions that need a previous round
// trip's result (IO after Middle Name, fields that appear/enable after a refresh) come later.

const STEPS: Record<Step, (b: BuyerRecord) => Promise<F.Report[]>> = {
  async subject(b) {
    const middleSel: MiddleSelectors = {
      middle: "input[type=text][name$='$pSubject$pMIDDLE_NAME']",
      io: "input[type=checkbox][name$='$pSearchRequest$pIOChecked']",
      nmn: "input[type=checkbox][name$='$pSearchRequest$pNMNChecked']",
      initial: "input[type=text][name$='$pSearchRequest$pInitialOnlyMiddleName']",
    };
    const devMode = state.settings.devMode;
    const r = await stacked([
      { kind: "check", sel: "input[type=radio][name$='$pFFLVerification'][value='Yes']", value: true, label: "FFL verification (Yes)" },
      { kind: "text", sel: "input[type=text][name$='$pSubject$pLAST_NAME']", value: b.lastName, label: "Last name" },
      { kind: "text", sel: "input[type=text][name$='$pSubject$pFIRST_NAME']", value: b.firstName, label: "First name" },
      middleTextItem(middleSel, b.middle),
      b.suffix && { kind: "select", sel: "select[name$='pCADENCE_CODE']", value: b.suffix, label: "Suffix" },
      place("input[type=text][name$='STATE_CODE']", b.stateOfResidence, "State of residence", { allowCountry: false }),
      place("input[type=text][name$='POB_CODE']", b.placeOfBirth, "Place of birth"),
      { kind: "text", sel: "input[type=text][name$='pHeightString']", value: b.height, label: "Height" },
      { kind: "text", sel: "input[type=text][name$='pWeightString']", value: b.weight, label: "Weight" },
      { kind: "select", sel: "select[name$='GENDER_CODE']", value: b.sex, label: "Sex" },
      {
        kind: "text",
        sel: "input[type=text][name$='DOB']",
        value: Buyer.formatDobForNics(b.dob),
        label: "Date of birth",
        opts: { removeDataValue: true },
      },
      b.ssn && { kind: "text", sel: "input[type=text][name$='$pSSN']", value: b.ssn, label: "SSN" },
      b.upin && !devMode && { kind: "text", sel: "input[type=text][name$='$pUPIN']", value: b.upin, label: "UPIN" },
    ]);
    if (b.upin && devMode) r.push({ label: "UPIN", status: "info", note: "not filled (Dev Mode)" });
    // After the burst has settled: IO/NMN (needs Middle Name processed), then a final check.
    r.push(...(await fillMiddleName(middleSel, b.middle)));
    r.push(...(await ensureMiddleName(middleSel, b.middle)));
    return r;
  },

  async race(b) {
    const r: F.Report[] = [];

    // Race boxes go FIRST. The race list is a refresh-when list (re-renders on any isChecked
    // change). Live, Race #7 occasionally came back unchecked when it was clicked after the
    // Ethnicity radio: the radio's postValue was already in flight, and its response appears to
    // reset the list's tracked state before the race refresh. Clicking the boxes before any
    // other server action avoids that. The batch retry still covers any remaining misses.
    const items: Entry[] = checkboxListItems("Race", b.races, "Race");
    if (!b.races.length) r.push({ label: "Race", status: "manual", note: "not in FastBound data" });

    if (b.hispanic !== null) {
      items.push({
        kind: "check",
        sel: `input[type=radio][name$='isHispanicOrLatino'][value='${b.hispanic ? "true" : "false"}']`,
        value: true,
        label: "Ethnicity",
      });
    } else {
      r.push({ label: "Ethnicity", status: "manual", note: "not in FastBound data" });
    }

    items.push({ kind: "select", sel: "select[name$='CITIZEN_STATUS_CODE']", value: b.citizenship, label: "Citizenship" });
    const excSel = "select[name$='EXC_CODE']";
    const excLabel = "Visa exception (21.m.2)";
    const excShowing = (): boolean => F.isVisible(F.$(excSel));
    const excInBurst = excShowing();
    if (excInBurst) items.push({ kind: "select", sel: excSel, value: b.visaException, label: excLabel });
    r.push(...(await stacked(items)));

    // Country of citizenship only shows after the citizenship refresh.
    if (b.citizenship === "F") {
      const sel = "input[type=text][name$='$pCITIZEN_COUNTRY_CODE']";
      const visible = await F.waitFor(() => F.isVisible(F.$(sel)), { timeout: F.config.appearTimeout });
      if (visible) r.push(...(await stacked([place(sel, b.citizenshipCountry, "Country of citizenship")])));
      else r.push({ label: "Country of citizenship", status: "failed", note: "field did not appear" });
      // EXC_CODE may only appear for non-citizens, after the citizenship refresh.
      if (!excInBurst && excShowing()) r.push(await F.select(excSel, b.visaException, excLabel));
    }
    return r;
  },

  async addinfo(b) {
    const r: F.Report[] = [];
    // Non-citizens: row 1 is the alien/admission number and the ID moves to row 2.
    const wanted: { n: number; what: string; mnu: Mnu | null }[] =
      b.citizenship === "F"
        ? [
            { n: 1, what: "Alien/admission # (Q20)", mnu: b.arn },
            { n: 2, what: "ID (Q26.a)", mnu: b.id },
          ]
        : [{ n: 1, what: "ID (Q26.a)", mnu: b.id }];

    const rows: { what: string; type: string; number: string; typeSel: string; numSel: string }[] = [];
    for (const { n, what, mnu } of wanted) {
      if (!mnu || !mnu.type || !mnu.number) {
        r.push({ label: what, status: "manual", note: mnu?.number ? "type not recognized" : "not available" });
        continue;
      }
      const typeSel = `select[name$='$pMiscNo$l${n}$pMNU_TYPE_CODE']`;
      // Rows that don't exist yet need "Add a row" first (rare: NICS pre-renders them).
      if (!F.$(typeSel)) {
        r.push(await F.click("a[title='Add a row']", "Add MNU row"));
        await F.waitFor(() => F.$(typeSel), { timeout: F.config.appearTimeout });
      }
      rows.push({ what, type: mnu.type, number: mnu.number, typeSel, numSel: `input[type=text][name$='$pMiscNo$l${n}$pMNU']` });
    }

    // Burst 1: every MNU type + every purpose checkbox.
    r.push(
      ...(await stacked([
        ...rows.map((row): F.Item => ({ kind: "select", sel: row.typeSel, value: row.type, label: `${row.what} type` })),
        ...checkboxListItems("TransPurpose", b.purposes, "Transaction purpose"),
      ]))
    );
    if (!b.purposes.length) r.push({ label: "Transaction purpose", status: "manual", note: "not in FastBound data" });

    // Burst 2: numbers (their inputs enable once the type refresh has come back).
    await F.waitFor(() => rows.every((row) => input(row.numSel)?.disabled === false), { timeout: F.config.appearTimeout });
    r.push(
      ...(await stacked(rows.map((row): F.Item => ({ kind: "text", sel: row.numSel, value: row.number, label: `${row.what} number` }))))
    );
    return r;
  },

  async verify(b) {
    const middleSel: MiddleSelectors = {
      middle: "input[type=text][name='$PpyWorkPage$pMIDDLE_NAME']",
      io: "input[type=checkbox][name='$PpyWorkPage$pIOChecked']",
      nmn: "input[type=checkbox][name='$PpyWorkPage$pNMNChecked']",
      initial: "input[type=text][name='$PpyWorkPage$pInitialOnlyMiddleName']",
    };
    const r = await stacked([
      { kind: "text", sel: "input[type=text][name='$PpyWorkPage$pLAST_NAME']", value: b.lastName, label: "Last name" },
      { kind: "text", sel: "input[type=text][name='$PpyWorkPage$pFIRST_NAME']", value: b.firstName, label: "First name" },
      middleTextItem(middleSel, b.middle),
      b.suffix && { kind: "select", sel: "select[name='$PpyWorkPage$pCADENCE_CODE']", value: b.suffix, label: "Suffix" },
    ]);
    r.push(...(await fillMiddleName(middleSel, b.middle)));
    r.push(...(await ensureMiddleName(middleSel, b.middle)));
    return r;
  },
};

const isProblem = (x: F.Report): boolean => x.status === "manual" || x.status === "failed";

/**
 * One report entry per field. A field can be touched twice in a step (e.g. Middle Name is
 * typed in the burst, then checked again by the IO/NMN handling, which reports "unchanged"):
 * the later entry wins, except that an "unchanged" never hides what really happened earlier.
 */
function mergeReports(results: F.Report[]): F.Report[] {
  const byLabel = new Map<string, F.Report>();
  for (const r of results) {
    if (!byLabel.has(r.label) || r.status !== "unchanged") byLabel.set(r.label, r);
  }
  return [...byLabel.values()];
}

function reportBanner(step: Step, results: F.Report[], continuing: boolean): void {
  const problems = results.filter(isProblem);
  const infos = results.filter((x) => x.status === "info");
  const filled = results.filter((x) => x.status === "ok" || x.status === "unchanged").length;
  let next = "Review, then click Continue.";
  if (step === "verify") next = submissionBlocked() ? "Dev Mode: review only, Finish is blocked." : "Review, then click Finish.";
  let title: string;
  if (problems.length) title = `${STEP_TITLE[step]}: ${problems.length} field(s) need your attention. ${next}`;
  else if (continuing) title = `${STEP_TITLE[step]} filled (${filled} fields). Continuing...`;
  else title = `${STEP_TITLE[step]} filled (${filled} fields). ${next}`;
  UI.banner({
    level: problems.length ? "warning" : "success",
    title,
    lines: [
      ...problems.map((p) => `${p.label}: ${p.status === "manual" ? "enter manually" : "check this field"} (${p.note})`),
      ...infos.map((p) => `${p.label}: ${p.note}`),
    ],
  });
}

/** Tell the SW (popup status panel) where we are. Step names and counts only. */
function reportProgress(jobId: string, step: string, stepState: string, problems = 0): void {
  // Progress is only cosmetic: ignore failures (e.g. the extension was updated under this page).
  try {
    send({ type: Msg.NICS_PROGRESS, jobId, step, state: stepState, problems }).catch(() => {});
  } catch {
    // sendMessage throws synchronously once the extension context is gone.
  }
}

/**
 * Is the job this tab holds still its job? It may have been cancelled, expired, restarted
 * from the 4473 or taken by another tab since. Unreachable service worker counts as no.
 */
async function jobStillActive(job: TabJob): Promise<boolean> {
  try {
    const reply = await send<Reply>({ type: Msg.JOB_ACTIVE, jobId: job.id });
    return !!reply && reply.ok;
  } catch {
    return false;
  }
}

/** Forget the buyer: this tab's job is over (cancelled, expired or replaced). */
function dropJob(): void {
  state.job = null;
  UI.pinTitle(null);
  UI.banner({
    level: "info",
    title: "This background check was cancelled, expired or replaced. Autofill has stopped in this tab.",
  });
}

/** NICS's Continue button (never Finish: both share the same action, so match by text). */
function continueButton(): HTMLButtonElement | undefined {
  return F.$$<HTMLButtonElement>("button").find(
    (b) => (b.textContent || "").replace(/\s+/g, "").toLowerCase() === "continue" && !b.disabled && F.isVisible(b)
  );
}

// --- No submitting in Dev Mode ---
//
// A made-up buyer must never reach the FBI. While Dev Mode is on, or this tab's job is a test
// buyer (even if Dev Mode has been turned off since), Finish is disabled and a click on it,
// however it is made, goes no further than this script.

const submissionBlocked = (): boolean => state.settings.devMode || !!state.job?.test;
const isFinish = (b: Element): boolean => (b.textContent || "").replace(/\s+/g, "").toLowerCase() === "finish";
const LOCKED = "data-xrt-locked";

/** Disable NICS's Finish button while submitting is blocked, and give it back afterwards. */
function lockFinish(): void {
  const blocked = submissionBlocked();
  for (const b of F.$$<HTMLButtonElement>("button")) {
    if (blocked && isFinish(b) && !b.disabled) {
      b.disabled = true;
      b.setAttribute(LOCKED, "");
    } else if (!blocked && b.hasAttribute(LOCKED)) {
      b.disabled = false;
      b.removeAttribute(LOCKED);
    }
  }
}

/** The page may re-enable or replace the button: stop the click itself as well. */
function guardFinish(): void {
  window.addEventListener(
    "click",
    (e) => {
      const button = e.target instanceof Element ? e.target.closest("button") : null;
      if (!button || !isFinish(button) || !submissionBlocked()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      UI.banner({
        level: "error",
        title: "Dev Mode: submitting to NICS is blocked.",
        lines: ["A test buyer must never be submitted. Close this search when you are done checking it."],
      });
    },
    true
  );
}

/** Filling focuses fields, which scrolls the page. Put the user back at the top. */
function scrollToTop(): void {
  for (const el of [document.scrollingElement, ...F.$$("*")]) {
    if (el && el.scrollTop > 0) el.scrollTop = 0;
  }
  window.scrollTo(0, 0);
}

async function fillStep(job: TabJob, record: BuyerRecord, step: Step): Promise<void> {
  state.filled.add(step);
  try {
    UI.banner({ level: "info", title: `Filling ${STEP_TITLE[step]} for ${job.name}...` });
    reportProgress(job.id, step, "filling");
    await F.waitIdle();
    const results = mergeReports(await STEPS[step](record));
    if (step === "subject") {
      // Notes from reading the 4473 ("manual" ones need the user, so they stop auto-continue).
      results.push(...job.warnings.map((w): F.Report => ({ label: "Note", status: w.level, note: w.text })));
    }
    const problems = results.filter(isProblem).length;
    // Auto-continue: never on Verify (the user reviews and clicks Finish), never with problems.
    const willContinue = state.settings.autoContinue && step !== "verify" && !problems && !!continueButton();
    reportBanner(step, results, willContinue);
    reportProgress(job.id, step, problems ? "attention" : "filled", problems);
    if (!willContinue) {
      scrollToTop();
      return;
    }

    await F.waitIdle();
    // Look the button up again: Pega may have replaced it while we waited.
    const btn = continueButton();
    if (!btn || currentStep() !== step || !state.settings.autoContinue) {
      reportBanner(step, results, false);
      return;
    }
    XRT.log("Auto-continue from", step);
    btn.click();
    // If NICS rejects the step (validation error), it stays put. Say so.
    const moved = await F.waitFor(() => currentStep() !== step, { timeout: F.config.idleTimeout, interval: 100 });
    if (!moved) {
      UI.banner({ level: "warning", title: `NICS did not move past ${STEP_TITLE[step]}. Check the page for errors, then click Continue.` });
      reportProgress(job.id, step, "attention", 1);
      scrollToTop();
    }
  } catch (err) {
    XRT.warn("Fill failed:", step, errorText(err));
    UI.banner({ level: "error", title: `Could not finish filling ${STEP_TITLE[step]}. Please complete it manually.` });
    reportProgress(job.id, step, "error");
  }
}

// ---------------------------------------------------------------------------
// Result page
// ---------------------------------------------------------------------------

const RESULT_ROOT = "[data-node-id='ECheckAnotherRequestAddInfo']";
const text = (el: Element | null | undefined): string => (el?.textContent || "").replace(/\s+/g, " ").trim();

/** Caption/value grid on the result page: `.content-item.content-field` with `.field-caption`. */
function resultField(caption: string): string {
  const root = F.$(RESULT_ROOT);
  if (!root) return "";
  for (const item of F.$$(".content-item.content-field", root)) {
    if (text(item.querySelector(".field-caption")).toUpperCase() === caption.toUpperCase()) {
      return text(item.querySelector(".field-item span, .field-item"));
    }
  }
  return "";
}

interface NicsResult {
  ntn: string;
  status: string;
  lastName: string;
  firstName: string;
}

const STATUS_EL = "[data-node-id='ShowDerivedNTNStatus'] [class*='ntn-status-']";

/** The status NICS shows in `root`: its text, or failing that the class it is styled with. */
function readStatus(root: ParentNode): string {
  // textContent, not innerText: CSS uppercases the status.
  const statusEl = root.querySelector(STATUS_EL);
  if (!statusEl) return "";
  const cls = [...statusEl.classList].find((c) => c.startsWith("ntn-status-"));
  return text(statusEl) || (cls ? cls.slice("ntn-status-".length) : "");
}

function readResult(): NicsResult {
  const ntn = resultField("NTN") || text(F.$(`${RESULT_ROOT} .flex-paragraph strong`));
  return { ntn, status: readStatus(document), lastName: resultField("Last Name"), firstName: resultField("First Name") };
}

/**
 * Pass what the result page shows to the service worker, as it is, and tell the user what
 * became of it. What gets written is decided there and on the 4473, not here.
 */
async function handleResult(job: TabJob): Promise<void> {
  const res = readResult();
  if (!res.ntn && !res.status) return; // not rendered yet
  const key = [res.ntn, NicsStatus.normalize(res.status), res.lastName, res.firstName].join("|");
  if (key === state.lastResultKey) return;
  state.lastResultKey = key;

  // This tab's page is now past the search form: keep only what the result page still needs
  // (name for the title, residence for the Delayed modal) and let the rest (SSN, DOB, IDs) go.
  job.record = null;

  // The result page always shows all three. Without one of them something is not right.
  const missing = [!res.ntn && "NTN", !res.status && "status", !(res.lastName && res.firstName) && "buyer's name"].filter(Boolean);
  if (missing.length) {
    reportProgress(job.id, "result", "wait");
    UI.banner({
      level: "warning",
      title: `Could not read the ${missing.join(" and ")} on this page, so nothing was sent to the 4473.`,
      lines: ["If this message stays, update question 27 on the 4473 manually."],
    });
    return;
  }

  const decision = NicsStatus.decide(res.status); // for the wording below only
  const ntnNote = NicsStatus.ntnLooksValid(res.ntn) ? [] : ["The NTN is not the usual 9 characters. Double-check Q27.b."];

  let reply: NicsResultReply;
  try {
    reply = await send<NicsResultReply>({ type: Msg.NICS_RESULT, jobId: job.id, ...res });
  } catch {
    reply = { ok: false, error: "Extension not responding." };
  }
  if (state.job !== job) return; // dropped while waiting
  if (!reply || !reply.ok) {
    if (reply?.stale) {
      dropJob();
      return;
    }
    state.lastResultKey = ""; // allow retry on the next change
    UI.banner({
      level: "error",
      title: "Could not update the 4473.",
      lines: [reply?.error || "Unknown error."],
      actions: [{ label: "Try again", onClick: schedule }],
    });
    return;
  }

  if (decision.action === "ignore") return; // Open: nothing to record
  if (decision.action !== "final" && decision.action !== "writeAB") {
    UI.banner({ level: "warning", title: `NICS status "${res.status}" can't be recorded automatically. Update the 4473 manually.` });
    return;
  }

  if (reply.held) {
    // The 4473 is closed (or signed out). The values wait and are written when it loads.
    const final = decision.action === "final";
    UI.banner({
      level: "warning",
      title: final
        ? `NICS says ${decision.response}. The 4473 is not open, so the result is being held for it.`
        : "The 4473 is not open, so Q27.a and Q27.b are waiting for it.",
      lines: [
        reply.reopened
          ? "It was reopened in a new tab and is updated as soon as it loads. Sign in to FastBound there if it asks."
          : "It is updated as soon as that 4473 is opened again.",
        ...(final ? ["The X-Ring Tools popup lists results that are waiting."] : []),
        ...ntnNote,
      ],
    });
    if (reply.done) state.job = null;
    return;
  }
  // What the 4473 did with each field.
  const outcomes = reply.results || {};
  const fields = (outcome: Q27Outcome): string[] =>
    (["a", "b", "c"] as const).filter((k) => outcomes[`q27${k}`] === outcome).map((k) => `Q27.${k}`);
  const notes = [
    ...fields("missing").map((q) => `${q} was not found on the 4473. Enter it there manually.`),
    // The 4473 already held a different value: the user chooses on the 4473 tab.
    ...fields("pending").map((q) => `${q} already had a different value. Go to the 4473 tab to choose which to keep.`),
    ...ntnNote,
  ];
  const attention = fields("missing").length + fields("pending").length > 0;
  // A way to the tab the values were written in (it is usually in the background).
  const formTabId = reply.formTabId;
  const actions =
    formTabId === undefined
      ? []
      : [{ label: "Go to the 4473", onClick: () => void send({ type: Msg.TAB_FOCUS, tabId: formTabId }).catch(() => {}) }];

  if (decision.action === "writeAB") {
    UI.banner({
      level: attention ? "warning" : "info",
      title: "Q27.a and Q27.b sent to the 4473. Click Retrieve Status for the result; Q27.c follows.",
      lines: notes,
      actions,
    });
    return;
  }
  // Final status. The service worker ends the job once Q27.c is dealt with; if it could not
  // be (field missing), say so instead of claiming success.
  UI.banner({
    level: attention ? "warning" : "success",
    title: reply.done
      ? `Q27 sent to the 4473 (${decision.response}). Review and click Save there.`
      : `NICS says ${decision.response}, but the 4473 could not be fully updated. Finish Q27 there manually.`,
    lines: notes,
    actions,
  });
  if (reply.done) {
    // Forget the buyer. (A Delayed status only shows after its address modal was submitted,
    // so the residence isn't needed any more either.) A new search in this tab is another job.
    state.job = null;
  }
}

// ---------------------------------------------------------------------------
// Check NTN Status page
// ---------------------------------------------------------------------------
//
// A list of the checks whose result has not been retrieved yet, one row each, with a button
// per row that retrieves it (the user clicks it; this script never does). The check may have
// been started in another browser or long ago, so there may be no job for it here: each row
// is passed on as it is read. The service worker picks out the ones that carry a response,
// and the 4473 decides whether it is its own and what to write.
//
// A result page this tab has no job for (the check was cancelled, expired, or started
// elsewhere) is passed on the same way.

interface StatusRow {
  ntn: string;
  name: string;
  created: string;
  status: string;
}

function readStatusRows(): StatusRow[] {
  const rows: StatusRow[] = [];
  for (const ntnCell of F.$$("td[data-attribute-name='NTN']")) {
    const row = ntnCell.closest("tr");
    if (!row) continue;
    const cell = (name: string): string => text(row.querySelector(`td[data-attribute-name='${name}']`));
    rows.push({ ntn: text(ntnCell), name: cell("Subject name"), created: cell("Create date"), status: readStatus(row) });
  }
  return rows;
}

/** Pass each check on, once per status it shows, and say what became of those with a response. */
async function passOn(rows: StatusRow[], page: "list" | "result"): Promise<void> {
  const lines: string[] = [];
  let attention = false;
  let failed = false;
  let formTabId: number | undefined;

  for (const row of rows) {
    if (!row.ntn || !row.status) continue;
    const key = `${row.ntn}|${NicsStatus.normalize(row.status)}`;
    if (state.statusSeen.has(key)) continue;
    state.statusSeen.add(key);

    let reply: NicsStatusRowReply;
    try {
      reply = await send<NicsStatusRowReply>({ type: Msg.NICS_STATUS_ROW, page, ...row });
    } catch {
      reply = { ok: false, error: "Extension not responding." };
    }
    if (reply?.ok && reply.state === "none") continue; // no response in it yet
    const who = `${row.name || row.ntn}: ${(reply?.ok && reply.response) || row.status}`;
    if (!reply || !reply.ok) {
      failed = true;
      lines.push(`${who} could not be passed on. ${reply?.error || ""}`.trim());
      continue;
    }
    if (reply.formTabId !== undefined) formTabId = reply.formTabId;
    if (reply.state === "sent") {
      const outcomes = Object.values(reply.results || {});
      if (outcomes.includes("pending")) {
        attention = true;
        lines.push(`${who} sent to the 4473, which already had different values. Choose on the 4473 tab.`);
      } else if (outcomes.includes("missing")) {
        attention = true;
        lines.push(`${who}: part of question 27 could not be filled. Finish it on the 4473.`);
      } else if (outcomes.includes("written")) {
        lines.push(`${who} written to the 4473. Review and click Save there.`);
      } // otherwise the 4473 already had it: nothing to say
    } else if (reply.state === "asking") {
      attention = true;
      lines.push(`${who}. The 4473 tab is asking where it goes.`);
    } else if (reply.state === "held") {
      attention = true;
      lines.push(
        reply.reopened
          ? `${who} is held. Its 4473 was reopened in a new tab and is updated when it loads.`
          : `${who} is held. Open the buyer's 4473 and it will be offered there.`
      );
    }
  }
  if (!lines.length) return;

  const actions: { label: string; onClick: () => void }[] = [];
  const tabId = formTabId;
  if (tabId !== undefined) {
    actions.push({ label: "Go to the 4473", onClick: () => void send({ type: Msg.TAB_FOCUS, tabId }).catch(() => {}) });
  }
  if (failed) {
    actions.push({
      label: "Try again",
      onClick: () => {
        state.statusSeen.clear();
        schedule();
      },
    });
  }
  UI.banner({
    level: failed ? "error" : attention ? "warning" : "success",
    title: page === "list" ? "Check NTN Status" : "NICS result",
    lines,
    actions,
  });
}

const onStatus = (): Promise<void> => passOn(readStatusRows(), "list");

// ---------------------------------------------------------------------------
// Delayed: residence-address modal (markup not captured yet; defensive)
// ---------------------------------------------------------------------------
//
// Order of events: the result page shows New (or Researching); the user clicks Retrieve
// Status; if the check is going to be delayed, NICS opens this modal; only after the user
// submits it does the status become Delayed. So the modal is looked for on the result page
// *before* a final status, and the Delayed status itself is just another final status.

type AddressControl = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

function labelOf(el: AddressControl): string {
  const parts = [...(el.labels || [])].map((l) => l.textContent || "");
  parts.push(el.getAttribute("aria-label") || "", el.getAttribute("title") || "", el.getAttribute("placeholder") || "", el.name || "");
  return parts.join(" ").replace(/\s+/g, " ").toLowerCase();
}

const ADDRESS_FIELDS: { key: keyof Residence; re: RegExp }[] = [
  { key: "street", re: /street|address( line)? ?1?\b|addr/ },
  { key: "city", re: /\bcity\b/ },
  { key: "state", re: /\bstate\b/ },
  { key: "zip", re: /\bzip|postal/ },
  { key: "county", re: /county|parish|borough/ },
];

async function fillDelayedModal(dialog: Element, addr: Residence): Promise<void> {
  const inputs = F.$$<AddressControl>("input[type=text], input:not([type]), select, textarea", dialog).filter(
    (e) => F.isVisible(e) && !e.disabled
  );
  const results: F.Report[] = [];
  for (const { key, re } of ADDRESS_FIELDS) {
    const value = addr[key];
    if (!value) continue;
    const hits = inputs.filter((e) => re.test(labelOf(e)) && !(key === "state" && /county/.test(labelOf(e))));
    const el = hits.length === 1 ? hits[0] : undefined;
    if (!el) {
      results.push({ label: key, status: "manual", note: hits.length ? "ambiguous field" : "field not found" });
      continue;
    }
    el.setAttribute("data-xrt-target", key);
    const sel = `[data-xrt-target='${key}']`;
    results.push(el instanceof HTMLSelectElement ? await F.select(sel, value, key) : await F.text(sel, value, key));
  }
  const problems = results.filter(isProblem);
  UI.banner({
    level: problems.length ? "warning" : "success",
    title: problems.length
      ? "Delayed: some address fields need manual entry. 4473 Q10 address:"
      : "Delayed: residence address filled from 4473 Q10. Review and submit.",
    lines: problems.length
      ? [addr.street, `${addr.city}, ${addr.state} ${addr.zip}`, addr.county && `County: ${addr.county}`].filter(Boolean)
      : [],
  });
}

/** Result page, no final status yet: fill the address modal once, if it is showing. */
function checkDelayedModal(job: TabJob): void {
  if (state.delayedModalHandled) return;
  const dialog = F.$$("[role=dialog], .modal-dialog, #modalWrapper, .pzModalDialog").find(
    (d) => F.isVisible(d) && /address|residence/i.test(d.textContent || "")
  );
  if (!dialog) return;
  state.delayedModalHandled = true;
  fillDelayedModal(dialog, job.residence).catch((e) => XRT.warn("Delayed modal fill failed:", errorText(e)));
}

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------

let scheduled: ReturnType<typeof setTimeout> | undefined;
function schedule(): void {
  clearTimeout(scheduled);
  scheduled = setTimeout(() => void evaluate(), 300);
}

const CHOOSER_ID = "choose-job";

/** This tab now works on `view`: the job is bound to it. */
function takeJob(view: NicsJobView): void {
  const { id, warnings, buyer, submitted } = view;
  state.job = {
    id,
    warnings,
    name: Buyer.displayName(buyer),
    residence: buyer.residence,
    // Already submitted (its result page is showing): never fill this buyer again.
    record: submitted ? null : buyer,
    test: view.test === true,
  };
  state.filled.clear();
  state.lastResultKey = "";
  state.delayedModalHandled = false;
  lockFinish(); // a test buyer's search can't be submitted
}

/** Several checks are waiting: ask which buyer this search is for. Nothing is filled meanwhile. */
function chooseJob(step: Step, choices: JobChoice[]): void {
  const pick = async (jobId: string): Promise<void> => {
    try {
      const reply = await send<JobClaimReply>({ type: Msg.JOB_CLAIM, step, jobId });
      if (reply?.ok && reply.job) takeJob(reply.job);
      else state.asked = null; // taken or cancelled meanwhile: look at what is waiting now
    } catch {
      return;
    }
    schedule();
  };
  UI.ask({
    id: CHOOSER_ID,
    title: "Several background checks are waiting. Which buyer is this search for?",
    lines: ["Nothing is filled until you choose."],
    actions: [
      ...choices.map((c) => ({ label: c.name || "(no name)", primary: true, onClick: () => void pick(c.id) })),
      { label: "None of them (fill manually)" },
    ],
  });
}

/**
 * Ask the SW for this tab's job, once per search form / result page. On a new search form
 * this is what binds a waiting job to the tab.
 */
async function acquireJob(kind: "form" | "result", step: string): Promise<void> {
  if (state.asked === kind) return;
  state.asked = kind;
  let reply: JobClaimReply;
  try {
    reply = await send<JobClaimReply>({ type: Msg.JOB_CLAIM, step });
  } catch {
    return;
  }
  if (!reply?.ok) return;
  if (reply.job) takeJob(reply.job);
  else if (reply.choices && step === "subject") chooseJob(step, reply.choices);
}

async function onStep(step: Step): Promise<void> {
  // No job, or one whose search is already submitted (this form is then a NEW search).
  if (step !== "subject") UI.unask(CHOOSER_ID); // the user went on without choosing
  if (!state.job?.record) await acquireJob("form", step);
  const job = state.job;
  if (!job?.record) {
    // Nothing for this form: stay out of the way (and don't leave the last buyer's name on the tab).
    if (job) UI.pinTitle(null);
    return;
  }
  UI.pinTitle(`${job.name} - E-Check`);
  if (state.filled.has(step)) return;
  // Re-check before every step: never fill for a check that is no longer this tab's.
  if (!(await jobStillActive(job))) {
    dropJob();
    return;
  }
  await fillStep(job, job.record, step);
}

async function onResult(): Promise<void> {
  UI.unask(CHOOSER_ID);
  if (!state.job) await acquireJob("result", "result"); // e.g. the result page was reloaded
  const job = state.job;
  if (!job) {
    // Nobody here started this check: pass on what the page shows, like a Check NTN Status row.
    const res = readResult();
    if (res.lastName && res.firstName) {
      await passOn([{ ntn: res.ntn, name: `${res.lastName}, ${res.firstName}`, created: "", status: res.status }], "result");
    }
    return;
  }
  UI.pinTitle(`${job.name} - E-Check`);
  checkDelayedModal(job);
  await handleResult(job);
}

async function evaluate(): Promise<void> {
  if (state.busy) {
    state.dirty = true;
    return;
  }
  lockFinish();
  const page = detectPage();
  if (page.kind === "other") {
    state.asked = null;
    UI.unask(CHOOSER_ID);
    return;
  }
  state.busy = true;
  try {
    if (page.kind === "step") await onStep(page.step);
    else if (page.kind === "status") await onStatus();
    else await onResult();
  } finally {
    state.busy = false;
    if (state.dirty) {
      state.dirty = false;
      schedule(); // the page changed while we were busy (e.g. the next step rendered)
    }
  }
}

/** Settings apply to every NICS page, job or not (same-tab actions, Dev Mode strip). */
function applySettings(s: Settings.Settings): void {
  state.settings = s;
  // Tell the MAIN-world same-tab script (nics-sametab.ts) whether it's enabled.
  document.documentElement.setAttribute("data-xrt-same-tab", s.nicsSameTab ? "on" : "off");
  UI.devModeStrip(s.devMode);
  lockFinish();
}

async function init(): Promise<void> {
  guardFinish();
  Settings.onChange(applySettings);
  applySettings(await Settings.load());

  // Steps render in place, so watch the page; a job is asked for when a search form shows.
  new MutationObserver(schedule).observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "value"],
  });
  schedule();
}

// Exposed as the bundle's global (`XRT`) for tests; no buyer data is reachable through these.
export * as NicsFill from "./nics-fill.ts";
export const Nics = { detectPage, readResult, readStatusRows };

void init();
