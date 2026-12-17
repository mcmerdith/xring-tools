/**
 * Popup: status of the active background check + feature-flag settings.
 *
 * Buyer data is fetched from the service worker on open and only shown; nothing is stored here.
 */
(function () {
  "use strict";

  const { Msg, Buyer, Settings } = XRT;
  const $ = (id) => document.getElementById(id);

  const STEP_TITLE = {
    subject: "Subject Data",
    race: "Race and Ethnicity",
    addinfo: "Additional Info",
    verify: "Verify",
  };
  const STEP_NO = { subject: 1, race: 2, addinfo: 3, verify: 4 };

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
    const title = `${STEP_NO[p.step] || "?"}/4 ${STEP_TITLE[p.step] || p.step}`;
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

    $("buyer").textContent = Buyer.displayName(job.buyer) || "(no name)";

    const [text, cls] = describeProgress(job.progress, job.status);
    const step = $("step");
    step.textContent = text;
    step.className = `value ${cls}`;

    $("ntn-row").hidden = !job.ntn;
    $("ntn").textContent = job.ntn || "";

    for (const k of ["a", "b", "c"]) $(`q27${k}`).classList.toggle("done", !!(job.written && job.written[k]));

    const mins = Math.max(0, Math.round((job.expiresAt - Date.now()) / 60000));
    $("expires").textContent = `in ${mins} min`;

    const warn = (job.warnings || []).filter((w) => !Buyer.isInfoWarning(w));
    const box = $("warnings");
    box.hidden = !warn.length;
    box.replaceChildren(
      ...warn.map((w) => {
        const d = document.createElement("div");
        d.textContent = w;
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

  async function renderFlags() {
    const current = await Settings.load();
    const host = $("flags");
    host.replaceChildren(
      ...Settings.FLAGS.map((f) => {
        const label = document.createElement("label");
        label.className = "flag";
        const box = document.createElement("input");
        box.type = "checkbox";
        box.checked = !!current[f.key];
        box.addEventListener("change", () => Settings.save({ [f.key]: box.checked }));
        const name = document.createElement("span");
        name.className = "name";
        name.textContent = f.label;
        const help = document.createElement("span");
        help.className = "help";
        help.textContent = f.help;
        label.append(box, name, help);
        return label;
      })
    );
  }

  // ---------------------------------------------------------------------------

  $("version").textContent = `v${chrome.runtime.getManifest().version}`;
  wireButtons();
  renderFlags();
  refresh();

  // Live updates while the popup is open.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "session") refresh();
  });
  setInterval(render, 30000); // expiry countdown
})();
