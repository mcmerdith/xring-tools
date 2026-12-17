// DOM test: runs src/content/fastbound.js against the saved 4473 page in reference/ (gitignored).
// Skips when the capture isn't present.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "..");
const CAPTURE = path.join(ROOT, "reference", "Edit 4473 - FastBound.html");
const PAYLOAD = path.join(ROOT, "reference", "formData.dataJson.json");
const FORM_URL = "https://cloud.fastbound.com/100200/Form4473s/R4/Edit/00000000-0000-4000-8000-000000000001";
const haveCapture = fs.existsSync(CAPTURE) && fs.existsSync(PAYLOAD);

function load() {
  const html = fs.readFileSync(CAPTURE, "utf8");
  const dom = new JSDOM(html, { url: FORM_URL, runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;

  const sent = [];
  const posted = [];
  let listener = null;
  const confirms = [];
  window.confirm = (q) => {
    confirms.push(q);
    return true;
  };
  window.chrome = {
    runtime: {
      id: "test-ext",
      getManifest: () => ({ name: "X-Ring Tools", version: "0.1.0" }),
      sendMessage: async (m) => {
        sent.push(m);
        return { ok: true, jobId: "j1" };
      },
      onMessage: { addListener: (fn) => (listener = fn) },
    },
  };
  // Capture the handshake post.
  const realPost = window.postMessage.bind(window);
  window.postMessage = (data, origin) => {
    posted.push({ data, origin });
    return realPost(data, origin);
  };

  // Same order as the manifest's FastBound content_scripts entry.
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  const scripts = manifest.content_scripts.find((c) => c.js.includes("src/content/fastbound.js")).js;
  for (const f of scripts) {
    window.eval(fs.readFileSync(path.join(ROOT, f), "utf8"));
  }

  const callListener = (msg) =>
    new Promise((resolve) => listener(msg, { id: "test-ext" }, resolve));

  return { window, sent, posted, confirms, callListener };
}

function postBuyerData(window, payload) {
  const msg = {
    extensionType: "FastBound.Autofill",
    extensionVersion: 2,
    messageType: "SendBuyerDataToExtension",
    dataJson: JSON.stringify(payload),
  };
  window.dispatchEvent(new window.MessageEvent("message", { data: msg, origin: window.location.origin, source: window }));
}

// Objects created inside jsdom have a different realm's prototypes; compare as plain JSON.
const plain = (o) => JSON.parse(JSON.stringify(o));

const tick = () => new Promise((r) => setTimeout(r, 20));

test("handshake announces installed + version to the page origin", { skip: !haveCapture }, () => {
  const { posted } = load();
  const hs = posted.find((p) => p.data && p.data.fastBound);
  assert.ok(hs, "handshake posted");
  assert.equal(hs.data.fastBound.extension.installed, true);
  assert.equal(hs.data.fastBound.extension.manifest.version, "0.1.0");
  assert.equal(hs.origin, "https://cloud.fastbound.com");
});

test("tab title is '<buyer> - 4473' and stays after the page rewrites it", { skip: !haveCapture }, async () => {
  const { window } = load();
  assert.equal(window.document.title, "Test E Tester IV - 4473");
  window.document.title = "Edit 4473 - FastBound";
  await tick();
  assert.equal(window.document.title, "Test E Tester IV - 4473");
});

test("buyer data + scraped Q10/Q20 are sent to the service worker", { skip: !haveCapture }, async () => {
  const { window, sent } = load();
  postBuyerData(window, JSON.parse(fs.readFileSync(PAYLOAD, "utf8")));
  await tick();

  assert.equal(sent.length, 1);
  const m = sent[0];
  assert.equal(m.type, "xrt/job/start");
  assert.equal(m.formUrl, FORM_URL);
  assert.deepEqual(plain(m.buyer.arn), { type: "AR", number: "000111222", sanitized: false });
  assert.deepEqual(plain(m.buyer.residence), {
    street: "123 not real street",
    city: "Newark",
    cityLimits: "Yes",
    state: "DE",
    zip: "19713",
    county: "New castle",
  });
  assert.deepEqual(plain(m.warnings), []);
});

test("messages from other origins/sources are ignored", { skip: !haveCapture }, async () => {
  const { window, sent } = load();
  const msg = {
    extensionType: "FastBound.Autofill",
    extensionVersion: 2,
    messageType: "SendBuyerDataToExtension",
    dataJson: "{}",
  };
  window.dispatchEvent(new window.MessageEvent("message", { data: msg, origin: "https://evil.example", source: window }));
  await tick();
  assert.equal(sent.length, 0);
});

test("Q27 write-back fills a/b/c and fires page events", { skip: !haveCapture }, async () => {
  const { window, callListener, confirms } = load();
  const doc = window.document;
  const changes = [];
  doc.body.addEventListener("change", (e) => changes.push(e.target.id || e.target.name));

  const res = await callListener({
    type: "xrt/q27/write",
    formUrl: FORM_URL,
    date: "12/16/2026",
    ntn: "ABC123XYZ",
    response: "Proceed",
  });

  assert.equal(res.ok, true);
  assert.deepEqual(plain(res.results), { q27a: "written", q27b: "written", q27c: "written" });
  assert.equal(doc.getElementById("Q27A_Transmitted").value, "12/16/2026");
  assert.equal(doc.getElementById("Q27B_NicsStateTransactionNumber").value, "ABC123XYZ");
  assert.equal(doc.getElementById("Q27C_NicsResponseProceed").checked, true);
  assert.ok(changes.includes("Q27A_Transmitted"));
  assert.ok(changes.includes("Q27B_NicsStateTransactionNumber"));
  assert.equal(confirms.length, 0, "no prompts when fields were empty");

  // Second write with the same values is a no-op.
  const again = await callListener({ type: "xrt/q27/write", formUrl: FORM_URL, ntn: "ABC123XYZ", response: "Proceed" });
  assert.deepEqual(plain(again.results), { q27b: "unchanged", q27c: "unchanged" });

});

test("Q27 write-back asks on the page before replacing a different value", { skip: !haveCapture }, async () => {
  const { window, callListener, confirms } = load();
  const doc = window.document;
  const ntn = doc.getElementById("Q27B_NicsStateTransactionNumber");
  const asks = () => [...doc.getElementById("xrt-banner-host").shadowRoot.querySelectorAll(".box.ask")];
  const click = (box, label) => [...box.querySelectorAll("button")].find((b) => b.textContent === label).click();
  const write = (value) => callListener({ type: "xrt/q27/write", formUrl: FORM_URL, ntn: value });

  await write("ABC123XYZ");

  // A different NTN is not written; the page shows both values and waits.
  const res = await write("ZZZ999ZZZ");
  assert.deepEqual(plain(res.results), { q27b: "pending" });
  assert.equal(ntn.value, "ABC123XYZ");
  assert.equal(asks().length, 1);
  assert.match(asks()[0].textContent, /Q27\.b already contains "ABC123XYZ".*ZZZ999ZZZ/);
  assert.equal(confirms.length, 0, "no window.confirm (suppressed in background tabs)");

  // Asking again for the same field replaces the question instead of stacking.
  await write("YYY888YYY");
  assert.equal(asks().length, 1);

  click(asks()[0], "Keep current value");
  assert.equal(ntn.value, "ABC123XYZ");
  assert.equal(asks().length, 0);

  await write("ZZZ999ZZZ");
  click(asks()[0], "Replace with NICS value");
  assert.equal(ntn.value, "ZZZ999ZZZ");
  assert.equal(asks().length, 0);

  // Q27.c works the same way.
  await callListener({ type: "xrt/q27/write", formUrl: FORM_URL, response: "Proceed" });
  const c = await callListener({ type: "xrt/q27/write", formUrl: FORM_URL, response: "Denied" });
  assert.deepEqual(plain(c.results), { q27c: "pending" });
  assert.equal(doc.getElementById("Q27C_NicsResponseProceed").checked, true);
  click(asks()[0], "Replace with NICS value");
  assert.equal(doc.getElementById("Q27C_NicsResponseDenied").checked, true);
});

test("Q27 write-back refuses a different 4473", { skip: !haveCapture }, async () => {
  const { callListener } = load();
  const res = await callListener({
    type: "xrt/q27/write",
    formUrl: "https://cloud.fastbound.com/100200/Form4473s/R4/Edit/other",
    ntn: "ABC123XYZ",
  });
  assert.equal(res.ok, false);
});
