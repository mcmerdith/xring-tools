/**
 * NICS E-Check content script.
 *
 * - Detects which page is showing (steps render in place; the URL never changes).
 * - Auto-fills each step once from the active job. With the auto-continue setting on, clicks
 *   Continue after a step fills cleanly; always stops at Verify and never clicks Finish.
 * - On the result page, watches NTN + status and reports them to the service worker,
 *   which decides what to write back to the 4473.
 * - On a Delayed result, fills the residence-address modal when it can identify the fields.
 *
 * Depends on: shared/xrt.js, shared/buyer.js, shared/nics-status.js, shared/country-codes.js,
 *             shared/ui.js, content/nics-fill.js
 */
(function () {
  "use strict";

  const { Msg, Buyer, NicsStatus, CountryCodes, UI, NicsFill: F } = XRT;

  /** TaskSectionReference values (NICS's own spelling, typos included). */
  const STEP_BY_REF = {
    SearchRequestSubjectData: "subject",
    SearchReuestSubjectRaceAndEth: "race",
    SearchReuestAddInfo: "addinfo",
    VerifySearchInformationSFWrapper: "verify",
  };
  const STEP_TITLE = {
    subject: "Subject Data",
    race: "Race and Ethnicity",
    addinfo: "Additional Info",
    verify: "Verify",
  };

  const state = {
    job: null, // kept in this page's memory for its lifetime (the SW may clear its copy first)
    filled: new Set(), // steps already auto-filled on this page load
    busy: false,
    lastResultKey: "",
    delayedModalHandled: false,
    finished: false, // final status written: stop filling (a new search in this tab is not this buyer)
    settings: { ...XRT.Settings.DEFAULTS },
  };

  // ---------------------------------------------------------------------------
  // Page detection
  // ---------------------------------------------------------------------------

  function detectPage() {
    const ref = F.$("input[name='TaskSectionReference']");
    if (ref && STEP_BY_REF[ref.value]) return { kind: "step", step: STEP_BY_REF[ref.value] };
    if (F.$("input[name='Purpose'][value='Confirm']") && F.$("[data-node-id='ECheckAnotherRequestAddInfo']")) {
      return { kind: "result" };
    }
    return { kind: "other" };
  }

  // ---------------------------------------------------------------------------
  // Shared fill pieces
  // ---------------------------------------------------------------------------

  /**
   * Middle name, honoring NICS's order of operations:
   *  - NMN: tick NMN only (NICS writes "NMN" and disables the field).
   *  - IO: type the initial into Middle Name (full events incl. blur), wait, tick IO,
   *        then make sure the Initial Only field holds the initial.
   *  - full: make sure NMN/IO are off, type the name.
   */
  async function fillMiddleName(sel, middle) {
    const out = [];
    const isChecked = (s) => {
      const el = F.$(s);
      return !!(el && el.checked);
    };

    switch (middle.mode) {
      case "nmn": {
        if (isChecked(sel.io)) out.push(await F.check(sel.io, false, "Initial only"));
        out.push(await F.check(sel.nmn, true, "No middle name"));
        const mid = F.$(sel.middle);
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
        const io = await F.waitFor(() => {
          const el = F.$(sel.initial);
          return el && F.isVisible(el) ? el : null;
        }, { timeout: F.config.appearTimeout });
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
  function middleNameOk(sel, middle) {
    const el = (s) => F.$(s);
    const checked = (s) => !!(el(s) && el(s).checked);
    switch (middle.mode) {
      case "nmn":
        return checked(sel.nmn);
      case "io": {
        const init = el(sel.initial);
        const mid = el(sel.middle);
        return checked(sel.io) && ((init && init.value === middle.value) || (mid && mid.value === middle.value));
      }
      case "full":
        return !checked(sel.io) && !checked(sel.nmn) && el(sel.middle) && el(sel.middle).value === middle.value;
      default:
        return true;
    }
  }

  /**
   * Final check after the rest of the step: a later section refresh (height/weight, radios)
   * can undo IO/NMN. Re-apply once if needed.
   */
  async function ensureMiddleName(sel, middle) {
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
   * @returns {string|null}
   */
  function placeCode(value) {
    const v = String(value || "").trim().toUpperCase();
    if (!v) return null;
    if (/^[A-Z]{2}$/.test(v)) return v; // already a code (FastBound sends states as codes)
    return XRT.StateCodes.codeFor(v) || CountryCodes.codeFor(v) || null;
  }

  /** Batch item for a code-valued autocomplete, or null when it needs the popup. */
  function placeItem(sel, value, label) {
    const code = placeCode(value);
    return code ? { kind: "code", sel, value: code, label, place: value } : null;
  }

  /** Slow path: the NICS autocomplete popup, with the FBI table as a fallback. */
  async function fillPlace(sel, value, label) {
    if (!value) return { label, status: "skipped", note: "no value on the 4473" };
    const v = String(value).trim();
    const tableCode = CountryCodes.codeFor(v);
    const isCode = /^[A-Z0-9]{2}$/i.test(v);

    // 1) Type the value as given; accept a row whose code or description matches.
    let r = await F.autocomplete(
      sel,
      { type: v, codes: [isCode ? v : null, tableCode].filter(Boolean), names: [v, tableCode && CountryCodes.nameFor(tableCode)].filter(Boolean) },
      label
    );
    if (r.status === "ok" || !tableCode || isCode) return r;

    // 2) Name didn't match a NICS description: type the FBI code instead.
    r = await F.autocomplete(sel, { type: tableCode, codes: [tableCode] }, label);
    return r;
  }

  /**
   * Run a stacked batch, then send any place fields that failed (or couldn't be resolved
   * locally) through the popup.
   * @param {object[]} items batch items; place fields may be given as {popup: {sel, value, label}}
   */
  async function stacked(items) {
    const direct = items.filter((it) => !it.popup);
    const res = await F.batch(direct);
    const out = [];
    let j = 0;
    for (const it of items) {
      if (it.popup) {
        out.push(await fillPlace(it.popup.sel, it.popup.value, it.popup.label));
        continue;
      }
      const r = res[j++];
      if (it.kind === "code" && r.status === "failed") out.push(await fillPlace(it.sel, it.place, it.label));
      else out.push(r);
    }
    return out;
  }

  /** Place field as a batch item: direct code when resolvable, else via the popup. */
  function place(sel, value, label) {
    if (!value) return { kind: "text", sel, value: "", label }; // reports "skipped"
    return placeItem(sel, value, label) || { popup: { sel, value, label } };
  }

  /**
   * Middle-name text as a batch item (so it lands in the same burst as everything else);
   * the IO/NMN checkbox handling happens afterwards in fillMiddleName.
   */
  function middleTextItem(sel, middle) {
    const io = F.$(sel.io);
    const nmn = F.$(sel.nmn);
    if ((io && io.checked) || (nmn && nmn.checked)) return null; // let fillMiddleName sort it out
    if (middle.mode === "io" || middle.mode === "full") {
      return { kind: "text", sel: sel.middle, value: middle.value, label: middle.mode === "io" ? "Middle initial" : "Middle name" };
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Steps
  // ---------------------------------------------------------------------------
  //
  // Each step is stacked: put every value in and fire every change in one burst (Pega queues
  // its own server actions and each request serializes the DOM, which already holds all our
  // values), wait once, verify, retry stragglers. Only actions that need a previous round
  // trip's result (IO after Middle Name, fields that appear/enable after a refresh) come later.

  const STEPS = {
    async subject(b) {
      const middleSel = {
        middle: "input[type=text][name$='$pSubject$pMIDDLE_NAME']",
        io: "input[type=checkbox][name$='$pSearchRequest$pIOChecked']",
        nmn: "input[type=checkbox][name$='$pSearchRequest$pNMNChecked']",
        initial: "input[type=text][name$='$pSearchRequest$pInitialOnlyMiddleName']",
      };
      const items = [
        { kind: "check", sel: "input[type=radio][name$='$pFFLVerification'][value='Yes']", value: true, label: "FFL verification (Yes)" },
        { kind: "text", sel: "input[type=text][name$='$pSubject$pLAST_NAME']", value: b.lastName, label: "Last name" },
        { kind: "text", sel: "input[type=text][name$='$pSubject$pFIRST_NAME']", value: b.firstName, label: "First name" },
        middleTextItem(middleSel, b.middle),
        b.suffix && { kind: "select", sel: "select[name$='pCADENCE_CODE']", value: b.suffix, label: "Suffix" },
        place("input[type=text][name$='STATE_CODE']", b.stateOfResidence, "State of residence"),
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
        b.upin && state.settings.fillUpin && { kind: "text", sel: "input[type=text][name$='$pUPIN']", value: b.upin, label: "UPIN" },
      ].filter(Boolean);

      const r = await stacked(items);
      // After the burst has settled: IO/NMN (needs Middle Name processed), then a final check.
      r.push(...(await fillMiddleName(middleSel, b.middle)));
      r.push(...(await ensureMiddleName(middleSel, b.middle)));
      return r;
    },

    async race(b) {
      const r = [];
      const items = [];

      // Race boxes go FIRST. The race list is a refresh-when list (re-renders on any isChecked
      // change). Live, Race #7 occasionally came back unchecked when it was clicked after the
      // Ethnicity radio: the radio's postValue was already in flight, and its response appears to
      // reset the list's tracked state before the race refresh. Clicking the boxes before any
      // other server action avoids that. The batch retry still covers any remaining misses.
      for (const box of F.$$("input[type=checkbox][name*='$pRace$l'][name$='$pisChecked']")) {
        const n = +(/\$pRace\$l(\d+)\$pisChecked$/.exec(box.name) || [])[1];
        if (!n) continue;
        const want = b.races.includes(n);
        if (box.checked !== want) {
          items.push({ kind: "check", sel: `input[type=checkbox][name$='$pRace$l${n}$pisChecked']`, value: want, label: `Race #${n}` });
        }
      }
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
      const exc = F.$("select[name$='EXC_CODE']");
      if (exc && F.isVisible(exc)) {
        items.push({ kind: "select", sel: "select[name$='EXC_CODE']", value: b.visaException, label: "Visa exception (21.m.2)" });
      }
      r.push(...(await stacked(items)));

      // Country of citizenship only shows after the citizenship refresh.
      if (b.citizenship === "F") {
        const sel = "input[type=text][name$='$pCITIZEN_COUNTRY_CODE']";
        const visible = await F.waitFor(() => F.isVisible(F.$(sel)), { timeout: F.config.appearTimeout });
        r.push(
          ...(visible
            ? await stacked([place(sel, b.citizenshipCountry, "Country of citizenship")])
            : [{ label: "Country of citizenship", status: "failed", note: "field did not appear" }])
        );
        // EXC_CODE may only appear for non-citizens.
        const exc2 = F.$("select[name$='EXC_CODE']");
        if (!(exc && F.isVisible(exc)) && exc2 && F.isVisible(exc2)) {
          r.push(await F.select("select[name$='EXC_CODE']", b.visaException, "Visa exception (21.m.2)"));
        }
      }
      return r;
    },

    async addinfo(b) {
      const r = [];
      const rows = [];
      if (b.citizenship === "F") {
        rows.push({ n: 1, what: "Alien/admission # (Q20)", mnu: b.arn });
        rows.push({ n: 2, what: "ID (Q26.a)", mnu: b.id });
      } else {
        rows.push({ n: 1, what: "ID (Q26.a)", mnu: b.id });
      }

      // Rows that don't exist yet need "Add a row" first (rare: NICS pre-renders them).
      const usable = [];
      for (const row of rows) {
        if (!row.mnu || !row.mnu.type || !row.mnu.number) {
          r.push({ label: row.what, status: "manual", note: row.mnu && row.mnu.number ? "type not recognized" : "not available" });
          continue;
        }
        row.typeSel = `select[name$='$pMiscNo$l${row.n}$pMNU_TYPE_CODE']`;
        row.numSel = `input[type=text][name$='$pMiscNo$l${row.n}$pMNU']`;
        if (!F.$(row.typeSel)) {
          r.push(await F.click("a[title='Add a row']", "Add MNU row"));
          await F.waitFor(() => F.$(row.typeSel), { timeout: F.config.appearTimeout });
        }
        usable.push(row);
      }

      // Burst 1: every MNU type + every purpose checkbox.
      const items = usable.map((row) => ({ kind: "select", sel: row.typeSel, value: row.mnu.type, label: `${row.what} type` }));
      for (const box of F.$$("input[type=checkbox][name*='$pTransPurpose$l'][name$='$pisChecked']")) {
        const n = +(/\$pTransPurpose\$l(\d+)\$pisChecked$/.exec(box.name) || [])[1];
        if (!n) continue;
        const want = b.purposes.includes(n);
        if (box.checked !== want) {
          items.push({ kind: "check", sel: `input[type=checkbox][name$='$pTransPurpose$l${n}$pisChecked']`, value: want, label: `Transaction purpose #${n}` });
        }
      }
      r.push(...(await stacked(items)));
      if (!b.purposes.length) r.push({ label: "Transaction purpose", status: "manual", note: "not in FastBound data" });

      // Burst 2: numbers (their inputs enable once the type refresh has come back).
      await F.waitFor(
        () => usable.every((row) => {
          const el = F.$(row.numSel);
          return el && !el.disabled;
        }),
        { timeout: F.config.appearTimeout }
      );
      r.push(...(await stacked(usable.map((row) => ({ kind: "text", sel: row.numSel, value: row.mnu.number, label: `${row.what} number` })))));
      return r;
    },

    async verify(b) {
      const middleSel = {
        middle: "input[type=text][name='$PpyWorkPage$pMIDDLE_NAME']",
        io: "input[type=checkbox][name='$PpyWorkPage$pIOChecked']",
        nmn: "input[type=checkbox][name='$PpyWorkPage$pNMNChecked']",
        initial: "input[type=text][name='$PpyWorkPage$pInitialOnlyMiddleName']",
      };
      const r = await stacked(
        [
          { kind: "text", sel: "input[type=text][name='$PpyWorkPage$pLAST_NAME']", value: b.lastName, label: "Last name" },
          { kind: "text", sel: "input[type=text][name='$PpyWorkPage$pFIRST_NAME']", value: b.firstName, label: "First name" },
          middleTextItem(middleSel, b.middle),
          b.suffix && { kind: "select", sel: "select[name='$PpyWorkPage$pCADENCE_CODE']", value: b.suffix, label: "Suffix" },
        ].filter(Boolean)
      );
      r.push(...(await fillMiddleName(middleSel, b.middle)));
      r.push(...(await ensureMiddleName(middleSel, b.middle)));
      return r;
    },
  };

  const isProblem = (x) => x.status === "manual" || x.status === "failed";

  function reportBanner(step, results, continuing) {
    const problems = results.filter(isProblem);
    const infos = results.filter((x) => x.status === "info");
    const filled = results.filter((x) => x.status === "ok" || x.status === "unchanged").length;
    let title;
    if (problems.length) title = `${STEP_TITLE[step]}: ${problems.length} field(s) need your attention. Review, then click Continue.`;
    else if (continuing) title = `${STEP_TITLE[step]} filled (${filled} fields). Continuing...`;
    else title = `${STEP_TITLE[step]} filled (${filled} fields). Review, then click ${step === "verify" ? "Finish" : "Continue"}.`;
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
  function reportProgress(step, stepState, problems = 0) {
    chrome.runtime.sendMessage({ type: Msg.NICS_PROGRESS, step, state: stepState, problems }).catch(() => {});
  }

  /** NICS's Continue button (never Finish: both share the same action, so match by text). */
  function continueButton() {
    return F.$$("button").find(
      (b) => b.textContent.replace(/\s+/g, "").toLowerCase() === "continue" && !b.disabled && F.isVisible(b)
    );
  }

  /** Filling focuses fields, which scrolls the page. Put the user back at the top. */
  function scrollToTop() {
    const scrolled = [document.scrollingElement, ...F.$$("*")].filter((el) => el && el.scrollTop > 0);
    for (const el of scrolled) el.scrollTop = 0;
    window.scrollTo(0, 0);
  }

  async function fillStep(step) {
    state.busy = true;
    state.filled.add(step);
    try {
      UI.banner({ level: "info", title: `Filling ${STEP_TITLE[step]} for ${Buyer.displayName(state.job.buyer)}...` });
      reportProgress(step, "filling");
      await F.waitIdle();
      const results = await STEPS[step](state.job.buyer);
      if (step === "subject" && state.job.warnings.length) {
        results.push(
          ...state.job.warnings.map((w) => ({ label: "Note", status: Buyer.isInfoWarning(w) ? "info" : "manual", note: w }))
        );
      }
      const problems = results.filter(isProblem).length;
      // Auto-continue: never on Verify (the user reviews and clicks Finish), never with problems.
      const btn = state.settings.autoContinue && step !== "verify" && !problems ? continueButton() : null;
      reportBanner(step, results, !!btn);
      reportProgress(step, problems ? "attention" : "filled", problems);
      if (btn) {
        await F.waitIdle();
        if (detectPage().step === step && state.settings.autoContinue) {
          XRT.log("Auto-continue from", step);
          btn.click();
          // If NICS rejects the step (validation error), it stays put. Say so.
          const moved = await F.waitFor(() => detectPage().step !== step, { timeout: F.config.idleTimeout, interval: 100 });
          if (!moved) {
            UI.banner({ level: "warning", title: `NICS did not move past ${STEP_TITLE[step]}. Check the page for errors, then click Continue.` });
            reportProgress(step, "attention", 1);
            scrollToTop();
          }
        } else {
          reportBanner(step, results, false);
        }
      } else {
        scrollToTop();
      }
    } catch (err) {
      XRT.warn("Fill failed:", step, err && err.message);
      UI.banner({ level: "error", title: `Could not finish filling ${STEP_TITLE[step]}. Please complete it manually.` });
      reportProgress(step, "error");
    } finally {
      state.busy = false;
      schedule(); // the next step may have rendered while we were busy
    }
  }

  // ---------------------------------------------------------------------------
  // Result page
  // ---------------------------------------------------------------------------

  /** Caption/value grid on the result page: `.content-item.content-field` with `.field-caption`. */
  function resultField(caption) {
    const root = F.$("[data-node-id='ECheckAnotherRequestAddInfo']");
    if (!root) return "";
    for (const item of F.$$(".content-item.content-field", root)) {
      const cap = item.querySelector(".field-caption");
      if (cap && cap.textContent.replace(/\s+/g, " ").trim().toUpperCase() === caption.toUpperCase()) {
        const v = item.querySelector(".field-item span, .field-item");
        return v ? v.textContent.trim() : "";
      }
    }
    return "";
  }

  function readResult() {
    const ntnGrid = resultField("NTN");
    const strong = F.$("[data-node-id='ECheckAnotherRequestAddInfo'] .flex-paragraph strong");
    const ntn = ntnGrid || (strong ? strong.textContent.trim() : "");

    const statusEl = F.$("[data-node-id='ShowDerivedNTNStatus'] [class*='ntn-status-']");
    let status = "";
    if (statusEl) {
      const cls = [...statusEl.classList].find((c) => c.startsWith("ntn-status-"));
      status = statusEl.textContent.trim() || (cls ? cls.slice("ntn-status-".length) : "");
    }
    return { ntn, status, lastName: resultField("Last Name"), firstName: resultField("First Name") };
  }

  async function handleResult() {
    const res = readResult();
    if (!res.ntn && !res.status) return;
    const key = `${res.ntn}|${NicsStatus.normalize(res.status)}`;
    if (key === state.lastResultKey) return;
    state.lastResultKey = key;

    const decision = NicsStatus.decide(res.status);
    const ntnNote = res.ntn && !NicsStatus.ntnLooksValid(res.ntn) ? ["The NTN is not the usual 9 characters. Double-check Q27.b."] : [];

    if (decision.action === "wait") {
      reportProgress("result", "wait");
      UI.banner({ level: "info", title: "Search submitted. Click Retrieve Status when ready; the 4473 updates automatically.", lines: ntnNote });
      return;
    }
    if (decision.action === "ignore") return;
    if (decision.action === "warn") {
      UI.banner({ level: "warning", title: `NICS status "${res.status}" can't be recorded automatically. Update the 4473 manually.` });
      return;
    }

    let reply;
    try {
      reply = await chrome.runtime.sendMessage({ type: Msg.NICS_RESULT, ...res });
    } catch {
      reply = { ok: false, error: "Extension not responding." };
    }
    if (!reply || !reply.ok) {
      state.lastResultKey = ""; // allow retry on the next change
      UI.banner({ level: "error", title: "Could not update the 4473.", lines: [(reply && reply.error) || "Unknown error."] });
      return;
    }
    if (decision.action === "writeAB") {
      UI.banner({ level: "info", title: "Q27.a and Q27.b written to the 4473. Waiting for a final status (Retrieve Status).", lines: ntnNote });
    } else {
      state.finished = true;
      UI.banner({ level: "success", title: `Q27 written to the 4473 (${decision.response}). Review and click Save there.`, lines: ntnNote });
      if (decision.response === "Delayed") watchDelayedModal();
    }
  }

  // ---------------------------------------------------------------------------
  // Delayed: residence-address modal (markup not captured yet; defensive)
  // ---------------------------------------------------------------------------

  function labelOf(el) {
    const parts = [];
    if (el.labels) for (const l of el.labels) parts.push(l.textContent);
    parts.push(el.getAttribute("aria-label") || "", el.getAttribute("title") || "", el.getAttribute("placeholder") || "", el.name || "");
    return parts.join(" ").replace(/\s+/g, " ").toLowerCase();
  }

  const ADDRESS_FIELDS = [
    { key: "street", re: /street|address( line)? ?1?\b|addr/ },
    { key: "city", re: /\bcity\b/ },
    { key: "state", re: /\bstate\b/ },
    { key: "zip", re: /\bzip|postal/ },
    { key: "county", re: /county|parish|borough/ },
  ];

  async function fillDelayedModal(dialog) {
    const addr = state.job && state.job.buyer.residence;
    if (!addr) return;
    const inputs = F.$$("input[type=text], input:not([type]), select, textarea", dialog).filter((e) => F.isVisible(e) && !e.disabled);
    const results = [];
    for (const { key, re } of ADDRESS_FIELDS) {
      if (!addr[key]) continue;
      const hits = inputs.filter((e) => re.test(labelOf(e)) && !(key === "state" && /county/.test(labelOf(e))));
      if (hits.length !== 1) {
        results.push({ label: key, status: "manual", note: hits.length ? "ambiguous field" : "field not found" });
        continue;
      }
      const el = hits[0];
      el.setAttribute("data-xrt-target", key);
      const sel = `[data-xrt-target='${key}']`;
      results.push(el.tagName === "SELECT" ? await F.select(sel, addr[key], key) : await F.text(sel, addr[key], key));
    }
    const problems = results.filter((x) => x.status === "manual" || x.status === "failed");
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

  function watchDelayedModal() {
    if (state.delayedModalHandled) return;
    const find = () =>
      F.$$("[role=dialog], .modal-dialog, #modalWrapper, .pzModalDialog").find(
        (d) => F.isVisible(d) && /address|residence/i.test(d.textContent)
      );
    F.waitFor(find, { timeout: 60000, interval: 300 }).then((dialog) => {
      if (!dialog || state.delayedModalHandled) return;
      state.delayedModalHandled = true;
      fillDelayedModal(dialog).catch((e) => XRT.warn("Delayed modal fill failed:", e && e.message));
    });
  }

  // ---------------------------------------------------------------------------
  // Main loop
  // ---------------------------------------------------------------------------

  let scheduled = null;
  function schedule() {
    clearTimeout(scheduled);
    scheduled = setTimeout(evaluate, 300);
  }

  async function evaluate() {
    if (state.busy || !state.job || state.finished) return;
    const page = detectPage();
    if (page.kind === "step" && !state.filled.has(page.step)) {
      await fillStep(page.step);
    } else if (page.kind === "result") {
      await handleResult();
    }
  }

  async function init() {
    let reply;
    try {
      reply = await chrome.runtime.sendMessage({ type: Msg.JOB_GET });
    } catch {
      return;
    }
    if (!reply || !reply.ok || !reply.job) return; // no active job: stay out of the way
    state.job = reply.job;
    state.settings = await XRT.Settings.load();
    XRT.Settings.onChange((s) => (state.settings = s));

    new MutationObserver(schedule).observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "value"],
    });
    schedule();
  }

  // Exposed for tests (no buyer data reachable through these).
  XRT.Nics = { detectPage, readResult };

  init();
})();
