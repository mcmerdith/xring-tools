/**
 * Popup: status of the active background check + feature-flag settings.
 *
 * The popup only ever receives the buyer's name and the job's progress, never the buyer record.
 */
import { Msg, STEP_TITLE, type Step } from "../shared/xrt.ts";
import * as Settings from "../shared/settings.ts";
import * as FlagList from "../shared/flag-list.ts";
import { send } from "../shared/messaging.ts";
import type { JobGetReply, PopupJobView, Progress } from "../shared/types.ts";

const $ = (id: string): HTMLElement => document.getElementById(id)!;

const STEPS = Object.keys(STEP_TITLE) as Step[]; // in order

let job: PopupJobView | null = null;

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

/** @returns the text to show and a CSS class for its tone */
function describeProgress(p: Progress | null, status: string): [text: string, cls: string] {
  if (!p) return ["Waiting for the search form (sign in, then start the E-Check)", ""];
  if (p.step === "result") {
    if (p.state === "wait") return ["Submitted (New). Click Retrieve Status in NICS.", "state-warn"];
    if (p.state === "final") return [`Result: ${status || "final"}`, "state-ok"];
    return [`Status: ${status || "submitted"}. Waiting for a final status.`, ""];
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

function render(): void {
  $("idle").hidden = !!job;
  $("active").hidden = !job;
  if (!job) return;

  $("buyer").textContent = job.buyerName || "(no name)";

  const [text, cls] = describeProgress(job.progress, job.status);
  const step = $("step");
  step.textContent = text;
  step.className = `value ${cls}`;

  $("ntn-row").hidden = !job.ntn;
  $("ntn").textContent = job.ntn || "";

  for (const k of ["a", "b", "c"] as const) $(`q27${k}`).classList.toggle("done", job.written[k]);

  const mins = Math.max(0, Math.round((job.expiresAt - Date.now()) / 60000));
  $("expires").textContent = `in ${mins} min`;

  const warn = job.warnings.filter((w) => w.level === "manual");
  const box = $("warnings");
  box.hidden = !warn.length;
  box.replaceChildren(
    ...warn.map((w) => {
      const d = document.createElement("div");
      d.textContent = w.text;
      return d;
    })
  );
}

async function refresh(): Promise<void> {
  try {
    const reply = await send<JobGetReply<PopupJobView>>({ type: Msg.JOB_GET });
    job = reply && reply.ok ? reply.job : null;
  } catch {
    job = null;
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

function wireButtons(): void {
  $("go-nics").addEventListener("click", () => {
    if (job && job.nicsTabId !== null) void focusTab(job.nicsTabId);
  });
  $("go-4473").addEventListener("click", () => {
    if (job) void focusTab(job.sourceTabId);
  });

  // Two clicks to cancel (no confirm() dialogs in the popup).
  const cancel = $("cancel");
  let armed: ReturnType<typeof setTimeout> | null = null;
  const disarm = (): void => {
    if (armed) clearTimeout(armed);
    armed = null;
    cancel.classList.remove("armed");
    cancel.textContent = "Cancel check";
  };
  cancel.addEventListener("click", async () => {
    if (!armed) {
      cancel.classList.add("armed");
      cancel.textContent = "Click to confirm";
      armed = setTimeout(disarm, 3000);
      return;
    }
    disarm();
    await send({ type: Msg.JOB_CLEAR }).catch(() => {});
    await refresh();
  });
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

$("version").textContent = `v${chrome.runtime.getManifest().version}`;
wireButtons();
void renderFlags();
Settings.onChange(showDevMode);
void refresh();

// Live updates while the popup is open.
chrome.storage.onChanged.addListener((_changes, area) => {
  if (area === "session") void refresh();
});
setInterval(render, 30000); // expiry countdown
