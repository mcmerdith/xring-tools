/**
 * FastBound 4473 Edit page content script.
 *
 * 1. Handshake: announce the extension so the page enables its "NICS Web" button.
 * 2. Receive the buyer payload the page posts on click, add Q10/Q20 from the DOM,
 *    normalize, and hand it to the service worker (which opens NICS).
 * 3. Write NICS results back into Q27.a/b/c/d when the service worker sends them, and ask
 *    for whatever is waiting for this 4473 when the page loads.
 */
import * as XRT from "../shared/xrt.ts";
import * as Buyer from "../shared/buyer.ts";
import * as NicsStatus from "../shared/nics-status.ts";
import * as Settings from "../shared/settings.ts";
import * as UI from "../shared/ui.ts";
import { TEST_BUYERS } from "../shared/test-buyers.ts";
import * as Input from "../shared/input.ts";
import { send, errorText } from "../shared/messaging.ts";
import type {
  BuyerRecord,
  JobStartReply,
  Q27Outcome,
  Q27Results,
  Q27WriteMsg,
  Q27WriteReply,
  Reply,
  Residence,
  Warning,
} from "../shared/types.ts";

const { Msg, FastBound } = XRT;

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

const collapse = (s: string | null | undefined): string => (s || "").replace(/\s+/g, " ").trim();

/** Text of an element's own text nodes (not its children), whitespace-collapsed. */
function ownText(el: Element): string {
  let s = "";
  for (const n of el.childNodes) if (n.nodeType === Node.TEXT_NODE) s += n.textContent;
  return collapse(s);
}

/** First element under root whose own text starts with `prefix` (e.g. "20."). */
function findByLeadingText(root: Element | null, prefix: string): Element | null {
  if (!root) return null;
  for (const el of root.querySelectorAll("div")) {
    if (ownText(el).startsWith(prefix)) return el;
  }
  return null;
}

const inputValue = (root: Element | null): string =>
  root?.querySelector<HTMLInputElement>("input.form-control")?.value.trim() ?? "";

// ---------------------------------------------------------------------------
// Scrape values that FastBound does not include in its payload
// ---------------------------------------------------------------------------

/** Q20: U.S.-issued alien or admission number. Disabled input with no id. */
function scrapeQ20(): string {
  return inputValue(findByLeadingText(document.getElementById("sectionB-body"), "20."));
}

/**
 * Q10: residence address. Layout: a .form-group with a "10. …" heading row, then a row of
 * columns each holding a label text node and an input (or the city-limits radios).
 */
