// DOM tests: run the NICS content script against saved NICS pages in reference/ (gitignored).
// Pega itself doesn't run here, so autocomplete and server refreshes are not exercised;
// these tests cover page detection, selectors, plain-field filling and order of operations.
// Runs the built bundle (pnpm test builds first), which exposes XRT.NicsFill and XRT.Nics.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { JSDOM } from "jsdom";

import * as Buyer from "../src/shared/buyer.ts";

const ROOT = path.join(import.meta.dirname, "..");
const SCRIPT = path.join(ROOT, "build", "content", "nics.js");
const REF = path.join(ROOT, "reference");
const cap = (name) => path.join(REF, `E-Check - Submit Search Request${name}.html`);
const PAYLOAD = path.join(REF, "formData.dataJson.json");
const have = (...files) => files.every((f) => fs.existsSync(f));

const plain = (o) => JSON.parse(JSON.stringify(o));

function makeJob() {
  const payload = JSON.parse(fs.readFileSync(PAYLOAD, "utf8"));
  const { buyer, warnings } = Buyer.normalize(payload, {
    arn: "000111222",
    residence: { street: "1 Test St", city: "Newark", cityLimits: "Yes", state: "DE", zip: "19713", county: "New Castle" },
  });
  return { id: "j1", buyer, warnings, submitted: false };
}

/**
 * @param {string} file capture path
 * @param {{job?: object|null, settings?: object, setup?: (window) => void}} opts
 */
