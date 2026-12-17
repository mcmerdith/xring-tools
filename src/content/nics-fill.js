/**
 * NICS (Pega) input primitives. Every primitive:
 *   - re-queries its element (Pega refreshes replace DOM nodes),
 *   - replays what a user does (focus → value → input/change bubbling → real blur),
 *   - waits for Pega to go idle,
 *   - verifies the value stuck, and returns a report entry.
 *
 * Report entry: { label, status: "ok"|"unchanged"|"manual"|"failed"|"skipped", note? }
 * Notes must never contain buyer data (labels and reasons only).
 */
(function (root) {
  "use strict";

  const XRT = (root.XRT = root.XRT || {});
  const F = (XRT.NicsFill = {});

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  F.sleep = sleep;

  /** Timing knobs (ms). Tests shrink these. */
  F.config = {
    idleMin: 80, // minimum wait after a server action before checking idle (lets "busy" flip on)
    idleSettle: 150, // idle must hold this long (catches chained requests)
    idleTimeout: 20000,
    autocompleteTimeout: 6000,
    appearTimeout: 4000, // dependent fields appearing after a refresh
  };

  // ---------------------------------------------------------------------------
  // DOM helpers
  // ---------------------------------------------------------------------------

  F.$ = (sel, rootEl = document) => rootEl.querySelector(sel);
  F.$$ = (sel, rootEl = document) => [...rootEl.querySelectorAll(sel)];

  F.isVisible = function (el) {
    if (!el || !el.isConnected) return false;
    if (el.closest("[style*='display:none'], [style*='display: none']")) return false;
    return !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  };

  /** Poll until fn() returns a truthy value or timeout. */
  F.waitFor = async function (fn, { timeout = 5000, interval = 50 } = {}) {
    const end = Date.now() + timeout;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(interval);
    }
  };

  // ---------------------------------------------------------------------------
  // Pega idle detection
  // ---------------------------------------------------------------------------

  /**
   * Wait until Pega's state tracker reports idle ("none") continuously for `settle` ms.
   * Always waits at least `min` ms so a just-triggered request has time to flip to "busy".
   */
  F.waitIdle = async function ({ min = F.config.idleMin, settle = F.config.idleSettle, timeout = F.config.idleTimeout } = {}) {
    await sleep(min);
    const tracker = document.querySelector("div.document-statetracker");
    if (!tracker) {
      await sleep(400); // no tracker: best-effort fixed delay
      return true;
    }
    const end = Date.now() + timeout;
    let idleSince = null;
    for (;;) {
      const busy = tracker.getAttribute("data-state-busy-status") !== "none";
      if (busy) idleSince = null;
      else if (idleSince === null) idleSince = Date.now();
      else if (Date.now() - idleSince >= settle) return true;
      if (Date.now() > end) {
        XRT.warn("waitIdle timed out");
        return false;
      }
      await sleep(50);
    }
  };

  // ---------------------------------------------------------------------------
  // Low-level event replay
  // ---------------------------------------------------------------------------

  function nativeSetValue(el, value) {
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : el instanceof HTMLSelectElement
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
  }

  /** Focus for real; if the tab isn't focused the event doesn't fire, so dispatch one. */
  function focus(el) {
    el.focus();
    if (document.activeElement !== el) {
      el.dispatchEvent(new FocusEvent("focus"));
      el.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      return false;
    }
    return true;
  }

  /** Blur for real (required: NICS only carries values across fields after a blur). */
  function blur(el, wasReallyFocused) {
    el.blur();
    if (!wasReallyFocused || document.activeElement === el) {
      el.dispatchEvent(new FocusEvent("blur"));
      el.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    }
  }

  function fire(el, type) {
    el.dispatchEvent(new Event(type, { bubbles: true }));
  }

  function key(el, type, k) {
    el.dispatchEvent(new KeyboardEvent(type, { key: k, bubbles: true, cancelable: true }));
  }

  function mouse(el, type) {
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window, button: 0 }));
  }

  // ---------------------------------------------------------------------------
  // Primitives
  // ---------------------------------------------------------------------------

  /**
   * Does changing this element make Pega talk to the server (postValue / refresh / transform)?
   * - `data-change` on the element; a value of only dots ("." / "...") delegates that many
   *   levels up to the element holding the real action (checkbox span, RadioGroup).
   * - inside a refresh-when container (`rw` attribute, e.g. the Race list).
   * - autocomplete inputs always do.
   * Fields without any of these are client-only and can be filled back to back.
   */
  F.needsServer = function (el) {
    if (!el) return true;
    if (el.closest("[rw]")) return true;
    if (/AutoComplete/.test(el.getAttribute("data-ctl") || "")) return true;
    let node = el;
    for (let guard = 0; node && guard < 8; guard++) {
      const dc = (node.getAttribute && node.getAttribute("data-change")) || "";
      if (!dc.trim()) return false;
      const dots = /^\s*(\.+)\s*$/.exec(dc);
      if (!dots) return true; // a real action
      for (let i = 0; i < dots[1].length && node; i++) node = node.parentElement;
    }
    return true; // unresolvable delegation: be safe
  };

  /** Autocomplete hidden twin: an <input type=hidden> with the same name, if any. */
  function hiddenTwin(el) {
    const name = el.getAttribute("name");
    if (!name) return null;
    return F.$$("input[type=hidden]").find((h) => h.getAttribute("name") === name) || null;
  }

  /**
   * Shared core for text/select/code/check.
   * prepare(): validation and no-op detection → {el} or {result}
   * apply():   synchronous user-like change (no waiting)
   * verify():  did it stick?
   */
  const KINDS = {
    text: {
      prepare(sel, value, label) {
        value = String(value ?? "");
        if (!value) return { result: { label, status: "skipped", note: "no value on the 4473" } };
        const el = F.$(sel);
        if (!el) return { result: { label, status: "failed", note: "field not found" } };
        if (el.disabled) return { result: { label, status: "failed", note: "field is disabled" } };
        if (el.value === value) return { result: { label, status: "unchanged" } };
        return { el, value };
      },
      apply(el, value, opts = {}) {
        if (opts.removeDataValue) el.removeAttribute("data-value");
        const real = focus(el);
        nativeSetValue(el, value);
        fire(el, "input");
        fire(el, "change");
        blur(el, real);
      },
      verify(sel, value) {
        const el = F.$(sel);
        return !el ? "field disappeared after refresh" : el.value !== value ? "value did not stick" : null;
      },
    },
    select: {
      prepare(sel, value, label) {
        value = String(value ?? "");
        if (!value) return { result: { label, status: "skipped", note: "no value on the 4473" } };
        const el = F.$(sel);
        if (!el) return { result: { label, status: "failed", note: "field not found" } };
        if (el.disabled) return { result: { label, status: "failed", note: "field is disabled" } };
        if (![...el.options].some((o) => o.value === value)) {
          return { result: { label, status: "manual", note: "NICS has no matching option" } };
        }
        if (el.value === value) return { result: { label, status: "unchanged" } };
        return { el, value };
      },
      apply(el, value) {
        const real = focus(el);
        nativeSetValue(el, value);
        fire(el, "input");
        fire(el, "change");
        blur(el, real);
      },
      verify(sel, value) {
        const el = F.$(sel);
        return !el || el.value !== value ? "value did not stick" : null;
      },
    },
    /**
     * Code-valued autocomplete (State, POB, Country) set directly, without the search popup.
     * The autocomplete only stores the 2-letter code, so we write the code into the visible
     * input and its hidden twin (same name) when one exists, then fire the usual events.
     */
    code: {
      prepare(sel, code, label) {
        code = String(code ?? "").toUpperCase();
        if (!code) return { result: { label, status: "skipped", note: "no value on the 4473" } };
        const el = F.$(sel);
        if (!el) return { result: { label, status: "failed", note: "field not found" } };
        if (el.disabled) return { result: { label, status: "failed", note: "field is disabled" } };
        const twin = hiddenTwin(el);
        if (el.value.toUpperCase() === code && (!twin || twin.value.toUpperCase() === code)) {
          return { result: { label, status: "unchanged" } };
        }
        return { el, value: code };
      },
      apply(el, code) {
        const twin = hiddenTwin(el);
        const real = focus(el);
        nativeSetValue(el, code);
        fire(el, "input");
        if (twin) {
          nativeSetValue(twin, code);
          fire(twin, "change");
        }
        fire(el, "change");
        blur(el, real);
      },
      verify(sel, code) {
        const el = F.$(sel);
        if (!el) return "field disappeared after refresh";
        const twin = hiddenTwin(el);
        if (twin && twin.value.toUpperCase() === code) return null;
        const shown = el.value.trim().toUpperCase();
        const name = XRT.CountryCodes && XRT.CountryCodes.nameFor(code);
        return shown === code || (name && XRT.CountryCodes.norm(shown) === XRT.CountryCodes.norm(name))
          ? null
          : "value did not stick";
      },
    },
    check: {
      prepare(sel, want, label) {
        const el = F.$(sel);
        if (!el) return { result: { label, status: "failed", note: "field not found" } };
        if (el.checked === want) return { result: { label, status: "unchanged" } };
        if (el.disabled) return { result: { label, status: "failed", note: "field is disabled" } };
        return { el, value: want };
      },
      apply(el) {
        el.click(); // real click keeps Pega's checkbox/radio state in sync
      },
      verify(sel, want) {
        const el = F.$(sel);
        return !el || el.checked !== want ? "did not stay checked" : null;
      },
    },
  };

  /** Fill one field; waits for Pega only if the field triggers a server action. */
  async function one(kind, sel, value, label, opts) {
    const k = KINDS[kind];
    const p = k.prepare(sel, value, label);
    if (p.result) return p.result;
    const server = F.needsServer(p.el);
    k.apply(p.el, p.value, opts);
    // forceWait: the next action depends on Pega having fully processed this field's blur
    // (e.g. Middle Name before ticking Initial Only), even though the field itself is client-only.
    if (server || (opts && opts.forceWait)) await F.waitIdle();
    const problem = k.verify(sel, p.value);
    return problem ? { label, status: "failed", note: problem } : { label, status: "ok" };
  }

  /**
   * Text input (also dates). Leaves the field alone if it already holds the value.
   * @param {{removeDataValue?: boolean, forceWait?: boolean}} [opts]
   */
  F.text = (sel, value, label, opts) => one("text", sel, value, label, opts);
  /** <select> by option value. */
  F.select = (sel, value, label) => one("select", sel, value, label);
  /** Checkbox or radio: click only if the state differs. */
  F.check = (sel, want, label) => one("check", sel, want, label);
  /** Code-valued autocomplete set directly (no popup). */
  F.code = (sel, code, label) => one("code", sel, code, label);

  /**
   * Fill many fields at once ("stacked"):
   *   1. apply every item back to back, in the given (dependency) order, with no waits.
   *      Server actions are queued by Pega's own action sequencer and run in order;
   *      every request serializes values from the DOM, and all our values are already in
   *      the DOM before the first one goes out, so re-renders come back with our values.
   *   2. one idle wait;
   *   3. verify everything; anything that didn't stick is retried one at a time (slow path).
   *
   * Don't stack actions whose *input* depends on a previous server round trip (e.g. a field
   * that only appears or enables after another field's refresh). Do those in a later batch.
   *
   * @param {{kind: "text"|"select"|"code"|"check", sel: string, value: any, label: string, opts?: object}[]} items
   * @returns report entries in item order
   */
  F.batch = async function (items) {
    const results = new Array(items.length);

    const pending = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const k = KINDS[it.kind];
      const p = k.prepare(it.sel, it.value, it.label);
      if (p.result) {
        results[i] = p.result;
        continue;
      }
      k.apply(p.el, p.value, it.opts);
      pending.push([i, p.value]);
    }

    if (pending.length) {
      await F.waitIdle();
      for (const [i, value] of pending) {
        const it = items[i];
        if (!KINDS[it.kind].verify(it.sel, value)) {
          results[i] = { label: it.label, status: "ok" };
        } else {
          XRT.log("Batch retry:", it.label);
          results[i] = await one(it.kind, it.sel, it.value, it.label, it.opts);
        }
      }
    }
    return results;
  };

  /**
   * Pega AutoCompleteAG: type, wait for the results grid, click the matching row.
   * A row matches when its code equals one of `codes` or its description equals one of `names`.
   *
   * @param {string} sel   visible text input selector
   * @param {{type: string, codes?: string[], names?: string[]}} want
   *        type: what to type; codes/names: acceptable matches (case/space-insensitive)
   * @param {string} label
   * @returns report entry with `code` on success
   */
  F.autocomplete = async function (sel, want, label) {
    const norm = XRT.CountryCodes ? XRT.CountryCodes.norm : (s) => String(s || "").toUpperCase().trim();
    const codes = (want.codes || []).map((c) => String(c).toUpperCase());
    const names = (want.names || []).map(norm);

    let el = F.$(sel);
    if (!el) return { label, status: "failed", note: "field not found" };
    if (el.disabled) return { label, status: "failed", note: "field is disabled" };
    if (!want.type) return { label, status: "skipped", note: "no value on the 4473" };

    // Mark existing result rows so we only accept fresh ones.
    for (const r of F.$$("tr[data-gargs]")) r.setAttribute("data-xrt-stale", "1");

    const real = focus(el);
    nativeSetValue(el, "");
    fire(el, "input");
    // Type character by character; Pega searches on keyup.
    let typed = "";
    for (const ch of want.type) {
      typed += ch;
      key(el, "keydown", ch);
      key(el, "keypress", ch);
      nativeSetValue(el, typed);
      fire(el, "input");
      key(el, "keyup", ch);
      await sleep(30);
    }

    const rowMatches = (r) => {
      let code = "";
      try {
        code = String(JSON.parse(r.getAttribute("data-gargs"))[0] || "").toUpperCase();
      } catch {
        return false;
      }
      const cells = r.querySelectorAll("td");
      const desc = cells.length > 1 ? norm(cells[1].textContent) : "";
      return codes.includes(code) || (desc && names.includes(desc));
    };

    const rows = await F.waitFor(
      () => {
        const fresh = F.$$("tr[data-gargs]:not([data-xrt-stale])").filter(F.isVisible);
        return fresh.length ? fresh : null;
      },
      { timeout: F.config.autocompleteTimeout }
    );

    const match = rows && rows.find(rowMatches);
    if (!match) {
      key(el, "keydown", "Escape");
      key(el, "keyup", "Escape");
      blur(el, real);
      await F.waitIdle();
      return {
        label,
        status: "manual",
        note: rows ? "no matching entry in the NICS list" : "NICS list did not appear",
      };
    }

    const code = String(JSON.parse(match.getAttribute("data-gargs"))[0]).toUpperCase();
    const target = match.querySelector("td") || match;
    mouse(target, "mousedown");
    mouse(target, "mouseup");
    mouse(target, "click");
    await F.waitIdle();

    // Verify: a hidden twin (same name) holds the code when present; otherwise the visible input
    // shows the code or the description.
    el = F.$(sel);
    const name = el && el.getAttribute("name");
    const twin = name ? F.$$(`input[type=hidden]`).find((h) => h.getAttribute("name") === name) : null;
    const shown = el ? norm(el.value) : "";
    const ok =
      (twin && twin.value.toUpperCase() === code) ||
      shown === code ||
      names.includes(shown) ||
      (match.querySelectorAll("td")[1] && shown === norm(match.querySelectorAll("td")[1].textContent));
    if (!ok) return { label, status: "failed", note: "selection did not stick" };
    return { label, status: "ok", code };
  };

  /** Click a link/button and wait for idle. */
  F.click = async function (sel, label) {
    const el = F.$(sel);
    if (!el) return { label, status: "failed", note: "control not found" };
    el.click();
    await F.waitIdle();
    return { label, status: "ok" };
  };
})(typeof globalThis !== "undefined" ? globalThis : self);
