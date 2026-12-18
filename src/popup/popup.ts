/**
 * Popup: the active background checks + feature-flag settings.
 *
 * The popup only ever receives buyers' names, each job's progress and the results waiting
 * for a 4473, never a buyer record.
 */
import { Msg, STEP_TITLE, type Step } from "../shared/xrt.ts";
import * as Settings from "../shared/settings.ts";
import * as FlagList from "../shared/flag-list.ts";
import { send } from "../shared/messaging.ts";
import type { JobListReply, Message, PopupJobView, PopupResultView, Reply } from "../shared/types.ts";

const $ = (id: string): HTMLElement => document.getElementById(id)!;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const STEPS = Object.keys(STEP_TITLE) as Step[]; // in order

let jobs: PopupJobView[] = [];
/** Final responses waiting for their 4473 to be opened. */
let results: PopupResultView[] = [];
/** The tab the popup was opened over. */
let currentTabId: number | undefined;
/** The button waiting for its confirming click: the id of its job or held result. */
let armedId: string | null = null;
let armedTimer: ReturnType<typeof setTimeout> | undefined;

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

/** Not yet with a NICS tab (never was, or its tab closed before the search was submitted). */
const isWaiting = (job: PopupJobView): boolean => job.nicsTabId === null && !job.submitted;

/** @returns the text to show and a CSS class for its tone */
function describeProgress(job: PopupJobView): [text: string, cls: string] {
  const p = job.progress;
  if (isWaiting(job)) return ["Waiting for a NICS tab (sign in, then start the E-Check)", "state-warn"];
  if (!p) return ["Waiting for the search form", ""];
  if (p.step === "result") {
    if (p.state === "wait") return ["Submitted. Click Retrieve Status in NICS.", "state-warn"];
    if (p.state === "final") return [`Result: ${job.status || "final"}`, "state-ok"];
    return [`Status: ${job.status || "submitted"}. Waiting for a final status.`, ""];
  }
  const index = STEPS.indexOf(p.step as Step);
  const title = `${index + 1 || "?"}/${STEPS.length} ${index >= 0 ? STEP_TITLE[p.step as Step] : p.step}`;
  switch (p.state) {
    case "filling":
      return [`${title}: filling...`, ""];
    case "filled":
      return [p.step === "verify" ? `${title}: ready, review and click Finish` : `${title}: filled`, "state-ok"];
    case "attention":
      return [`${title}: ${p.problems || "some"} field(s) need attention`, "state-warn"];
    case "error":
      return [`${title}: fill failed, complete it manually`, "state-bad"];
    default:
      return [title, ""];
  }
}

function row(label: string, value: HTMLElement): HTMLElement {
  const r = el("div", "row");
  r.append(el("span", "label", label), value);
  return r;
}

/**
 * A button for something that can't be undone (cancel a check, discard a result): two clicks,
 * the second within a few seconds. (No confirm() dialogs in the popup.)
 */
function confirmButton(id: string, label: string, message: Message): HTMLButtonElement {
  const armed = armedId === id;
  const button = el("button", armed ? "danger armed" : "danger", armed ? "Click to confirm" : label);
  button.type = "button";
  button.addEventListener("click", async () => {
    clearTimeout(armedTimer);
    if (armedId !== id) {
      armedId = id;
      armedTimer = setTimeout(() => {
        armedId = null;
        render();
      }, 3000);
      render();
      return;
    }
    armedId = null;
    await send(message).catch(() => {});
    await refresh();
  });
  return button;
}