function load(file, { job = null, settings = {}, setup } = {}) {
  const html = fs.readFileSync(file, "utf8");
  const dom = new JSDOM(html, {
    url: "https://www.cjis.gov/nics/PRServletSSO/app/NICSECheckCosmos/x/!ECheckPortal_TabThread_1",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const sent = [];
  // The fake service worker. `job` is the job this tab gets (and keeps); tests change it to
  // simulate a cancel or a restart. `choices` are waiting jobs the user must pick from.
  const sw = {
    job,
    choices: null,
    reply: { ok: true, wrote: true, done: true, results: { q27a: "written", q27b: "written", q27c: "written" } },
  };
  window.chrome = {
    runtime: {
      id: "test-ext",
      sendMessage: async (m) => {
        sent.push(plain(m));
        if (m.type === "xrt/job/claim") {
          if (sw.choices && m.jobId) sw.job = sw.choices.find((c) => c.id === m.jobId) || null;
          else if (sw.choices) return { ok: true, job: null, choices: sw.choices.map((c) => ({ id: c.id, name: c.name })) };
          return { ok: true, job: sw.job ? plain(sw.job) : null };
        }
        if (m.type === "xrt/job/active") {
          return sw.job && sw.job.id === m.jobId ? { ok: true } : { ok: false, stale: true, error: "No longer active." };
        }
        if (m.type === "xrt/nics/status-row" && sw.rowReply) return plain(sw.rowReply);
        return plain(sw.reply);
      },
      onMessage: { addListener() {} },
    },
    storage: {
      local: { get: async () => ({ settings: plain(settings) }), set: async () => {} },
      onChanged: { addListener() {} },
    },
  };
  window.scrollTo = () => {}; // jsdom: "not implemented"
  if (setup) setup(window);
  // The bundle is strict code, so its `var XRT` stays inside the eval: hand it to the window.
  window.eval(`${fs.readFileSync(SCRIPT, "utf8")}\n;globalThis.XRT = XRT;`);
  // Short waits (the script's first action is asynchronous, so this is in time).
  Object.assign(window.XRT.NicsFill.config, {
    idleMin: 1,
    idleSettle: 1,
    idleTimeout: 500,
    autocompleteTimeout: 50,
    appearTimeout: 50,
  });
  return { window, doc: window.document, sent, sw };
}

function bannerText(window) {
  const host = window.document.getElementById("xrt-banner-host");
  const box = host && host.shadowRoot && host.shadowRoot.querySelector(".box");
  return box ? box.textContent : "";
}

/** Wait until the step banner reports completion (not "Filling…"). */
async function waitForFill(window, stepTitle, timeout = 30000) {
  const end = Date.now() + timeout;
  for (;;) {
    const t = bannerText(window);
    if (t.includes(stepTitle) && !t.includes("Filling")) return t;
    if (Date.now() > end) throw new Error(`fill did not finish; banner: ${t}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const val = (doc, sel) => {
  const el = doc.querySelector(sel);
  assert.ok(el, `missing ${sel}`);
  return el.type === "checkbox" || el.type === "radio" ? el.checked : el.value;
};

// ---------------------------------------------------------------------------

const DETECT = [
  ["", "subject"],
  [" (P1 NMN)", "subject"],
  [" (P2)", "race"],
  [" (P2 US Citizen)", "race"],
  [" (P3 With Q20)", "addinfo"],
  [" (P3 US Citizen)", "addinfo"],
  [" (P4)", "verify"],
  [" (Status Page)", "result"],
  [" (Status Page - Retrieved)", "result"],
];

for (const [suffix, expected] of DETECT) {
  test(`detectPage: capture${suffix || " (P1)"} → ${expected}`, { skip: !have(cap(suffix)) }, () => {
    const { window } = load(cap(suffix));
    const page = window.XRT.Nics.detectPage();
    assert.equal(page.kind === "step" ? page.step : page.kind, expected);
  });
}

test("needsServer classifies NICS fields from their Pega wiring", { skip: !have(cap(""), cap(" (P2)"), cap(" (P3 With Q20)")) }, () => {
  const check = (file, expectations) => {
    const { window } = load(file);
    const F = window.XRT.NicsFill;
    for (const [sel, expected] of expectations) {
      const el = window.document.querySelector(sel);
      assert.ok(el, `missing ${sel}`);
      assert.equal(F.needsServer(el), expected, sel);
    }
  };
  check(cap(""), [
    ["input[name$='pHeightString']", true], // refresh thisSection + ResetHeight
    ["input[name$='pWeightString']", true],
    ["input[type=checkbox][name$='$pSearchRequest$pIOChecked']", true], // "." → span runs SetInitial
    ["input[type=radio][name$='$pFFLVerification'][value='Yes']", true], // RadioGroup postValue
    ["input[type=text][name$='POB_CODE']", true], // autocomplete
    ["input[type=text][name$='$pSubject$pLAST_NAME']", false],
    ["input[type=text][name$='$pSubject$pFIRST_NAME']", false],
    ["input[type=text][name$='$pSubject$pMIDDLE_NAME']", false],
    ["select[name$='GENDER_CODE']", false],
    ["input[type=text][name$='$pSSN']", false],
  ]);
  check(cap(" (P2)"), [
    ["input[type=checkbox][name$='$pRace$l2$pisChecked']", true], // refresh-when list
    ["select[name$='CITIZEN_STATUS_CODE']", true],
  ]);
  check(cap(" (P3 With Q20)"), [
    ["select[name$='$pMiscNo$l1$pMNU_TYPE_CODE']", true],
    ["input[type=text][name$='$pMiscNo$l1$pMNU']", false],
  ]);
});

test("batch retries a client-only value that gets wiped after filling", { skip: !have(cap("")) }, async () => {
  const { window } = load(cap(""));
  const F = window.XRT.NicsFill;
  const doc = window.document;
  const sel = "input[type=text][name$='$pSSN']";
  // Simulate a late Pega re-render wiping the SSN once, right after the batch types it.
  let wiped = false;
  doc.querySelector(sel).addEventListener("blur", () => {
    if (wiped) return;
    wiped = true;
    setTimeout(() => (doc.querySelector(sel).value = ""), 0);
  });
  const res = plain(
    await F.batch([
      { kind: "text", sel: "input[type=text][name$='$pSubject$pLAST_NAME']", value: "Tester", label: "Last name" },
      { kind: "text", sel, value: "123456789", label: "SSN" },
    ])
  );
  assert.deepEqual(res.map((x) => x.status), ["ok", "ok"]);
  assert.equal(doc.querySelector(sel).value, "123456789");
});

test("readResult: New before retrieval, Proceed after", { skip: !have(cap(" (Status Page)"), cap(" (Status Page - Retrieved)")) }, () => {
  const before = load(cap(" (Status Page)")).window.XRT.Nics.readResult();
  assert.equal(before.status, "New");
  assert.ok(before.ntn, "NTN present on first render");
  const after = load(cap(" (Status Page - Retrieved)")).window.XRT.Nics.readResult();
  assert.equal(after.status, "Proceed");
  assert.equal(after.ntn, before.ntn);
  // The service worker refuses to write without both names.
  assert.ok(after.lastName && after.firstName, "buyer name readable on the result page");
});

test("a check cancelled or restarted between steps is not filled further, and the tab says so", { skip: !have(cap(""), PAYLOAD) }, async () => {
  for (const next of [null, { ...makeJob(), id: "j2" }]) {
    const { window, doc, sw, sent } = load(cap(""), { job: makeJob() });
    await waitForFill(window, "Subject Data");
    sw.job = next; // the job is gone (or replaced) while the user reviews step 1...

    // ...and then the next step renders.
    const ref = doc.querySelector("input[name='TaskSectionReference']");
    ref.value = "SearchReuestSubjectRaceAndEth";
    ref.setAttribute("value", ref.value);
    await new Promise((r) => setTimeout(r, 600));

    assert.match(bannerText(window), /cancelled, expired or replaced/);
    assert.ok(!sent.some((m) => m.type === "xrt/nics/progress" && m.step === "race"), "step 2 was not started");
    // The tab does not help itself to another job in the middle of a search.
    assert.equal(sent.filter((m) => m.type === "xrt/job/claim").length, 1);
  }
});

function modalQuestions(window) {
  const host = window.document.getElementById("xrt-modal-host");
  return host ? [...host.shadowRoot.querySelectorAll(".ask")] : [];
}

test("several checks waiting: the tab asks which buyer, and fills nothing until told", { skip: !have(cap(""), PAYLOAD) }, async () => {
  const other = makeJob();
  other.id = "j2";
  other.buyer.lastName = "Other";
  const choices = [
    { ...other, name: "Olive Other" },
    { ...makeJob(), name: "Test E Tester IV" },
  ];
  const click = (window, label) =>
    [...modalQuestions(window)[0].querySelectorAll("button")].find((b) => b.textContent === label).click();

  // Pick a buyer: that job is filled.
  {
    const { window, doc, sw, sent } = load(cap(""));
    sw.choices = choices;
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(modalQuestions(window).length, 1);
    assert.match(modalQuestions(window)[0].textContent, /Which buyer is this search for\?.*Olive Other.*Test E Tester IV/);
    assert.equal(val(doc, "input[type=text][name$='$pSubject$pLAST_NAME']"), "");
    assert.equal(bannerText(window), "");

    click(window, "Test E Tester IV");
    await waitForFill(window, "Subject Data");
    assert.equal(modalQuestions(window).length, 0);
    assert.equal(val(doc, "input[type=text][name$='$pSubject$pLAST_NAME']"), "Tester");
    assert.equal(doc.title, "Test E Tester IV - E-Check");
    assert.deepEqual(
      sent.filter((m) => m.type === "xrt/job/claim"),
      [
        { type: "xrt/job/claim", step: "subject" },
        { type: "xrt/job/claim", step: "subject", jobId: "j1" },
      ]
    );
  }

  // Pick none: the form is left alone.
  {
    const { window, doc, sw, sent } = load(cap(""));
    sw.choices = choices;
    await new Promise((r) => setTimeout(r, 600));
    click(window, "None of them (fill manually)");
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(modalQuestions(window).length, 0);
    assert.equal(val(doc, "input[type=text][name$='$pSubject$pLAST_NAME']"), "");
    assert.equal(sent.filter((m) => m.type === "xrt/job/claim").length, 1);
  }
});

test("a job is asked for only when a search form or result page shows", { skip: !have(cap(""), cap(" (Status Page)")) }, async () => {
  const claims = (sent) => sent.filter((m) => m.type === "xrt/job/claim").map((m) => m.step);

  const form = load(cap(""));
  await new Promise((r) => setTimeout(r, 800));
  assert.deepEqual(claims(form.sent), ["subject"], "once per form, not on every page change");

  const result = load(cap(" (Status Page)"));
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(claims(result.sent), ["result"]);

  const other = load(cap(""), { setup: (w) => w.document.querySelector("input[name='TaskSectionReference']").remove() });
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(claims(other.sent), [], "no search form: nothing is asked");
});

test("a result the service worker calls stale stops the tab", { skip: !have(cap(" (Status Page - Retrieved)"), PAYLOAD) }, async () => {
  const { window, sw } = load(cap(" (Status Page - Retrieved)"), { job: makeJob() });
  sw.reply = { ok: false, stale: true, error: "No active background check." };
  sw.rowReply = { ok: true, state: "held", response: "Proceed", reopened: false };
  await new Promise((r) => setTimeout(r, 800));
  // With no job the page is passed on like any other result nobody here started.
  assert.match(bannerText(window), /NICS result.*Proceed is held/);
});

test("a stale result page with no response in it leaves the notice up", { skip: !have(cap(" (Status Page)"), PAYLOAD) }, async () => {
  const { window, sw } = load(cap(" (Status Page)"), { job: makeJob() });
  sw.reply = { ok: false, stale: true, error: "No active background check." };
  sw.rowReply = { ok: true, state: "none" };
  await new Promise((r) => setTimeout(r, 800));
  assert.match(bannerText(window), /cancelled, expired or replaced/);
});

test("address modal opened by Retrieve Status (before Delayed) is filled from Q10", { skip: !have(cap(" (Status Page)"), PAYLOAD) }, async () => {
  const { window, doc } = load(cap(" (Status Page)"), {
    job: makeJob(),
    setup: (w) => Object.defineProperty(w.HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 100 }),
  });
  await new Promise((r) => setTimeout(r, 600)); // status New: waiting for Retrieve Status
  assert.match(bannerText(window), /Retrieve Status/);

  // Made-up markup (the real modal hasn't been captured): labelled inputs in a dialog.
  const dialog = doc.createElement("div");
  dialog.setAttribute("role", "dialog");
  dialog.innerHTML =
    "<h2>Residence address</h2>" +
    ["Street", "City", "State", "ZIP code", "County"]
      .map((l, i) => `<label for="dm${i}">${l}</label><input type="text" id="dm${i}">`)
      .join("");
  doc.body.appendChild(dialog);

  const end = Date.now() + 3000;
  while (!/Delayed:/.test(bannerText(window)) && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  assert.match(bannerText(window), /residence address filled from 4473 Q10/);
  assert.deepEqual(
    [0, 1, 2, 3, 4].map((i) => doc.getElementById(`dm${i}`).value),
    ["1 Test St", "Newark", "DE", "19713", "New Castle"]
  );
});

test("Georgia is the country (GD), never the U.S. state", { skip: !have(cap(" (P2)"), PAYLOAD) }, async () => {
  const job = makeJob();
  job.buyer.citizenshipCountry = "GEORGIA";
  const { window, doc } = load(cap(" (P2)"), {
    job,
    setup: (w) => Object.defineProperty(w.HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 100 }),
  });
  await waitForFill(window, "Race and Ethnicity");
  assert.equal(val(doc, "input[type=text][name$='$pCITIZEN_COUNTRY_CODE']"), "GD");
});

test("no active job → the script does nothing", { skip: !have(cap("")) }, async () => {
  const { window, doc } = load(cap(""), { job: null });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(bannerText(window), "");
  assert.equal(val(doc, "input[type=text][name$='$pSubject$pLAST_NAME']"), "");
});

test("Subject Data fills in order (IO middle name, FFL Yes, formats)", { skip: !have(cap(""), PAYLOAD) }, async () => {
  const { window, doc } = load(cap(""), { job: makeJob() });
  const banner = await waitForFill(window, "Subject Data");

  assert.equal(val(doc, "input[type=radio][name$='$pFFLVerification'][value='Yes']"), true);
  assert.equal(val(doc, "input[type=text][name$='$pSubject$pLAST_NAME']"), "Tester");
  assert.equal(val(doc, "input[type=text][name$='$pSubject$pFIRST_NAME']"), "Test");
  assert.equal(val(doc, "input[type=text][name$='$pSubject$pMIDDLE_NAME']"), "E");
  assert.equal(val(doc, "input[type=checkbox][name$='$pSearchRequest$pIOChecked']"), true);
  assert.equal(val(doc, "select[name$='pCADENCE_CODE']"), "IV");
  assert.equal(val(doc, "input[type=text][name$='pHeightString']"), "604");
  assert.equal(val(doc, "input[type=text][name$='pWeightString']"), "228");
  assert.equal(val(doc, "select[name$='GENDER_CODE']"), "M");
  assert.equal(val(doc, "input[type=text][name$='DOB']"), "2/20/1991");
  assert.equal(val(doc, "input[type=text][name$='$pSSN']"), "123456789");
  // UPIN is filled normally (only Dev Mode skips it).
  assert.ok(val(doc, "input[type=text][name$='$pUPIN']"));
  // Places are written directly as NICS codes (no popup): state as given, country via FBI table.
  assert.equal(val(doc, "input[type=text][name$='STATE_CODE']"), "DE");
  assert.equal(val(doc, "input[type=text][name$='POB_CODE']"), "BV"); // BOLIVIA
  const twin = [...doc.querySelectorAll("input[type=hidden]")].find((h) => /POB_CODE$/.test(h.name));
  if (twin) assert.equal(twin.value, "BV");
  assert.doesNotMatch(banner, /Place of birth|State of residence/);
});

test("E-Check tab title is '<buyer> - E-Check'", { skip: !have(cap(""), PAYLOAD) }, async () => {
  const { window, doc } = load(cap(""), { job: makeJob() });
  await waitForFill(window, "Subject Data");
  assert.equal(doc.title, "Test E Tester IV - E-Check");
});

test("a new search after this buyer's result is not filled with this buyer", { skip: !have(cap(""), PAYLOAD) }, async () => {
  const job = makeJob();
  job.submitted = true;
  const { window, doc } = load(cap(""), { job });
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(bannerText(window), "");
  assert.equal(val(doc, "input[type=text][name$='$pSubject$pLAST_NAME']"), "");
  assert.notEqual(doc.title, "Test E Tester IV - E-Check");
});

test("same-tab setting is passed to the page script", { skip: !have(cap("")) }, async () => {
  const on = load(cap(""));
  const off = load(cap(""), { settings: { nicsSameTab: false } });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(on.doc.documentElement.getAttribute("data-xrt-same-tab"), "on");
  assert.equal(off.doc.documentElement.getAttribute("data-xrt-same-tab"), "off");
});

const devStripText = (window) => {
  const host = window.document.getElementById("xrt-devmode-host");
  return host && host.shadowRoot ? host.shadowRoot.textContent : "";
};

test("Dev Mode: UPIN skipped (noted in the banner) and the warning strip shows", { skip: !have(cap(""), PAYLOAD) }, async () => {
  const job = makeJob();
  assert.ok(job.buyer.upin, "test payload has a UPIN");
  const { window, doc } = load(cap(""), { job, settings: { devMode: true } });
  const banner = await waitForFill(window, "Subject Data");
  assert.equal(val(doc, "input[type=text][name$='$pUPIN']"), "");
  assert.match(banner, /UPIN: not filled \(Dev Mode\)/);
  assert.match(devStripText(window), /DEV MODE/);
});

test("Dev Mode off: UPIN filled, no warning strip", { skip: !have(cap(""), PAYLOAD) }, async () => {
  const job = makeJob();
  const { window, doc } = load(cap(""), { job });
  await waitForFill(window, "Subject Data");
  assert.equal(val(doc, "input[type=text][name$='$pUPIN']"), job.buyer.upin);
  assert.equal(devStripText(window), "");
});

// --- Auto-continue --------------------------------------------------------------

/** jsdom has no layout: make everything count as visible, and record button clicks. */
function visibleAndRecordClicks(clicks) {
  return (w) => {
    Object.defineProperty(w.HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 10 });
    w.document.addEventListener(
      "click",
      (e) => {
        const b = e.target.closest && e.target.closest("button");
        if (b) clicks.push(b.textContent.replace(/\s+/g, ""));
      },
      true
    );
  };
}

async function settle(window, title, ms = 1500) {
  await waitForFill(window, title);
  await new Promise((r) => setTimeout(r, ms));
}

test("auto-continue on: clicks Continue (never Finish) after a clean step", { skip: !have(cap(" (P3 US Citizen)"), PAYLOAD) }, async () => {
  const clicks = [];
  const job = makeJob();
  job.buyer.citizenship = "C";
  const setup = (w) => {
    visibleAndRecordClicks(clicks)(w);
    // Pega enables the number box after the type refresh; simulate that.
    for (const el of w.document.querySelectorAll("input[name$='$pMNU']")) el.disabled = false;
  };
  const { window, sent } = load(cap(" (P3 US Citizen)"), { job, settings: { autoContinue: true }, setup });
  await settle(window, "Additional Info");
  assert.deepEqual(clicks.filter((c) => /continue|finish/i.test(c)), ["Continue"], bannerText(window));
  // Pega isn't running, so the page can't move on: the user is told.
  assert.match(bannerText(window), /did not move past Additional Info/);
  assert.ok(sent.some((m) => m.type === "xrt/nics/progress" && m.step === "addinfo" && m.state === "filled"));
});

test("auto-continue off: no Continue click", { skip: !have(cap(" (P3 US Citizen)"), PAYLOAD) }, async () => {
  const clicks = [];
  const job = makeJob();
  job.buyer.citizenship = "C";
  const { window } = load(cap(" (P3 US Citizen)"), { job, setup: visibleAndRecordClicks(clicks) });
  await settle(window, "Additional Info", 500);
  assert.deepEqual(clicks.filter((c) => /continue|finish/i.test(c)), []);
  assert.match(bannerText(window), /Review, then click Continue/);
});

test("auto-continue never continues past Verify", { skip: !have(cap(" (P4)"), PAYLOAD) }, async () => {
  const clicks = [];
  const { window } = load(cap(" (P4)"), { job: makeJob(), settings: { autoContinue: true }, setup: visibleAndRecordClicks(clicks) });
  await settle(window, "Verify", 500);
  assert.deepEqual(clicks.filter((c) => /continue|finish/i.test(c)), []);
});

test("auto-continue holds when a step needs attention", { skip: !have(cap(" (P3 US Citizen)"), PAYLOAD) }, async () => {
  const clicks = [];
  const job = makeJob();
  job.buyer.citizenship = "C";
  job.buyer.id = null; // missing ID → manual entry
  const { window } = load(cap(" (P3 US Citizen)"), { job, settings: { autoContinue: true }, setup: visibleAndRecordClicks(clicks) });
  await settle(window, "Additional Info", 500);
  assert.deepEqual(clicks.filter((c) => /continue|finish/i.test(c)), []);
  assert.match(bannerText(window), /need your attention/);
});

test("Subject Data: IO undone by a refresh is re-applied", { skip: !have(cap(""), PAYLOAD) }, async () => {
  const ioSel = "input[type=checkbox][name$='$pSearchRequest$pIOChecked']";
  const setup = (window) => {
    // Simulate Pega: a refresh right after IO is ticked drops it (once).
    let done = false;
    window.document.addEventListener("change", (e) => {
      if (done || !/pIOChecked$/.test(e.target.name || "") || !e.target.checked) return;
      done = true;
      setTimeout(() => (window.document.querySelector(ioSel).checked = false), 0);
    });
  };
  const { window, doc } = load(cap(""), { job: makeJob(), setup });
  await waitForFill(window, "Subject Data");
  assert.equal(val(doc, ioSel), true);
  assert.equal(val(doc, "input[type=text][name$='$pSubject$pMIDDLE_NAME']"), "E");
});

test("Subject Data NMN: ticks No Middle Name, doesn't type", { skip: !have(cap(""), PAYLOAD) }, async () => {
  const job = makeJob();
  job.buyer.middle = { mode: "nmn", value: "NMN" };
  const { window, doc } = load(cap(""), { job });
  await waitForFill(window, "Subject Data");
  assert.equal(val(doc, "input[type=checkbox][name$='$pSearchRequest$pNMNChecked']"), true);
  assert.equal(val(doc, "input[type=checkbox][name$='$pSearchRequest$pIOChecked']"), false);
});

test("Race and Ethnicity: ethnicity, races, citizenship", { skip: !have(cap(" (P2)"), PAYLOAD) }, async () => {
  const { window, doc } = load(cap(" (P2)"), { job: makeJob() });
  await waitForFill(window, "Race and Ethnicity");
  assert.equal(val(doc, "input[type=radio][name$='isHispanicOrLatino'][value='false']"), true);
  assert.equal(val(doc, "input[type=checkbox][name$='$pRace$l2$pisChecked']"), true);
  assert.equal(val(doc, "input[type=checkbox][name$='$pRace$l7$pisChecked']"), true);
  assert.equal(val(doc, "input[type=checkbox][name$='$pRace$l1$pisChecked']"), false);
  assert.equal(val(doc, "select[name$='CITIZEN_STATUS_CODE']"), "F");
});

test("Race and Ethnicity: country of citizenship written as FBI code", { skip: !have(cap(" (P2)"), PAYLOAD) }, async () => {
  const { window, doc } = load(cap(" (P2)"), {
    job: makeJob(),
    // jsdom has no layout; make the country field count as visible.
    setup: (w) =>
      Object.defineProperty(w.HTMLElement.prototype, "offsetWidth", {
        configurable: true,
        get() {
          return 100;
        },
      }),
  });
  await waitForFill(window, "Race and Ethnicity");
  assert.equal(val(doc, "input[type=text][name$='$pCITIZEN_COUNTRY_CODE']"), "AA"); // ALBANIA
  assert.equal(val(doc, "select[name$='EXC_CODE']"), "X");
});

test("Additional Info (non-citizen): ARN in row 1, ID in row 2", { skip: !have(cap(" (P3 With Q20)"), PAYLOAD) }, async () => {
  const setup = (window) => {
    // Simulate Pega: choosing an MNU type enables that row's number input.
    window.document.addEventListener("change", (e) => {
      const m = /\$pMiscNo\$l(\d+)\$pMNU_TYPE_CODE$/.exec(e.target.name || "");
      if (!m) return;
      const num = window.document.querySelector(`input[type=text][name$='$pMiscNo$l${m[1]}$pMNU']`);
      if (num) num.disabled = false;
    });
  };
  const { window, doc } = load(cap(" (P3 With Q20)"), { job: makeJob(), setup });
  await waitForFill(window, "Additional Info");
  assert.equal(val(doc, "select[name$='$pMiscNo$l1$pMNU_TYPE_CODE']"), "AR");
  assert.equal(val(doc, "input[type=text][name$='$pMiscNo$l1$pMNU']"), "000111222");
  assert.equal(val(doc, "select[name$='$pMiscNo$l2$pMNU_TYPE_CODE']"), "DL");
  assert.equal(val(doc, "input[type=text][name$='$pMiscNo$l2$pMNU']"), "123456");
  assert.equal(val(doc, "input[type=checkbox][name$='$pTransPurpose$l2$pisChecked']"), true);
});

test("Additional Info (citizen): ID in row 1", { skip: !have(cap(" (P3 US Citizen)"), PAYLOAD) }, async () => {
  const job = makeJob();
  job.buyer.citizenship = "C";
  job.buyer.arn = null;
  const { window, doc } = load(cap(" (P3 US Citizen)"), {
    job,
    setup: (w) =>
      w.document.addEventListener("change", () => {
        for (const n of w.document.querySelectorAll("input[type=text][name$='$pMNU']")) n.disabled = false;
      }),
  });
  await waitForFill(window, "Additional Info");
  assert.equal(val(doc, "select[name$='$pMiscNo$l1$pMNU_TYPE_CODE']"), "DL");
  assert.equal(val(doc, "input[type=text][name$='$pMiscNo$l1$pMNU']"), "123456");
});

test("Verify: re-entered name fields", { skip: !have(cap(" (P4)"), PAYLOAD) }, async () => {
  const { window, doc } = load(cap(" (P4)"), { job: makeJob() });
  await waitForFill(window, "Verify");
  assert.equal(val(doc, "input[type=text][name='$PpyWorkPage$pLAST_NAME']"), "Tester");
  assert.equal(val(doc, "input[type=text][name='$PpyWorkPage$pFIRST_NAME']"), "Test");
  assert.equal(val(doc, "input[type=checkbox][name='$PpyWorkPage$pIOChecked']"), true);
  assert.equal(val(doc, "select[name='$PpyWorkPage$pCADENCE_CODE']"), "IV");
});

test("Result page reports NTN + final status to the service worker", { skip: !have(cap(" (Status Page - Retrieved)"), PAYLOAD) }, async () => {
  const { sent } = load(cap(" (Status Page - Retrieved)"), { job: makeJob() });
  const end = Date.now() + 3000;
  while (!sent.some((m) => m.type === "xrt/nics/result") && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const msg = sent.find((m) => m.type === "xrt/nics/result");
  assert.ok(msg, "result reported");
  assert.equal(msg.status, "Proceed");
  assert.ok(msg.ntn);
  assert.equal(msg.jobId, "j1");
});

function bannerButton(window, label) {
  const box = window.document.getElementById("xrt-banner-host")?.shadowRoot.querySelector(".box");
  return box ? [...box.querySelectorAll("button")].find((b) => b.textContent === label) : undefined;
}

test("after a write-back the NICS page offers a button to the 4473 tab", { skip: !have(cap(" (Status Page - Retrieved)"), PAYLOAD) }, async () => {
  const { window, sent, sw } = load(cap(" (Status Page - Retrieved)"), { job: makeJob() });
  sw.reply = { ...sw.reply, formTabId: 345 };
  const end = Date.now() + 3000;
  while (!bannerButton(window, "Go to the 4473") && Date.now() < end) await new Promise((r) => setTimeout(r, 25));

  assert.match(bannerText(window), /Q27 sent to the 4473 \(Proceed\)/);
  bannerButton(window, "Go to the 4473").click();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(sent.filter((m) => m.type === "xrt/tab/focus"), [{ type: "xrt/tab/focus", tabId: 345 }]);
});

test("a failed write-back can be tried again from the NICS page", { skip: !have(cap(" (Status Page - Retrieved)"), PAYLOAD) }, async () => {
  const { window, sent, sw } = load(cap(" (Status Page - Retrieved)"), { job: makeJob() });
  const good = sw.reply;
  sw.reply = { ok: false, error: "The 4473 tab was closed. It was reopened in a new tab, but that tab is not ready." };
  const results = () => sent.filter((m) => m.type === "xrt/nics/result").length;
  const end = Date.now() + 3000;
  while (!bannerButton(window, "Try again") && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  assert.match(bannerText(window), /Could not update the 4473.*not ready/);
  assert.equal(results(), 1);

  sw.reply = { ...good, formTabId: 345 };
  bannerButton(window, "Try again").click();
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(results(), 2);
  assert.match(bannerText(window), /Q27 sent to the 4473 \(Proceed\)/);
});

test("Result page with status New reports the NTN, so Q27.a and Q27.b are written before a status is retrieved", { skip: !have(cap(" (Status Page)"), PAYLOAD) }, async () => {
  const { window, sent, sw } = load(cap(" (Status Page)"), { job: makeJob() });
  sw.reply = { ok: true, wrote: true, done: false, results: { q27a: "written", q27b: "written" }, formTabId: 345 };
  await new Promise((r) => setTimeout(r, 800));
  const reports = sent.filter((m) => m.type === "xrt/nics/result");
  assert.equal(reports.length, 1);
  assert.equal(reports[0].status, "New");
  assert.ok(reports[0].ntn);
  assert.match(bannerText(window), /Q27\.a and Q27\.b sent to the 4473\. Click Retrieve Status/);
});

test("a result for a 4473 that is not open is reported as held, not as an error", { skip: !have(cap(" (Status Page - Retrieved)"), PAYLOAD) }, async () => {
  const { window, sw } = load(cap(" (Status Page - Retrieved)"), { job: makeJob() });
  sw.reply = { ok: true, decision: "final", wrote: false, done: true, held: true, reopened: true };
  await new Promise((r) => setTimeout(r, 800));
  assert.match(bannerText(window), /NICS says Proceed\. The 4473 is not open, so the result is being held/);
  assert.match(bannerText(window), /reopened in a new tab/);
  assert.equal(bannerButton(window, "Try again"), undefined);
});

// ---------------------------------------------------------------------------
// Check NTN Status page

const STATUS_LIST = path.join(REF, "E-Check Status Retrieval.html");

/** Make the list's first row show `status`, the way NICS does after Status retrieval is clicked. */
function setRowStatus(window, status) {
  const el = window.document.querySelector("td[data-attribute-name='Status'] [class*='ntn-status-']");
  for (const c of [...el.classList]) if (c.startsWith("ntn-status-")) el.classList.remove(c);
  el.classList.add(`ntn-status-${status.toLowerCase()}`);
  el.textContent = status;
}

test("Check NTN Status: rows are read and passed on as they are, once per status", { skip: !have(STATUS_LIST) }, async () => {
  const { window, sent, sw } = load(STATUS_LIST);
  assert.deepEqual(plain(window.XRT.Nics.detectPage()), { kind: "status" });
  const rows = plain(window.XRT.Nics.readStatusRows());
  assert.equal(rows.length, 1);
  assert.ok(rows[0].ntn);
  assert.match(rows[0].created, /^[A-Z][a-z]{2} \d{1,2}, \d{4} /);
  assert.equal(rows[0].status, "Researching");

  const reports = () => sent.filter((m) => m.type === "xrt/nics/status-row");
  await new Promise((r) => setTimeout(r, 600));
  sw.reply = { ok: true, state: "none" };
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(reports().length, 1, "passed on as read; the service worker decides");
  assert.equal(reports()[0].status, "Researching");
  assert.equal(reports()[0].page, "list");
  assert.ok(!sent.some((m) => m.type === "xrt/job/claim"), "this page is not a search: no job is asked for");
  assert.equal(bannerText(window), "");

  // The user clicks Status retrieval and NICS shows the response in the row.
  sw.reply = { ok: true, state: "held", response: "Proceed", reopened: false };
  setRowStatus(window, "Proceed");
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(reports().length, 2);
  assert.deepEqual(
    { ntn: reports()[1].ntn, status: reports()[1].status, created: reports()[1].created },
    { ntn: rows[0].ntn, status: "Proceed", created: rows[0].created }
  );
  assert.match(bannerText(window), /Proceed is held\. Open the buyer's 4473 and it will be offered there/);

  // The list is still recognised if NICS takes the row's button away once it is retrieved.
  window.document.querySelector("[data-node-id='ECheckRetrieveInfoButton']").remove();
  assert.deepEqual(plain(window.XRT.Nics.detectPage()), { kind: "status" });

  // The page re-rendering does not report the same row again.
  window.document.body.appendChild(window.document.createElement("div"));
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(reports().length, 2);
});

test("a result page this tab has no job for is passed on like a Check NTN Status row", { skip: !have(cap(" (Status Page - Retrieved)")) }, async () => {
  const { window, sent, sw } = load(cap(" (Status Page - Retrieved)"));
  sw.reply = { ok: true, state: "asking", response: "Proceed", formTabId: 345 };
  await new Promise((r) => setTimeout(r, 800));
  assert.ok(!sent.some((m) => m.type === "xrt/nics/result"));
  const [row] = sent.filter((m) => m.type === "xrt/nics/status-row");
  assert.deepEqual({ page: row.page, status: row.status, created: row.created }, { page: "result", status: "Proceed", created: "" });
  assert.ok(row.ntn);
  assert.match(row.name, /^\S.*, \S/);
  assert.match(bannerText(window), /NICS result.*Proceed\. The 4473 tab is asking where it goes/);
});

test("a result page missing its NTN, status or name sends nothing and says so", { skip: !have(cap(" (Status Page - Retrieved)"), PAYLOAD) }, async () => {
  const { window, sent } = load(cap(" (Status Page - Retrieved)"), {
    job: makeJob(),
    setup: (w) => w.document.querySelector("[data-node-id='ShowDerivedNTNStatus']").remove(),
  });
  await new Promise((r) => setTimeout(r, 800));
  assert.ok(!sent.some((m) => m.type === "xrt/nics/result"));
  assert.match(bannerText(window), /Could not read the status on this page, so nothing was sent to the 4473/);
});

test("Check NTN Status: what became of the result is shown, with a way to the 4473", { skip: !have(STATUS_LIST) }, async () => {
  const cases = [
    [{ ok: true, state: "sent", response: "Denied", results: { q27d: "written" }, formTabId: 345 }, /Denied written to the 4473\. Review and click Save there/],
    [{ ok: true, state: "sent", response: "Denied", results: { q27b: "pending" }, formTabId: 345 }, /already had different values\. Choose on the 4473 tab/],
    [{ ok: true, state: "asking", response: "Denied", formTabId: 345 }, /The 4473 tab is asking where it goes/],
  ];
  for (const [reply, expected] of cases) {
    const { window, sent, sw } = load(STATUS_LIST);
    sw.reply = reply;
    setRowStatus(window, "Denied");
    await new Promise((r) => setTimeout(r, 600));
    assert.match(bannerText(window), expected);
    bannerButton(window, "Go to the 4473").click();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(sent.filter((m) => m.type === "xrt/tab/focus"), [{ type: "xrt/tab/focus", tabId: 345 }]);
  }

  // Already on the 4473: nothing to say.
  const { window, sw } = load(STATUS_LIST);
  sw.reply = { ok: true, state: "sent", response: "Denied", results: { q27a: "unchanged", q27d: "unchanged" }, formTabId: 345 };
  setRowStatus(window, "Denied");
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(bannerText(window), "");
});
