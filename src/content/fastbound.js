/**
 * FastBound 4473 Edit page content script.
 *
 * 1. Handshake: announce the extension so the page enables its "NICS Web" button.
 * 2. Receive the buyer payload the page posts on click, add Q10/Q20 from the DOM,
 *    normalize, and hand it to the service worker (which opens NICS).
 * 3. Write NICS results back into Q27.a/b/c when the service worker sends them.
 *
 * Depends on (loaded first via manifest): shared/xrt.js, shared/buyer.js, shared/ui.js
 */
(function () {
  "use strict";

  const { Msg, FastBound, Buyer, UI } = XRT;

  // ---------------------------------------------------------------------------
  // DOM helpers
  // ---------------------------------------------------------------------------

  /** Text of an element's own text nodes (not its children), whitespace-collapsed. */
  function ownText(el) {
    let s = "";
    for (const n of el.childNodes) if (n.nodeType === Node.TEXT_NODE) s += n.textContent;
    return s.replace(/\s+/g, " ").trim();
  }

  /** First element under root whose own text starts with `prefix` (e.g. "20."). */
  function findByLeadingText(root, prefix) {
    if (!root) return null;
    for (const el of root.querySelectorAll("div")) {
      if (ownText(el).startsWith(prefix)) return el;
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Scrape values that FastBound does not include in its payload
  // ---------------------------------------------------------------------------

  /** Q20: U.S.-issued alien or admission number. Disabled input with no id. */
  function scrapeQ20() {
    const section = document.getElementById("sectionB-body");
    const col = findByLeadingText(section, "20.");
    const input = col && col.querySelector("input.form-control");
    return input ? input.value.trim() : "";
  }

  /**
   * Q10: residence address. Layout: a .form-group with a "10. …" heading row, then a row of
   * columns each holding a label text node and an input (or the city-limits radios).
   */
  function scrapeQ10() {
    const result = { street: "", city: "", cityLimits: "", state: "", zip: "", county: "" };
    const section = document.getElementById("sectionB-body");
    const heading = findByLeadingText(section, "10.");
    const group = heading && heading.closest(".form-group");
    if (!group) return result;

    for (const col of group.querySelectorAll(".row > [class*='col-']")) {
      if (col === heading) continue;
      const label = (ownText(col) || (col.firstElementChild ? col.firstElementChild.textContent : ""))
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
      const input = col.querySelector("input.form-control");

      if (label.startsWith("number and street")) result.street = input ? input.value.trim() : "";
      else if (label === "city") result.city = input ? input.value.trim() : "";
      else if (label === "state") result.state = input ? input.value.trim() : "";
      else if (label.startsWith("zip")) result.zip = input ? input.value.trim() : "";
      else if (label.startsWith("county")) result.county = input ? input.value.trim() : "";
      else if (label.startsWith("reside in city limits")) {
        const checked = col.querySelector("input[type=radio]:checked");
        const lbl = checked && checked.closest("label");
        result.cityLimits = lbl ? lbl.textContent.replace(/\s+/g, " ").trim() : "";
      }
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // Handshake + buyer data
  // ---------------------------------------------------------------------------

  function announce() {
    const manifest = chrome.runtime.getManifest();
    window.postMessage(
      { fastBound: { extension: { installed: true, manifest: { name: manifest.name, version: manifest.version } } } },
      window.location.origin
    );
  }

  function isBuyerDataMessage(event) {
    if (event.source !== window || event.origin !== window.location.origin) return false;
    const d = event.data;
    return (
      d &&
      typeof d === "object" &&
      d.extensionType === FastBound.EXTENSION_TYPE &&
      d.extensionVersion === FastBound.EXTENSION_VERSION &&
      d.messageType === FastBound.MSG_SEND_BUYER_DATA &&
      typeof d.dataJson === "string"
    );
  }

  let lastStart = 0;

  async function onWindowMessage(event) {
    if (!isBuyerDataMessage(event)) return;

    // Guard against double clicks.
    const now = Date.now();
    if (now - lastStart < 2000) return;
    lastStart = now;

    let payload;
    try {
      payload = JSON.parse(event.data.dataJson);
    } catch {
      UI.banner({ level: "error", title: "Could not read the background check data from FastBound." });
      return;
    }
    const invalid = Buyer.validatePayload(payload);
    if (invalid) {
      XRT.warn("Rejected payload:", invalid);
      UI.banner({ level: "error", title: "FastBound sent background check data in an unexpected format.", lines: [invalid] });
      return;
    }

    const { buyer, warnings } = Buyer.normalize(payload, { arn: scrapeQ20(), residence: scrapeQ10() });

    try {
      const res = await chrome.runtime.sendMessage({
        type: Msg.JOB_START,
        buyer,
        warnings,
        formUrl: window.location.origin + window.location.pathname,
      });
      if (!res || !res.ok) throw new Error((res && res.error) || "No response");
      UI.banner({
        level: warnings.length ? "warning" : "info",
        title: "Opening NICS. Fields will fill automatically on each step.",
        lines: warnings,
        timeoutMs: warnings.length ? 0 : 8000,
      });
    } catch (err) {
      XRT.warn("JOB_START failed:", err && err.message);
      UI.banner({ level: "error", title: "Could not start the background check. Try the button again." });
    }
  }

  // ---------------------------------------------------------------------------
  // Q27 write-back
  // ---------------------------------------------------------------------------

  function nativeSetValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
  }

  /** Set a text/date field the way a user would, so jQuery/datetimepicker/dirty-tracking see it. */
  function typeInto(el, value) {
    el.focus();
    nativeSetValue(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.blur();
    el.dispatchEvent(new FocusEvent("blur"));
  }

  /**
   * Fill a text field unless it already holds a different value the user hasn't agreed to replace.
   * @returns {"written"|"unchanged"|"declined"|"missing"}
   */
  function fillText(el, value, label) {
    if (!el) return "missing";
    const current = el.value.trim();
    if (current === value) return "unchanged";
    if (current && !window.confirm(`X-Ring Tools: ${label} already contains "${current}".\n\nReplace it with "${value}" from NICS?`)) {
      return "declined";
    }
    typeInto(el, value);
    UI.highlight(el);
    return "written";
  }

  function fillQ27c(response) {
    const radios = document.querySelectorAll("input[type=radio][name='Q27C_NicsResponse']");
    if (!radios.length) return "missing";
    const target = [...radios].find((r) => r.value === response);
    if (!target) return "missing";
    if (target.checked) return "unchanged";
    const current = [...radios].find((r) => r.checked);
    if (current && !window.confirm(`X-Ring Tools: Q27.c is already "${current.value}".\n\nChange it to "${response}" from NICS?`)) {
      return "declined";
    }
    target.click(); // runs FastBound's Q27/Q36 state logic
    UI.highlight(target.closest("label") || target);
    return "written";
  }

  /** @param {{formUrl: string, date?: string, ntn?: string, response?: string}} msg */
  function writeQ27(msg) {
    const here = (window.location.origin + window.location.pathname).toLowerCase();
    if (!msg.formUrl || msg.formUrl.toLowerCase() !== here) {
      return { ok: false, error: "This tab is not the 4473 the background check came from." };
    }

    const results = {};
    if (msg.date) results.q27a = fillText(document.getElementById("Q27A_Transmitted"), msg.date, "Q27.a");
    if (msg.ntn) results.q27b = fillText(document.getElementById("Q27B_NicsStateTransactionNumber"), msg.ntn, "Q27.b");
    if (msg.response) results.q27c = fillQ27c(msg.response);

    const written = Object.entries(results).filter(([, v]) => v === "written").map(([k]) => k.replace("q27", "Q27."));
    const problems = Object.entries(results)
      .filter(([, v]) => v === "missing" || v === "declined")
      .map(([k, v]) => `${k.replace("q27", "Q27.")}: ${v === "missing" ? "field not found" : "left unchanged"}`);

    if (written.length || problems.length) {
      UI.banner({
        level: problems.length ? "warning" : "success",
        title: written.length ? `Filled ${written.join(", ")} from NICS. Review and click Save.` : "NICS results not written.",
        lines: problems,
      });
    }
    return { ok: true, results };
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || !msg || msg.type !== Msg.Q27_WRITE) return false;
    sendResponse(writeQ27(msg));
    return false;
  });

  // ---------------------------------------------------------------------------
  // Init
  // ---------------------------------------------------------------------------

  window.addEventListener("message", onWindowMessage);
  announce();
})();
