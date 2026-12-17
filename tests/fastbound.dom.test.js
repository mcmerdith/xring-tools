// DOM test: runs the built FastBound content script against the saved 4473 page in reference/
// (gitignored). Skips when the capture isn't present. pnpm test builds first.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { JSDOM } from "jsdom";

const ROOT = path.join(import.meta.dirname, "..");
const SCRIPT = path.join(ROOT, "build", "content", "fastbound.js");
const CAPTURE = path.join(ROOT, "reference", "Edit 4473 - FastBound.html");
const PAYLOAD = path.join(ROOT, "reference", "formData.dataJson.json");
const FORM_URL = "https://cloud.fastbound.com/100200/Form4473s/R4/Edit/00000000-0000-4000-8000-000000000001";
const haveCapture = fs.existsSync(CAPTURE) && fs.existsSync(PAYLOAD);

function load() {
  const html = fs.readFileSync(CAPTURE, "utf8");
  const dom = new JSDOM(html, { url: FORM_URL, runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;

  const sent = [];
  const sw = { reply: () => ({ ok: true, jobId: "j1" }) }; // the fake service worker's answer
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
        return sw.reply(m);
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

  window.eval(fs.readFileSync(SCRIPT, "utf8"));

  const callListener = (msg) =>
    new Promise((resolve) => listener(msg, { id: "test-ext" }, resolve));

  return { window, sent, sw, posted, confirms, callListener };
}

/** Questions showing in the modal (its host is removed once all are answered). */
function modalQuestions(window) {
  const host = window.document.getElementById("xrt-modal-host");
  return host ? [...host.shadowRoot.querySelectorAll(".ask")] : [];
}

function bannerText(window) {
  const box = window.document.getElementById("xrt-banner-host")?.shadowRoot.querySelector(".box");
  return box ? box.textContent : "";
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

test("a check already in progress for this 4473: ask before restarting it", { skip: !haveCapture }, async () => {
  const payload = JSON.parse(fs.readFileSync(PAYLOAD, "utf8"));
  const button = (window, label) => [...modalQuestions(window)[0].querySelectorAll("button")].find((b) => b.textContent === label);
  const inProgress = (m) =>
    m.restart ? { ok: true, jobId: "j2" } : { ok: false, code: "in-progress", error: "A NICS check is in progress for this 4473." };

  // Restart: the same data is sent again, marked as a restart.
  {
    const { window, sent, sw } = load();
    sw.reply = inProgress;
    postBuyerData(window, payload);
    await tick();
    assert.equal(modalQuestions(window).length, 1);
    assert.match(
      modalQuestions(window)[0].textContent,
      /A NICS check is in progress for this 4473\.\s*Restart the check with the current 4473 data\?/
    );
    button(window, "Restart the check").click();
    await tick();
    assert.equal(modalQuestions(window).length, 0);
    assert.deepEqual(sent.map((m) => [m.type, m.restart]), [
      ["xrt/job/start", undefined],
      ["xrt/job/start", true],
    ]);
    assert.deepEqual(plain(sent[1].buyer), plain(sent[0].buyer));
    assert.match(bannerText(window), /Opening NICS/);
  }

  // Keep: nothing more is sent.
  {
    const { window, sent, sw } = load();
    sw.reply = inProgress;
    postBuyerData(window, payload);
    await tick();
    button(window, "Keep the current check").click();
    await tick();
    assert.equal(sent.length, 1);
    assert.doesNotMatch(bannerText(window), /Opening NICS/);
  }
});

test("a check already submitted for this 4473, or too many checks: refused with the reason", { skip: !haveCapture }, async () => {
  const payload = JSON.parse(fs.readFileSync(PAYLOAD, "utf8"));
  for (const [code, error] of [
    ["submitted", "A NICS check has already been submitted for this 4473. To run another, cancel it in the X-Ring Tools popup first."],
    ["limit", "5 background checks are already active. Finish or cancel one in the X-Ring Tools popup first."],
  ]) {
    const { window, sent, sw } = load();
    sw.reply = () => ({ ok: false, code, error });
    postBuyerData(window, payload);
    await tick();
    assert.equal(sent.length, 1);
    assert.equal(modalQuestions(window).length, 0, "no offer to restart");
    assert.ok(bannerText(window).includes(error), code);
  }
});

test("messages from other origins/sources are ignored",{ skip: !haveCapture }, async () => {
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
  const asks = () => modalQuestions(window);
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

  // The same NICS value arriving again (it is resent with later results) is not asked twice.
  assert.deepEqual(plain((await write("YYY888YYY")).results), { q27b: "kept" });
  assert.equal(asks().length, 0);
  assert.equal(ntn.value, "ABC123XYZ");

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
  assert.equal(res.code, "wrong-form"); // tells the service worker to look for the 4473 elsewhere
});
