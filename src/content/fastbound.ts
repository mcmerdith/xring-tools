/**
 * FastBound 4473 Edit page content script.
 *
 * 1. Handshake: announce the extension so the page enables its "NICS Web" button.
 * 2. Receive the buyer payload the page posts on click, add Q10/Q20 from the DOM,
 *    normalize, and hand it to the service worker (which opens NICS).
 * 3. Write NICS results back into Q27.a/b/c when the service worker sends them.
 */
import * as XRT from "../shared/xrt.ts";
import * as Buyer from "../shared/buyer.ts";
import * as Settings from "../shared/settings.ts";
import * as UI from "../shared/ui.ts";
import * as Input from "../shared/input.ts";
import { send, errorText } from "../shared/messaging.ts";
import type {
  BuyerRecord,
  JobStartReply,
  Q27Outcome,
  Q27Results,
  Q27WriteMsg,
  Q27WriteReply,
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
  const name = Buyer.displayName(buyer);
  if (!buyerNameOnPage() && name) UI.pinTitle(`${name} - 4473`);
  await startJob(buyer, warnings, false);
}

const RESTART_ID = "restart-check";

/**
 * Hand the buyer to the service worker, which opens NICS. One check per 4473: if this one
 * already has a check, the service worker says so, and the user decides (or is told why not).
 */
async function startJob(buyer: BuyerRecord, warnings: Warning[], restart: boolean): Promise<void> {
  try {
    const res = await send<JobStartReply>({
      type: Msg.JOB_START,
      buyer,
      warnings,
      formUrl: window.location.origin + window.location.pathname,
      ...(restart && { restart }),
    });
    if (res && !res.ok && res.code === "in-progress") {
      UI.ask({
        id: RESTART_ID,
        title: "A NICS check is in progress for this 4473.",
        lines: ["Restart the check with the current 4473 data?"],
        actions: [
          { label: "Restart the check", primary: true, onClick: () => void startJob(buyer, warnings, true) },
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

/**
 * A Q27 field already holds a different value: never overwrite it silently. Show both values
 * in a modal and let the user choose. The question waits there until they answer (this tab
 * is usually in the background when NICS results arrive).
 */
function askReplace(label: string, current: string, value: string, replace: () => void): void {
  UI.ask({
    id: label,
    title: `${label} already contains "${current}".`,
    lines: [`NICS value: "${value}"`],
    actions: [
      { label: "Replace with NICS value", primary: true, onClick: replace },
      { label: "Keep current value", onClick: () => kept.set(label, value) },
    ],
  });
}

/**
 * NICS values the user turned down ("Keep current value"), by field. The service worker sends
 * the same values again with later results; the same question is not asked twice.
 */
const kept = new Map<string, string>();

/** Fill a text field. If it already holds a different value, ask instead of writing. */
function fillText(id: string, value: string, label: string): Q27Outcome {
  const find = (): HTMLInputElement | HTMLTextAreaElement | null => {
    const el = document.getElementById(id);
    return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : null;
  };
  const el = find();
  if (!el) return "missing";
  const current = el.value.trim();
  if (current === value) return "unchanged";
  if (current && kept.get(label) === value) return "kept";
  const write = (): void => {
    const target = find();
    if (!target) return;
    // The way a user would, so jQuery/datetimepicker/dirty-tracking see it.
    Input.type(target, value);
    UI.highlight(target);
  };
  if (current) {
    askReplace(label, current, value, write);
    return "pending";
  }
  write();
  return "written";
}

function fillQ27c(response: string): Q27Outcome {
  const radios = (): HTMLInputElement[] => [
    ...document.querySelectorAll<HTMLInputElement>("input[type=radio][name='Q27C_NicsResponse']"),
  ];
  const target = radios().find((r) => r.value === response);
  if (!target) return "missing";
  if (target.checked) return "unchanged";
  const write = (): void => {
    const radio = radios().find((r) => r.value === response);
    if (!radio) return;
    radio.click(); // runs FastBound's Q27/Q36 state logic
    UI.highlight(radio.closest("label") || radio);
  };
  const current = radios().find((r) => r.checked);
  if (current && kept.get("Q27.c") === response) return "kept";
  if (current) {
    askReplace("Q27.c", current.value, response, write);
    return "pending";
  }
  write();
  return "written";
}

function writeQ27(msg: Q27WriteMsg): Q27WriteReply {
  const here = (window.location.origin + window.location.pathname).toLowerCase();
  if (!msg.formUrl || msg.formUrl.toLowerCase() !== here) {
    return { ok: false, code: "wrong-form", error: "This tab is not the 4473 the background check came from." };
  }

  const results: Q27Results = {};
  if (msg.date) results.q27a = fillText("Q27A_Transmitted", msg.date, "Q27.a");
  if (msg.ntn) results.q27b = fillText("Q27B_NicsStateTransactionNumber", msg.ntn, "Q27.b");
  if (msg.response) results.q27c = fillQ27c(msg.response);

  const fields = (outcome: Q27Outcome): string[] =>
    Object.entries(results).filter(([, v]) => v === outcome).map(([k]) => k.replace("q27", "Q27."));
  const written = fields("written");
  const pending = fields("pending");
  const missing = fields("missing");

  if (written.length || pending.length || missing.length) {
    let title = "NICS results not written.";
    if (written.length) title = `Filled ${written.join(", ")} from NICS. Review and click Save.`;
    else if (pending.length) title = "NICS results arrived. Choose which values to keep.";
    UI.banner({
      level: pending.length || missing.length ? "warning" : "success",
      title,
      lines: [
        ...missing.map((q) => `${q}: field not found`),
        ...pending.map((q) => `${q}: already has a different value`),
      ],
    });
  }
  return { ok: true, results };
}

chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !msg || (msg as { type?: unknown }).type !== Msg.Q27_WRITE) return false;
  sendResponse(writeQ27(msg as Q27WriteMsg));
  return false;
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
void Settings.load().then((s) => UI.devModeStrip(s.devMode));
Settings.onChange((s) => UI.devModeStrip(s.devMode));
