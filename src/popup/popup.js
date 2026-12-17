/**
 * Popup: status of the active background check + feature-flag settings.
 *
 * The popup only ever receives the buyer's name and the job's progress, never the buyer record.
 */
(function () {
  "use strict";

  const { Msg, Settings, FlagList, STEP_TITLE } = XRT;
  const $ = (id) => document.getElementById(id);

  const STEPS = Object.keys(STEP_TITLE); // in order

  let job = null;

  // ---------------------------------------------------------------------------
  // Status
  // ---------------------------------------------------------------------------

  /** @returns {[text: string, cls: string]} */
  function describeProgress(p, status) {
    if (!p) return ["Waiting for the search form (sign in, then start the E-Check)", ""];
    if (p.step === "result") {
      if (p.state === "wait") return ["Submitted (New). Click Retrieve Status in NICS.", "state-warn"];
      if (p.state === "final") return [`Result: ${status || "final"}`, "state-ok"];
      return [`Status: ${status || "submitted"}. Waiting for a final status.`, ""];
    }
    const title = `${STEPS.indexOf(p.step) + 1 || "?"}/${STEPS.length} ${STEP_TITLE[p.step] || p.step}`;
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

  function render() {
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

    for (const k of ["a", "b", "c"]) $(`q27${k}`).classList.toggle("done", !!(job.written && job.written[k]));

    const mins = Math.max(0, Math.round((job.expiresAt - Date.now()) / 60000));
    $("expires").textContent = `in ${mins} min`;

    const warn = (job.warnings || []).filter((w) => w.level === "manual");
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

  async function refresh() {
    try {
      const reply = await chrome.runtime.sendMessage({ type: Msg.JOB_GET });
      job = reply && reply.ok ? reply.job : null;
    } catch {
      job = null;
    }
    render();
  }

  async function focusTab(tabId) {
    try {
      const tab = await chrome.tabs.update(tabId, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      window.close();
    } catch {
      // Tab is gone.
    }
  }

  function wireButtons() {
    $("go-nics").addEventListener("click", () => job && job.nicsTabId != null && focusTab(job.nicsTabId));
    $("go-4473").addEventListener("click", () => job && focusTab(job.sourceTabId));

    // Two clicks to cancel (no confirm() dialogs in the popup).
    const cancel = $("cancel");
    let armed = null;
    cancel.addEventListener("click", async () => {
      if (!armed) {
        cancel.classList.add("armed");
        cancel.textContent = "Click to confirm";
        armed = setTimeout(() => {
          armed = null;
          cancel.classList.remove("armed");
          cancel.textContent = "Cancel check";
        }, 3000);
        return;
      }
      clearTimeout(armed);
      armed = null;
      cancel.classList.remove("armed");
      cancel.textContent = "Cancel check";
      await chrome.runtime.sendMessage({ type: Msg.JOB_CLEAR }).catch(() => {});
      await refresh();
    });
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------

  function showDevMode(s) {
    $("devmode").hidden = !s.devMode;
  }

  /** Only the everyday flags; the rest live on the options page. */
  async function renderFlags() {
    showDevMode(await FlagList.render($("flags"), "popup"));
  }

  // ---------------------------------------------------------------------------

  $("version").textContent = `v${chrome.runtime.getManifest().version}`;
  wireButtons();
  renderFlags();
  Settings.onChange(showDevMode);
  refresh();

  // Live updates while the popup is open.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "session") refresh();
  });
  setInterval(render, 30000); // expiry countdown
})();
