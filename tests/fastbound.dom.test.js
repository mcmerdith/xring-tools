// DOM test: runs the built FastBound content script against the stand-in 4473 page in tests/fixtures/
// (made-up data). pnpm test builds first.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { JSDOM } from "jsdom";

import { TEST_BUYERS } from "../src/shared/test-buyers.ts";

const ROOT = path.join(import.meta.dirname, "..");
const SCRIPT = path.join(ROOT, "build", "content", "fastbound.js");
const CAPTURE = path.join(import.meta.dirname, "fixtures", "form-4473.html");
const PAYLOAD = path.join(import.meta.dirname, "fixtures", "buyer-payload.json");
const FORM_URL = "https://cloud.fastbound.com/100200/Form4473s/R4/Edit/00000000-0000-4000-8000-000000000001";

/** @param {{settings?: object}} opts */
function load({ settings = {} } = {}) {
  const html = fs.readFileSync(CAPTURE, "utf8");
  const dom = new JSDOM(html, { url: FORM_URL, runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;

  const sent = []; // messages to the service worker, apart from the two below
  const ready = []; // "this 4473 loaded"
  const settled = []; // answers to questions about held results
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
        if (m.type === "xrt/form/ready") return void ready.push(m);
        if (m.type === "xrt/result/settled") return void settled.push(m);
        sent.push(m);
        return sw.reply(m);
      },
      onMessage: { addListener: (fn) => (listener = fn) },
    },
    storage: {
      local: { get: async () => ({ settings: plain(settings) }), set: async () => {} },
      onChanged: { addListener() {} },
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

  // FastBound's own page logic doesn't run here: do the one thing these tests rely on, which
  // is that choosing Delayed in Q27.c makes Q27.d available.
  window.document.addEventListener("click", (e) => {
    if (e.target.name !== "Q27C_NicsResponse") return;
    for (const el of window.document.querySelectorAll(".question-27d")) el.disabled = e.target.value !== "Delayed";
  });

  return { window, sent, ready, settled, sw, posted, confirms, callListener };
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

test("handshake announces installed + version to the page origin", () => {
  const { posted } = load();
  const hs = posted.find((p) => p.data && p.data.fastBound);
  assert.ok(hs, "handshake posted");
  assert.equal(hs.data.fastBound.extension.installed, true);
  assert.equal(hs.data.fastBound.extension.manifest.version, "0.1.0");
  assert.equal(hs.origin, "https://cloud.fastbound.com");
});

test("tab title is '<buyer> - 4473' and stays after the page rewrites it", async () => {
  const { window } = load();
  assert.equal(window.document.title, "Test E Tester IV - 4473");
  window.document.title = "Edit 4473 - FastBound";
  await tick();
  assert.equal(window.document.title, "Test E Tester IV - 4473");
});

test("buyer data + scraped Q10/Q20 are sent to the service worker", async () => {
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

test("a check already in progress for this 4473: ask before restarting it", async () => {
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

test("a check already submitted for this 4473, or too many checks: refused with the reason", async () => {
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

test("messages from other origins/sources are ignored",async () => {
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

test("Q27 write-back fills a/b/c and fires page events", async () => {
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

test("Q27 write-back asks on the page before replacing a different value", async () => {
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
  assert.match(asks()[0].textContent, /Q27\.b already has a different value.*Q27\.b contains "ABC123XYZ".*ZZZ999ZZZ/);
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

test("Q27 write-back refuses a different 4473", async () => {
  const { callListener } = load();
  const res = await callListener({
    type: "xrt/q27/write",
    formUrl: "https://cloud.fastbound.com/100200/Form4473s/R4/Edit/other",
    ntn: "ABC123XYZ",
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, "wrong-form"); // tells the service worker to look for the 4473 elsewhere
});

test("the 4473 asks for what is waiting for it when it loads", async () => {
  const { ready } = load();
  await tick();
  assert.deepEqual(plain(ready), [{ type: "xrt/form/ready", formUrl: FORM_URL }]);
});

const click = (box, label) => [...box.querySelectorAll("button")].find((b) => b.textContent === label).click();
const items = (box) => [...box.querySelectorAll(".item")].map((i) => i.querySelector(".line").textContent);

test("conflicts from separate writes are shown together in one question", async () => {
  const { window, callListener } = load();
  const doc = window.document;
  const asks = () => modalQuestions(window);
  const write = (values) => callListener({ type: "xrt/q27/write", formUrl: FORM_URL, ...values });
  await write({ date: "12/16/2026", ntn: "ABC123XYZ", response: "Proceed" });

  // A second check's NTN arrives: Q27.a and Q27.b differ.
  let res = await write({ date: "12/18/2026", ntn: "ZZZ999ZZZ" });
  assert.deepEqual(plain(res.results), { q27a: "pending", q27b: "pending" });
  assert.equal(asks().length, 1);
  assert.equal(items(asks()[0]).length, 2);

  // Before the user answers, its response arrives: Q27.c joins the same question.
  res = await write({ date: "12/18/2026", ntn: "ZZZ999ZZZ", response: "Denied" });
  assert.deepEqual(plain(res.results), { q27a: "pending", q27b: "pending", q27c: "pending" });
  assert.equal(asks().length, 1, "still one question");
  assert.deepEqual(items(asks()[0]), [
    'Q27.a contains "12/16/2026". NICS value: "12/18/2026"',
    'Q27.b contains "ABC123XYZ". NICS value: "ZZZ999ZZZ"',
    'Q27.c contains "Proceed". NICS value: "Denied"',
  ]);
  assert.match(asks()[0].textContent, /Question 27 already has different values/);

  // Each one is answered on its own...
  const b = [...asks()[0].querySelectorAll(".item")][1];
  click(b, "Keep current value");
  assert.equal(doc.getElementById("Q27B_NicsStateTransactionNumber").value, "ABC123XYZ");
  assert.equal(items(asks()[0]).length, 2);

  // ...or the rest all at once.
  click(asks()[0], "Replace all");
  assert.equal(asks().length, 0);
  assert.equal(doc.getElementById("Q27A_Transmitted").value, "12/18/2026");
  assert.equal(doc.getElementById("Q27B_NicsStateTransactionNumber").value, "ABC123XYZ");
  assert.equal(doc.getElementById("Q27C_NicsResponseDenied").checked, true);

  // The value turned down is not asked about again.
  assert.equal((await write({ ntn: "ZZZ999ZZZ" })).results.q27b, "kept");
  assert.equal(asks().length, 0);
});

/** A result read from the Check NTN Status page, addressed to this 4473. */
const statusResult = (extra = {}) => ({
  type: "xrt/q27/write",
  formUrl: FORM_URL,
  resultId: "r1",
  name: "TESTER, TEST E",
  date: "12/16/2026",
  ntn: "ABC123XYZ",
  response: "Proceed",
  place: "ask",
  received: "2026-12-18",
  ...extra,
});

test("a Check NTN Status result on a blank Q27 asks whether it is the initial response or one after a delay", async () => {
  // Initial response: Q27.a, b and c.
  {
    const { window, callListener, settled } = load();
    const doc = window.document;
    const res = await callListener(statusResult());
    assert.deepEqual(plain(res), { ok: true, results: {}, asking: true });
    assert.equal(doc.getElementById("Q27B_NicsStateTransactionNumber").value, "", "nothing is written before the answer");
    const [q] = modalQuestions(window);
    assert.match(q.textContent, /NICS reports Proceed for TESTER, TEST E \(NTN ABC123XYZ\)/);
    assert.match(q.textContent, /Is this the initial response, or a response received after a status of Delayed\?/);
    assert.doesNotMatch(q.textContent, /should not happen/);
    assert.deepEqual([...q.querySelectorAll("button")].map((b) => b.textContent), [
      "Initial response (27.c)",
      "Response after a delay (27.d)",
      "Cancel",
    ]);

    click(q, "Initial response (27.c)");
    await tick();
    assert.equal(doc.getElementById("Q27A_Transmitted").value, "12/16/2026");
    assert.equal(doc.getElementById("Q27B_NicsStateTransactionNumber").value, "ABC123XYZ");
    assert.equal(doc.getElementById("Q27C_NicsResponseProceed").checked, true);
    assert.equal(doc.getElementById("Q27D_Proceed").checked, false);
    assert.deepEqual(plain(settled), [{ type: "xrt/result/settled", resultId: "r1", accepted: true }]);
  }
  // After a delay: Q27.c is Delayed, the response and the day it was retrieved go in Q27.d.
  {
    const { window, callListener, settled } = load();
    const doc = window.document;
    await callListener(statusResult({ response: "Denied" }));
    click(modalQuestions(window)[0], "Response after a delay (27.d)");
    await tick();
    assert.equal(doc.getElementById("Q27A_Transmitted").value, "12/16/2026");
    assert.equal(doc.getElementById("Q27B_NicsStateTransactionNumber").value, "ABC123XYZ");
    assert.equal(doc.getElementById("Q27C_NicsResponseDelayed").checked, true);
    assert.equal(doc.getElementById("Q27D_Denied").checked, true);
    assert.equal(doc.getElementById("Q27D_DeniedDate").value, "2026-12-18");
    assert.match(bannerText(window), /Filled Q27\.a, Q27\.b, Q27\.c, Q27\.d from NICS/);
    assert.equal(settled[0].accepted, true);
  }
  // Cancel: nothing written, and the result stays held.
  {
    const { window, callListener, settled } = load();
    await callListener(statusResult());
    click(modalQuestions(window)[0], "Cancel");
    await tick();
    assert.equal(window.document.getElementById("Q27B_NicsStateTransactionNumber").value, "");
    assert.deepEqual(plain(settled), [{ type: "xrt/result/settled", resultId: "r1", accepted: false }]);
  }
});

test("with Q27.a-c filled and Q27.c Delayed, a Check NTN Status result goes straight to Q27.d", async () => {
  const { window, callListener, settled } = load();
  const doc = window.document;
  await callListener({ type: "xrt/q27/write", formUrl: FORM_URL, date: "12/16/2026", ntn: "ABC123XYZ", response: "Delayed" });

  const res = await callListener(statusResult({ response: "Cancelled" }));
  assert.deepEqual(plain(res), { ok: true, results: { q27a: "unchanged", q27b: "unchanged", q27c: "unchanged", q27d: "written" } });
  assert.equal(modalQuestions(window).length, 0, "nothing to ask");
  assert.equal(doc.getElementById("Q27C_NicsResponseDelayed").checked, true);
  assert.equal(doc.getElementById("Q27D_Cancelled").checked, true);
  assert.equal(doc.getElementById("Q27D_CancelledDate").value, "2026-12-18");
  assert.equal(settled.length, 0, "no question was asked, so the reply says it all");

  // Seen again another day: already recorded, and the date entered is left alone.
  const again = await callListener(statusResult({ response: "Cancelled", received: "2026-12-19" }));
  assert.equal(again.results.q27d, "unchanged");
  assert.equal(doc.getElementById("Q27D_CancelledDate").value, "2026-12-18");

  // A different later response is a conflict like any other.
  const other = await callListener(statusResult({ response: "Proceed" }));
  assert.equal(other.results.q27d, "pending");
  assert.match(modalQuestions(window)[0].textContent, /Q27\.d contains "Cancelled"\. NICS value: "Proceed"/);
});

test("with Q27 filled and Q27.c already this response, there is nothing to ask", async () => {
  const { window, callListener } = load();
  await callListener({ type: "xrt/q27/write", formUrl: FORM_URL, date: "12/16/2026", ntn: "ABC123XYZ", response: "Proceed" });
  const res = await callListener(statusResult());
  assert.deepEqual(plain(res), { ok: true, results: { q27a: "unchanged", q27b: "unchanged", q27c: "unchanged" } });
  assert.equal(modalQuestions(window).length, 0);
});

test("Q27.c holding another final response gets a warning, and the user's choice replaces it", async () => {
  const { window, callListener } = load();
  const doc = window.document;
  await callListener({ type: "xrt/q27/write", formUrl: FORM_URL, date: "12/16/2026", ntn: "ABC123XYZ", response: "Denied" });

  const res = await callListener(statusResult());
  assert.equal(res.asking, true);
  const [q] = modalQuestions(window);
  assert.match(q.textContent, /Q27\.c already says Denied, but NICS now reports Proceed/);
  assert.match(q.textContent, /This should not happen/);
  assert.equal(doc.getElementById("Q27C_NicsResponseDenied").checked, true);

  click(q, "Response after a delay (27.d)");
  await tick();
  assert.equal(doc.getElementById("Q27C_NicsResponseDelayed").checked, true);
  assert.equal(doc.getElementById("Q27D_Proceed").checked, true);
  assert.equal(modalQuestions(window).length, 0, "no second question about Q27.c");
});

test("a result with no known 4473 is taken by NTN, offered by name, and refused otherwise", async () => {
  const unaddressed = (extra = {}) => statusResult({ formUrl: undefined, ...extra });

  // Another buyer's result: not this form's.
  {
    const { window, callListener } = load();
    const res = await callListener(unaddressed({ name: "DOE, JANE" }));
    assert.deepEqual({ ok: res.ok, code: res.code }, { ok: false, code: "no-match" });
    assert.equal(modalQuestions(window).length, 0);
  }
  // Q27.b holds the NTN: it is this form's, with no question about that.
  {
    const { window, callListener } = load();
    await callListener({ type: "xrt/q27/write", formUrl: FORM_URL, date: "12/16/2026", ntn: "ABC123XYZ", response: "Delayed" });
    const res = await callListener(unaddressed({ name: "SOMEONE, ELSE" }));
    assert.equal(res.results.q27d, "written");
    assert.equal(modalQuestions(window).length, 0);
  }
  // Only the name matches: ask first.
  {
    const { window, callListener, settled } = load();
    const doc = window.document;
    const res = await callListener(unaddressed());
    assert.deepEqual(plain(res), { ok: true, results: {}, asking: true });
    const [q] = modalQuestions(window);
    assert.match(q.textContent, /A NICS result is waiting for its 4473\./);
    assert.match(q.textContent, /On NICS: name TESTER, TEST E; NTN ABC123XYZ; submitted 12\/16\/2026; response Proceed\./);
    assert.match(q.textContent, /On this 4473: name Test E Tester IV; Q27\.a empty; Q27\.b empty\./);
    assert.match(q.textContent, /Q27\.b on this 4473 is empty.*Is this result for this 4473\?/);

    click(q, "Yes, use it here");
    await tick();
    assert.equal(settled.length, 0, "the next question comes first");
    click(modalQuestions(window)[0], "Initial response (27.c)");
    await tick();
    assert.equal(doc.getElementById("Q27C_NicsResponseProceed").checked, true);
    assert.deepEqual(plain(settled), [{ type: "xrt/result/settled", resultId: "r1", accepted: true }]);
  }
  // "No": nothing written, and the service worker is told it stays held.
  {
    const { window, callListener, settled } = load();
    await callListener(unaddressed());
    click(modalQuestions(window)[0], "No, not this 4473");
    await tick();
    assert.equal(window.document.getElementById("Q27B_NicsStateTransactionNumber").value, "");
    assert.deepEqual(plain(settled), [{ type: "xrt/result/settled", resultId: "r1", accepted: false }]);
  }
  // A different NTN in Q27.b with the same name (a re-run): said so, then the usual conflict.
  {
    const { window, callListener } = load();
    await callListener({ type: "xrt/q27/write", formUrl: FORM_URL, date: "12/16/2026", ntn: "OLD111OLD", response: "Delayed" });
    await callListener(unaddressed());
    assert.match(modalQuestions(window)[0].textContent, /On this 4473: name Test E Tester IV; Q27\.a 12\/16\/2026; Q27\.b OLD111OLD\./);
    assert.match(modalQuestions(window)[0].textContent, /Q27\.b on this 4473 has a different NTN \("OLD111OLD"\)/);
    click(modalQuestions(window)[0], "Yes, use it here");
    await tick();
    // Q27 is about another check, so its Delayed says nothing about this one: ask.
    const place = modalQuestions(window)[0];
    assert.match(place.textContent, /Q27\.b holds a different NTN \("OLD111OLD"\)/);
    assert.doesNotMatch(place.textContent, /should not happen/);
    assert.equal(window.document.getElementById("Q27D_Proceed").checked, false);
    click(place, "Initial response (27.c)");
    await tick();
    const conflicts = modalQuestions(window)[0].textContent;
    assert.match(conflicts, /Q27\.b contains "OLD111OLD"\. NICS value: "ABC123XYZ"/);
    assert.match(conflicts, /Q27\.c contains "Delayed"\. NICS value: "Proceed"/);
  }
});

test("Dev Mode: the 4473's data is read and discarded, and a made-up buyer is sent instead", async () => {
  const { window, sent } = load({ settings: { devMode: true } });
  postBuyerData(window, JSON.parse(fs.readFileSync(PAYLOAD, "utf8")));
  await tick();
  assert.equal(sent.length, 0, "nothing from the 4473 leaves the page");

  const [q] = modalQuestions(window);
  assert.match(q.textContent, /Dev Mode: this 4473's data was read and discarded/);
  assert.match(q.textContent, /read without any problems/);
  const labels = [...q.querySelectorAll("button")].map((b) => b.textContent);
  assert.deepEqual(labels, [...TEST_BUYERS.map((t) => t.label), "Cancel"]);

  // What a real check would have sent is there to read, folded away until opened.
  const fold = q.querySelector("details");
  assert.equal(fold.open, false);
  assert.equal(fold.querySelector("summary").textContent, "What would have been sent to NICS");
  const shown = [...fold.querySelectorAll(".line")].map((l) => l.textContent);
  assert.ok(shown.includes("Last name: Tester") && shown.includes("First name: Test"));
  assert.ok(shown.includes("Middle name: E (initial only)"), shown.join("\n"));
  assert.ok(shown.some((l) => /^Residence street: \S/.test(l)), "the address read from the page too");

  click(q, "Non-citizen, A-number");
  await tick();
  assert.equal(sent.length, 1);
  const m = plain(sent[0]);
  assert.equal(m.type, "xrt/job/start");
  assert.equal(m.formUrl, FORM_URL);
  assert.equal(m.test, true, "marked as a test buyer");
  assert.deepEqual([m.buyer.lastName, m.buyer.firstName], ["Specimen", "Lucia"]);
  assert.deepEqual(m.buyer.arn, { type: "AR", number: "A012345678", sanitized: true });
  assert.equal(m.buyer.residence.street, "100 Example Way", "the test buyer's own address, not the 4473's");
  assert.doesNotMatch(JSON.stringify(m), /Tester|not real street/, "nothing of the 4473's buyer");
});

test("Dev Mode: what reading the 4473's data turned up is shown, and Cancel sends nothing", async () => {
  const { window, sent } = load({ settings: { devMode: true } });
  const payload = JSON.parse(fs.readFileSync(PAYLOAD, "utf8"));
  for (const page of payload.pages) page.fields = page.fields.filter((f) => !/MIDDLE_NAME|IOChecked/.test(f.id));
  postBuyerData(window, payload);
  await tick();
  const [q] = modalQuestions(window);
  assert.match(q.textContent, /read with these notes:.*Middle name is blank/);
  click(q, "Cancel");
  await tick();
  assert.equal(sent.length, 0);
  assert.equal(modalQuestions(window).length, 0);
});

test("Dev Mode: data that can't be read is still reported as an error", async () => {
  const { window, sent } = load({ settings: { devMode: true } });
  postBuyerData(window, { type: "FastBound", version: 99, pages: [{}] });
  await tick();
  assert.match(bannerText(window), /unexpected format/);
  assert.equal(modalQuestions(window).length, 0);
  assert.equal(sent.length, 0);
});