function scrapeQ10(): Residence {
  const result: Residence = { street: "", city: "", cityLimits: "", state: "", zip: "", county: "" };
  const heading = findByLeadingText(document.getElementById("sectionB-body"), "10.");
  const group = heading?.closest(".form-group");
  if (!group) return result;

  for (const col of group.querySelectorAll(".row > [class*='col-']")) {
    if (col === heading) continue;
    const label = (ownText(col) || collapse(col.firstElementChild?.textContent)).toLowerCase();

    if (label.startsWith("number and street")) result.street = inputValue(col);
    else if (label === "city") result.city = inputValue(col);
    else if (label === "state") result.state = inputValue(col);
    else if (label.startsWith("zip")) result.zip = inputValue(col);
    else if (label.startsWith("county")) result.county = inputValue(col);
    else if (label.startsWith("reside in city limits")) {
      result.cityLimits = collapse(col.querySelector("input[type=radio]:checked")?.closest("label")?.textContent);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Handshake + buyer data
// ---------------------------------------------------------------------------

function announce(): void {
  const manifest = chrome.runtime.getManifest();
  window.postMessage(
    { fastBound: { extension: { installed: true, manifest: { name: manifest.name, version: manifest.version } } } },
    window.location.origin
  );
}

/** The JSON string FastBound posted, if this event is its buyer-data message; else null. */
function buyerDataJson(event: MessageEvent): string | null {
  if (event.source !== window || event.origin !== window.location.origin) return null;
  const d: unknown = event.data;
  if (!d || typeof d !== "object") return null;
  const m = d as Record<string, unknown>;
  const ours =
    m.extensionType === FastBound.EXTENSION_TYPE &&
    m.extensionVersion === FastBound.EXTENSION_VERSION &&
    m.messageType === FastBound.MSG_SEND_BUYER_DATA;
  return ours && typeof m.dataJson === "string" ? m.dataJson : null;
}

let lastStart = 0;

async function onWindowMessage(event: MessageEvent): Promise<void> {
  const dataJson = buyerDataJson(event);
  if (dataJson === null) return;

  // Guard against double clicks.
  const now = Date.now();
  if (now - lastStart < 2000) return;
  lastStart = now;

  const badFormat = (detail?: string): void =>
    UI.banner({
      level: "error",
      title: "FastBound sent background check data in an unexpected format.",
      lines: detail ? [detail] : [],
    });

  let payload: unknown;
  try {
    payload = JSON.parse(dataJson);
  } catch {
    UI.banner({ level: "error", title: "Could not read the background check data from FastBound." });
    return;
  }
  const invalid = Buyer.validatePayload(payload);
  if (invalid) {
    XRT.warn("Rejected payload:", invalid);
    badFormat(invalid);
    return;
  }

  let normalized: ReturnType<typeof Buyer.normalize>;
  try {
    normalized = Buyer.normalize(payload as Buyer.FastBoundPayload, { arn: scrapeQ20(), residence: scrapeQ10() });
  } catch (err) {
    XRT.warn("Could not normalize payload:", err instanceof Error ? err.name : "error");
    badFormat();
    return;
  }
  const { buyer, warnings } = normalized;
  if ((await Settings.load()).devMode) {
    // Dev Mode never sends the 4473's own data anywhere: reading it was the test.
    offerTestBuyers(buyer, warnings);
    return;
  }
  const name = Buyer.displayName(buyer);
  if (!buyerNameOnPage() && name) UI.pinTitle(`${name} - 4473`);
  await startJob(buyer, warnings, false);
}

const TEST_BUYER_ID = "dev-test-buyer";

/**
 * Dev Mode: the 4473's data has been read, and goes no further than this question. Say how
 * reading it went, show what a real check would have sent, and start the check with one of
 * the made-up buyers instead.
 */
function offerTestBuyers(read: BuyerRecord, parsed: Warning[]): void {
  UI.ask({
    id: TEST_BUYER_ID,
    title: "Dev Mode: this 4473's data was read and discarded.",
    lines: [
      parsed.length ? "It was read with these notes:" : "It was read without any problems.",
      ...parsed.map((w) => `• ${w.text}`),
      "Choose a test buyer to fill into NICS instead. Never submit a test buyer.",
    ],
    more: { summary: "What would have been sent to NICS", lines: Buyer.describe(read) },
    actions: [
      ...TEST_BUYERS.map((t) => ({
        label: t.label,
        onClick: () => {
          const { buyer, warnings } = Buyer.normalize(t.payload, t.scraped);
          void startJob(buyer, warnings, false, true);
        },
      })),
      { label: "Cancel" },
    ],
  });
}

const RESTART_ID = "restart-check";

/**
 * Hand the buyer to the service worker, which opens NICS. One check per 4473: if this one
 * already has a check, the service worker says so, and the user decides (or is told why not).
 */
async function startJob(buyer: BuyerRecord, warnings: Warning[], restart: boolean, test = false): Promise<void> {
  try {
    const res = await send<JobStartReply>({
      type: Msg.JOB_START,
      buyer,
      warnings,
      formUrl: window.location.origin + window.location.pathname,
      ...(restart && { restart }),
      ...(test && { test }),
    });
    if (res && !res.ok && res.code === "in-progress") {
      UI.ask({
        id: RESTART_ID,
        title: "A NICS check is in progress for this 4473.",
        lines: ["Restart the check with the current 4473 data?"],
        actions: [
          { label: "Restart the check", primary: true, onClick: () => void startJob(buyer, warnings, true, test) },
          { label: "Keep the current check" },
        ],
      });
      return;
    }
    if (res && !res.ok && res.code) {
      // Already submitted for this 4473, or too many checks at once.
      UI.banner({ level: "error", title: res.error });
      return;
    }
    if (!res || !res.ok) throw new Error(res?.error || "No response");
    UI.banner({
      level: warnings.some((w) => w.level === "manual") ? "warning" : "info",
      title: "Opening NICS. Fields will fill automatically on each step.",
      lines: warnings.map((w) => w.text),
      timeoutMs: warnings.length ? 0 : 8000,
    });
  } catch (err) {
    XRT.warn("JOB_START failed:", errorText(err));
    UI.banner({
      level: "error",
      title: XRT.extensionAlive()
        ? "Could not start the background check. Try the button again."
        : "X-Ring Tools was updated. Reload this page, then click the button again.",
    });
  }
}

// ---------------------------------------------------------------------------
// Q27 write-back
// ---------------------------------------------------------------------------

const Q27A = "Q27A_Transmitted";
const Q27B = "Q27B_NicsStateTransactionNumber";
const Q27C = "Q27C_NicsResponse";
const Q27D = "Q27D_NicsDelayedResponse";
/** The "date received" field next to each Q27.d response. */
const Q27D_DATE: Record<string, string> = {
  Proceed: "Q27D_ProceedDate",
  Denied: "Q27D_DeniedDate",
  Cancelled: "Q27D_CancelledDate",
};
const DELAYED = XRT.Q27cResponse.DELAYED;

const textField = (id: string): HTMLInputElement | HTMLTextAreaElement | null => {
  const el = document.getElementById(id);
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : null;
};
const radios = (name: string): HTMLInputElement[] => [
  ...document.querySelectorAll<HTMLInputElement>(`input[type=radio][name='${name}']`),
];
const checkedValue = (name: string): string => radios(name).find((r) => r.checked)?.value ?? "";

// --- Conflicts: a field already holds a different value ---

interface Conflict {
  label: string;
  current: string;
  value: string;
  apply: () => void;
}

const CONFLICTS_ID = "q27-conflicts";
/** Fields waiting for the user's choice, by label. All of them show in one question. */
const conflicts = new Map<string, Conflict>();
/**
 * NICS values the user turned down ("Keep current value"), by field. The service worker sends
 * the same values again with later results; the same question is not asked twice.
 */
const kept = new Map<string, string>();

/**
 * Never overwrite a Q27 value silently: show both and let the user choose, in a modal that
 * waits until they answer (this tab is usually in the background when NICS results arrive).
 * There is one such modal: a write that finds more conflicts while it is open adds them to it.
 */
function showConflicts(): void {
  const all = [...conflicts.values()];
  if (!all.length) {
    UI.unask(CONFLICTS_ID);
    return;
  }
  const settle = (c: Conflict, replace: boolean): void => {
    if (conflicts.get(c.label) !== c) return;
    conflicts.delete(c.label);
    if (replace) c.apply();
    else kept.set(c.label, c.value);
  };
  const several = all.length > 1;
  UI.ask({
    id: CONFLICTS_ID,
    title: several ? "Question 27 already has different values." : `${all[0]!.label} already has a different value.`,
    lines: several ? ["Choose for each one, or for all at once."] : [],
    items: all.map((c) => ({
      lines: [`${c.label} contains "${c.current}". NICS value: "${c.value}"`],
      actions: [
        { label: "Replace with NICS value", primary: true, onClick: () => settle(c, true) },
        { label: "Keep current value", onClick: () => settle(c, false) },
      ],
    })),
    actions: several
      ? [
          { label: "Replace all", onClick: () => all.forEach((c) => settle(c, true)) },
          { label: "Keep all", onClick: () => all.forEach((c) => settle(c, false)) },
        ]
      : [],
  });
}

function conflict(label: string, current: string, value: string, apply: () => void): Q27Outcome {
  if (kept.get(label) === value) return "kept";
  conflicts.set(label, { label, current, value, apply });
  showConflicts();
  return "pending";
}

/** The field holds the value now: a question still open about it no longer applies. */
function settled(label: string): void {
  if (conflicts.delete(label)) showConflicts();
}

// --- Field writers ---

/** Fill a text field. If it already holds a different value, ask instead of writing. */
function fillText(id: string, value: string, label: string): Q27Outcome {
  const el = textField(id);
  if (!el) return "missing";
  const current = el.value.trim();
  if (current === value) {
    settled(label);
    return "unchanged";
  }
  const write = (): void => {
    const target = textField(id);
    if (!target) return;
    // The way a user would, so jQuery/datetimepicker/dirty-tracking see it.
    Input.type(target, value);
    UI.highlight(target);
  };
  if (current) return conflict(label, current, value, write);
  write();
  return "written";
}

/**
 * Choose a radio. If another one in the group is chosen, ask instead (unless `force`: the
 * user has just made that choice). `after` runs once the radio is chosen, now or later.
 */
function fillRadio(name: string, value: string, label: string, force = false, after?: () => void): Q27Outcome {
  const find = (): HTMLInputElement | undefined => radios(name).find((r) => r.value === value);
  const target = find();
  if (!target) return "missing";
  if (target.checked) {
    settled(label);
    return "unchanged";
  }
  const write = (): void => {
    const radio = find();
    if (!radio || radio.disabled) return;
    radio.click(); // runs FastBound's Q27/Q36 state logic
    UI.highlight(radio.closest("label") || radio);
    after?.();
  };
  const current = checkedValue(name);
  if (current && !force) return conflict(label, current, value, write);
  if (target.disabled) return "missing";
  settled(label);
  write();
  return "written";
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Q27.d: the response received after a Delayed, and the date it was received. FastBound only
 * enables these once Q27.c says Delayed, so give its handlers a moment first.
 */
async function fillQ27d(response: string, received: string | undefined): Promise<Q27Outcome> {
  const find = (): HTMLInputElement | undefined => radios(Q27D).find((r) => r.value === response);
  for (let n = 0; n < 10 && find()?.disabled; n++) await sleep(100);
  return fillRadio(Q27D, response, "Q27.d", false, () => {
    // The date goes in only when the field is empty: a date someone entered is left alone.
    const date = textField(Q27D_DATE[response] || "");
    if (!date || date.disabled || date.value || !received) return;
    Input.type(date, received);
    UI.highlight(date);
  });
}

/**
 * Write what `msg` carries. "initial": the response is Q27.c. "delay": Q27.c is Delayed and
 * the response goes in Q27.d.
 */
async function applyQ27(msg: Q27WriteMsg, mode: "initial" | "delay", force: boolean): Promise<Q27Results> {
  const results: Q27Results = {};
  if (msg.date) results.q27a = fillText(Q27A, msg.date, "Q27.a");
  if (msg.ntn) results.q27b = fillText(Q27B, msg.ntn, "Q27.b");
  if (!msg.response) return results;
  if (mode === "initial") {
    results.q27c = fillRadio(Q27C, msg.response, "Q27.c", force);
    return results;
  }
  const response = msg.response;
  let later = false; // Q27.c is waiting for the user: Q27.d follows if they replace it
  results.q27c = fillRadio(Q27C, DELAYED, "Q27.c", force, () => {
    if (later) void fillQ27d(response, msg.received);
  });
  if (results.q27c === "pending") {
    later = true;
    results.q27d = "pending";
  } else if (results.q27c === "written" || results.q27c === "unchanged") {
    results.q27d = await fillQ27d(response, msg.received);
  }
  return results;
}

/** Tell the user, on this tab, what was done with the values. */
function report(results: Q27Results): void {
  const fields = (outcome: Q27Outcome): string[] =>
    Object.entries(results).filter(([, v]) => v === outcome).map(([k]) => k.replace("q27", "Q27."));
  const written = fields("written");
  const pending = fields("pending");
  const missing = fields("missing");
  if (!written.length && !pending.length && !missing.length) return;

  let title = "NICS results not written.";
  if (written.length) title = `Filled ${written.join(", ")} from NICS. Review and click Save.`;
  else if (pending.length) title = "NICS results arrived. Choose which values to keep.";
  UI.banner({
    level: pending.length || missing.length ? "warning" : "success",
    title,
    lines: [
      ...missing.map((q) => `${q}: field not found or not available`),
      ...pending.map((q) => `${q}: already has a different value`),
    ],
  });
}

/** Tell the service worker how the user answered a question about a held result. */
function answer(msg: Q27WriteMsg, accepted: boolean): void {
  if (!msg.resultId) return;
  void send<Reply>({ type: Msg.RESULT_SETTLED, resultId: msg.resultId, accepted }).catch(() => {});
}

const describe = (msg: Q27WriteMsg): string =>
  `${msg.response || "A result"}${msg.name ? ` for ${msg.name}` : ""}${msg.ntn ? ` (NTN ${msg.ntn})` : ""}`;

/**
 * Put the values where they belong. A response that came from the check's own result page is
 * the initial one (Q27.c). One from Check NTN Status may be the initial response or one
 * received after a Delayed, and nothing is assumed:
 *  - Q27.a, b and c all filled and Q27.c says Delayed: it goes in Q27.d.
 *  - All filled and Q27.c already says this response: nothing more to decide.
 *  - Anything else: the user says which it is. If Q27.c holds some other response (which
 *    should not happen), the question says so.
 * What Q27 holds only counts when it is about this check: with another NTN in Q27.b (a re-run)
 * the user is asked, and each value that differs then gets its Replace/Keep question.
 */
async function placeQ27(msg: Q27WriteMsg): Promise<Q27WriteReply> {
  const response = msg.response;
  if (msg.place !== "ask" || !response || response === DELAYED) {
    const results = await applyQ27(msg, "initial", false);
    report(results);
    return { ok: true, results };
  }

  const c = checkedValue(Q27C);
  const ntnHere = textField(Q27B)?.value.trim() || "";
  const otherCheck = !!msg.ntn && !!ntnHere && ntnHere.toUpperCase() !== msg.ntn.toUpperCase();
  const filled = !!textField(Q27A)?.value.trim() && !!ntnHere && !!c;
  if (filled && !otherCheck && (c === DELAYED || c === response)) {
    const results = await applyQ27(msg, c === DELAYED ? "delay" : "initial", false);
    report(results);
    return { ok: true, results };
  }

  const odd = !otherCheck && !!c && c !== DELAYED && c !== response;
  const go = (mode: "initial" | "delay") => (): void => {
    // The user has just said where it goes: with the warning shown, that covers Q27.c too.
    void applyQ27(msg, mode, odd).then((results) => {
      report(results);
      answer(msg, true);
    });
  };
  UI.ask({
    id: `place-${msg.ntn || ""}`,
    title: odd ? `Q27.c already says ${c}, but NICS now reports ${describe(msg)}.` : `NICS reports ${describe(msg)}.`,
    lines: [
      ...(odd ? ["This should not happen. Check the 4473 and NICS before choosing; your choice replaces Q27.c."] : []),
      ...(otherCheck ? [`Q27.b holds a different NTN ("${ntnHere}"), so question 27 may be from an earlier check.`] : []),
      "Is this the initial response, or a response received after a status of Delayed?",
    ],
    actions: [
      { label: "Initial response (27.c)", primary: !odd, onClick: go("initial") },
      { label: "Response after a delay (27.d)", onClick: go("delay") },
      { label: "Cancel", onClick: () => answer(msg, false) },
    ],
  });
  return { ok: true, results: {}, asking: true };
}

/**
 * A write from the service worker. One addressed to a 4473 (`formUrl`) is only taken by that
 * 4473. One that is not (a result read from Check NTN Status, with no check on record here)
 * is taken if Q27.b holds its NTN, or, once the user confirms, if the buyer's name matches.
 */
async function writeQ27(msg: Q27WriteMsg): Promise<Q27WriteReply> {
  if (msg.formUrl) {
    const here = (window.location.origin + window.location.pathname).toLowerCase();
    if (msg.formUrl.toLowerCase() !== here) {
      return { ok: false, code: "wrong-form", error: "This tab is not the 4473 the background check came from." };
    }
    return placeQ27(msg);
  }

  const ntnHere = textField(Q27B)?.value.trim() || "";
  if (msg.ntn && ntnHere.toUpperCase() === msg.ntn.toUpperCase()) return placeQ27(msg);
  if (!NicsStatus.sameSubject(msg.name, buyerNameOnPage())) {
    return { ok: false, code: "no-match", error: "This result is not for this 4473." };
  }
  // Both sides in full, so the user can tell without going back to NICS.
  const dateHere = textField(Q27A)?.value.trim() || "";
  const onNics = [
    `name ${msg.name || "not shown"}`,
    `NTN ${msg.ntn || "not shown"}`,
    ...(msg.date ? [`submitted ${msg.date}`] : []),
    `response ${msg.response || "not shown"}`,
  ];
  const onForm = [`name ${buyerNameOnPage()}`, `Q27.a ${dateHere || "empty"}`, `Q27.b ${ntnHere || "empty"}`];
  UI.ask({
    id: `match-${msg.ntn || ""}`,
    title: "A NICS result is waiting for its 4473.",
    lines: [
      `On NICS: ${onNics.join("; ")}.`,
      `On this 4473: ${onForm.join("; ")}.`,
      ntnHere ? `Q27.b on this 4473 has a different NTN ("${ntnHere}").` : "Q27.b on this 4473 is empty, so only the name could be compared.",
      "Is this result for this 4473?",
    ],
    actions: [
      {
        label: "Yes, use it here",
        primary: true,
        onClick: () =>
          void placeQ27(msg).then((reply) => {
            if (reply.ok && !reply.asking) answer(msg, true);
          }),
      },
      { label: "No, not this 4473", onClick: () => answer(msg, false) },
    ],
  });
  return { ok: true, results: {}, asking: true };
}

chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !msg || (msg as { type?: unknown }).type !== Msg.Q27_WRITE) return false;
  writeQ27(msg as Q27WriteMsg).then(sendResponse, (err: unknown) => {
    XRT.warn("Q27 write failed:", errorText(err));
    sendResponse({ ok: false, error: "Could not write to the 4473." } satisfies Q27WriteReply);
  });
  return true; // async response
});

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

/** Buyer name from the 4473's contact link (".../Contacts/Edit/<id>?form4473Id=..."). */
function buyerNameOnPage(): string {
  return collapse(document.querySelector("a[href*='/Contacts/Edit/'][href*='form4473Id=']")?.textContent);
}

/** Tab title "<name> - 4473" once the name is on the page. */
function titleTab(): void {
  const apply = (): boolean => {
    const name = buyerNameOnPage();
    if (name) UI.pinTitle(`${name} - 4473`);
    return !!name;
  };
  if (apply()) return;
  const mo = new MutationObserver(() => {
    if (apply()) mo.disconnect();
  });
  mo.observe(document.body, { childList: true, subtree: true });
  setTimeout(() => mo.disconnect(), 30000);
}

window.addEventListener("message", (event) => void onWindowMessage(event));
announce();
titleTab();
// Values and results that arrived while this 4473 was closed (or signed out) are sent now.
void send<Reply>({ type: Msg.FORM_READY, formUrl: window.location.origin + window.location.pathname }).catch(() => {});
void Settings.load().then((s) => UI.devModeStrip(s.devMode));
Settings.onChange((s) => UI.devModeStrip(s.devMode));