function jobCard(job: PopupJobView): HTMLElement {
  const current = currentTabId !== undefined && (job.nicsTabId === currentTabId || job.sourceTabId === currentTabId);

  const card = el("div", current ? "job current" : "job");
  const head = el("div", "head");
  head.append(el("span", "name", job.buyerName || "(no name)"));
  if (job.test) head.append(el("span", "tag waiting", "Test buyer"));
  if (current) head.append(el("span", "tag current", "This tab"));
  else if (isWaiting(job)) head.append(el("span", "tag waiting", "Waiting"));
  card.append(head);

  const [text, cls] = describeProgress(job);
  card.append(row("NICS", el("span", `value ${cls}`, text)));
  if (job.ntn) card.append(row("NTN", el("span", "value mono", job.ntn)));

  const q27 = el("span", "value");
  for (const k of ["a", "b", "c"] as const) q27.append(el("span", job.written[k] ? "q done" : "q", k));
  card.append(row("4473 Q27", q27));

  const mins = Math.max(0, Math.round((job.expiresAt - Date.now()) / 60000));
  card.append(row("Expires", el("span", "value muted", `in ${mins} min`)));

  const manual = job.warnings.filter((w) => w.level === "manual");
  if (manual.length) {
    const box = el("div", "warnings");
    box.append(...manual.map((w) => el("div", "", w.text)));
    card.append(box);
  }

  const buttons = el("div", "buttons");
  const nics = el("button", "", "NICS tab");
  nics.type = "button";
  nics.disabled = job.nicsTabId === null;
  nics.addEventListener("click", () => {
    if (job.nicsTabId !== null) void focusTab(job.nicsTabId);
  });
  const form = el("button", "", "4473 tab");
  form.type = "button";
  form.disabled = !job.hasForm; // a test buyer started from the options page has none
  form.addEventListener("click", () => {
    if (job.hasForm) void focusTab(job.sourceTabId);
  });
  buttons.append(nics, form, confirmButton(job.id, "Cancel check", { type: Msg.JOB_CLEAR, jobId: job.id }));
  card.append(buttons);
  return card;
}

/** A result that could not be written yet: its 4473 was closed, signed out, or is not known. */
function resultCard(result: PopupResultView): HTMLElement {
  const card = el("div", "job held");
  const head = el("div", "head");
  head.append(el("span", "name", result.name || "(no name)"), el("span", "tag waiting", "Result waiting"));
  card.append(head);
  card.append(row("NICS", el("span", "value state-ok", result.response)));
  if (result.ntn) card.append(row("NTN", el("span", "value mono", result.ntn)));
  card.append(
    row(
      "4473",
      el("span", "value state-warn", result.hasForm ? "Not open. It is updated when opened." : "Open the buyer's 4473 to record it.")
    )
  );

  const buttons = el("div", "buttons");
  if (result.hasForm) {
    const open = el("button", "", "Open the 4473");
    open.type = "button";
    open.addEventListener("click", async () => {
      const reply = await send<Reply>({ type: Msg.RESULT_OPEN, resultId: result.id }).catch(() => null);
      if (reply?.ok) window.close();
    });
    buttons.append(open);
  }
  // NICS shows a retrieved response once, so a discarded result is not easily had again.
  buttons.append(confirmButton(result.id, "Discard", { type: Msg.RESULT_CLEAR, resultId: result.id }));
  card.append(buttons);
  return card;
}

function render(): void {
  const any = jobs.length + results.length > 0;
  $("idle").hidden = any;
  const list = $("jobs");
  list.hidden = !any;
  list.replaceChildren(...jobs.map(jobCard), ...results.map(resultCard));
}

async function refresh(): Promise<void> {
  try {
    const reply = await send<JobListReply>({ type: Msg.JOB_LIST });
    jobs = reply && reply.ok ? reply.jobs : [];
    results = reply && reply.ok ? reply.results || [] : [];
  } catch {
    jobs = [];
    results = [];
  }
  render();
}

async function focusTab(tabId: number): Promise<void> {
  try {
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (tab?.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
    window.close();
  } catch {
    // Tab is gone.
  }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function showDevMode(s: Settings.Settings): void {
  $("devmode").hidden = !s.devMode;
}

/** Only the everyday flags; the rest live on the options page. */
async function renderFlags(): Promise<void> {
  showDevMode(await FlagList.render($("flags"), "popup"));
}

// ---------------------------------------------------------------------------

async function init(): Promise<void> {
  $("version").textContent = `v${chrome.runtime.getManifest().version}`;
  void renderFlags();
  Settings.onChange(showDevMode);

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    currentTabId = tab?.id;
  } catch {
    // Not knowing the tab only costs the "This tab" highlight.
  }
  await refresh();

  // Live updates while the popup is open.
  chrome.storage.onChanged.addListener((_changes, area) => {
    if (area === "session") void refresh();
  });
  setInterval(render, 30000); // expiry countdown
}

void init();
