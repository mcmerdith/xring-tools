// The toolbar popup and the options page: runs the built pages in jsdom with a fake chrome API
// (pnpm test builds first).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { JSDOM } from "jsdom";

import { TEST_BUYERS } from "../src/shared/test-buyers.ts";

const BUILD = path.join(import.meta.dirname, "..", "build");
const plain = (o) => JSON.parse(JSON.stringify(o));
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

const MINUTE = 60_000;

function job(over = {}) {
  return {
    id: "j1",
    buyerName: "Test E Tester IV",
    test: false,
    hasForm: true,
    warnings: [],
    written: { a: false, b: false, c: false },
    ntn: null,
    submitted: false,
    createdAt: Date.now(),
    expiresAt: Date.now() + 42 * MINUTE,
    sourceTabId: 100,
    nicsTabId: 201,
    progress: null,
    status: "",
    ...over,
  };
}

/**
 * Open `popup/popup.html` or `options/options.html` from the build.
 * @param {{jobs?: object[], results?: object[], settings?: object, currentTabId?: number, confirm?: boolean}} opts
 */
async function open(t, page, { jobs = [], results = [], settings, currentTabId = 999, confirm = true } = {}) {
  const dir = path.join(BUILD, page);
  const dom = new JSDOM(fs.readFileSync(path.join(dir, `${page}.html`), "utf8"), {
    url: `chrome-extension://test-ext/${page}/${page}.html`,
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const closeDom = window.close.bind(window);
  t.after(closeDom); // stops the page's timers

  const env = {
    window,
    doc: window.document,
    jobs, // what the fake service worker holds
    results, // results waiting for their 4473
    sent: [],
    stored: settings ? { settings: plain(settings) } : {}, // chrome.storage.local
    focused: [], // tabs.update / windows.update calls
    closed: false,
    confirms: [],
    listeners: [],
  };
  window.close = () => (env.closed = true);
  window.confirm = (q) => {
    env.confirms.push(q);
    return confirm;
  };
  window.chrome = {
    runtime: {
      id: "test-ext",
      getManifest: () => ({ version: "0.1.0" }),
      sendMessage: async (m) => {
        env.sent.push(plain(m));
        if (m.type === "xrt/job/list") return { ok: true, jobs: plain(env.jobs), results: plain(env.results) };
        if (m.type === "xrt/result/clear") env.results = env.results.filter((r) => r.id !== m.resultId);
        if (m.type === "xrt/job/clear") env.jobs = env.jobs.filter((j) => j.id !== m.jobId);
        if (m.type === "xrt/test/start" && env.testReply) return plain(env.testReply);
        return { ok: true };
      },
    },
    tabs: {
      query: async () => [{ id: currentTabId }],
      update: async (id, o) => {
        if (env.goneTabs?.includes(id)) throw new Error("No tab with id");
        env.focused.push(["tab", id, plain(o)]);
        return { id, windowId: 7 };
      },
    },
    windows: { update: async (id, o) => void env.focused.push(["window", id, plain(o)]) },
    storage: {
      local: {
        get: async (k) => (k in env.stored ? { [k]: plain(env.stored[k]) } : {}),
        set: async (o) => void Object.assign(env.stored, plain(o)),
      },
      onChanged: { addListener: (fn) => env.listeners.push(fn) },
    },
  };
  window.eval(fs.readFileSync(path.join(dir, `${page}.js`), "utf8"));
  await tick();

  env.cards = () => [...env.doc.querySelectorAll("#jobs .job")];
  env.flags = () =>
    [...env.doc.querySelectorAll("#flags .flag")].map((label) => ({
      name: label.querySelector(".name").textContent,
      box: label.querySelector("input"),
    }));
  /** Tick or untick a flag the way a user does. */
  env.toggle = async (name) => {
    const { box } = env.flags().find((f) => f.name === name);
    box.checked = !box.checked;
    box.dispatchEvent(new window.Event("change", { bubbles: true }));
    await tick();
  };
  return env;
}

const text = (el) => el.textContent.replace(/\s+/g, " ").trim();
const rowValue = (card, label) => {
  const row = [...card.querySelectorAll(".row")].find((r) => r.querySelector(".label").textContent === label);
  return row ? row.querySelector(".value") : null;
};
const button = (card, label) => [...card.querySelectorAll("button")].find((b) => b.textContent === label);

// --- Popup: status -------------------------------------------------------------------------------

test("popup with no checks says so", async (t) => {
  const p = await open(t, "popup");
  assert.equal(p.doc.getElementById("idle").hidden, false);
  assert.equal(p.doc.getElementById("jobs").hidden, true);
  assert.equal(p.cards().length, 0);
  assert.equal(p.doc.getElementById("version").textContent, "v0.1.0");
  assert.equal(p.doc.getElementById("devmode").hidden, true);
  assert.deepEqual(p.sent, [{ type: "xrt/job/list" }]);
});

test("popup lists every check with its own status, and marks the current tab's and waiting ones", async (t) => {
  const p = await open(t, "popup", {
    currentTabId: 202,
    jobs: [
      job({ id: "a", buyerName: "Alice Able", nicsTabId: null }),
      job({ id: "b", buyerName: "Bob Baker", nicsTabId: 202, sourceTabId: 101, progress: { step: "race", state: "attention", problems: 2, at: 0 } }),
      job({
        id: "c",
        buyerName: "Cara Cole",
        nicsTabId: null, // its NICS tab was closed after submitting
        sourceTabId: 102,
        submitted: true,
        ntn: "ABC123XYZ",
        status: "Researching",
        written: { a: true, b: true, c: false },
        progress: { step: "result", state: "writeAB", problems: 0, at: 0 },
        expiresAt: Date.now() + 5 * MINUTE,
        warnings: [
          { level: "manual", text: "Q20: enter manually" },
          { level: "info", text: "ID number: special characters removed" },
        ],
      }),
    ],
  });
  assert.equal(p.doc.getElementById("idle").hidden, true);
  const [a, b, c] = p.cards();
  assert.equal(p.cards().length, 3);

  // Waiting for a NICS tab.
  assert.equal(a.querySelector(".name").textContent, "Alice Able");
  assert.equal(a.querySelector(".tag").textContent, "Waiting");
  assert.match(text(rowValue(a, "NICS")), /^Waiting for a NICS tab/);
  assert.equal(rowValue(a, "NTN"), null);
  assert.equal(button(a, "NICS tab").disabled, true);
  assert.equal(button(a, "4473 tab").disabled, false);
  assert.match(text(rowValue(a, "Expires")), /^in 4[12] min$/);
  assert.equal(a.querySelector(".warnings"), null);

  // Bound to the tab the popup was opened over.
  assert.ok(b.classList.contains("current"));
  assert.equal(b.querySelector(".tag").textContent, "This tab");
  assert.equal(text(rowValue(b, "NICS")), "2/4 Race and Ethnicity: 2 field(s) need attention");
  assert.equal(button(b, "NICS tab").disabled, false);
  assert.ok(!a.classList.contains("current") && !c.classList.contains("current"));

  // Submitted: not "waiting" even without a NICS tab.
  assert.equal(c.querySelector(".tag"), null);
  assert.equal(text(rowValue(c, "NICS")), "Status: Researching. Waiting for a final status.");
  assert.equal(text(rowValue(c, "NTN")), "ABC123XYZ");
  assert.deepEqual([...rowValue(c, "4473 Q27").querySelectorAll(".q")].map((q) => [q.textContent, q.classList.contains("done")]), [
    ["a", true],
    ["b", true],
    ["c", false],
  ]);
  assert.equal(text(rowValue(c, "Expires")), "in 5 min");
  assert.deepEqual([...c.querySelectorAll(".warnings div")].map(text), ["Q20: enter manually"], "only what needs the user");
});

test("popup highlights a check when opened over its 4473 tab too", async (t) => {
  const p = await open(t, "popup", { currentTabId: 100, jobs: [job(), job({ id: "j2", sourceTabId: 101, nicsTabId: 202 })] });
  assert.deepEqual(p.cards().map((c) => c.classList.contains("current")), [true, false]);
});

const PROGRESS = [
  [null, "Waiting for the search form"],
  [{ step: "subject", state: "filling" }, "1/4 Subject Data: filling..."],
  [{ step: "addinfo", state: "filled" }, "3/4 Additional Info: filled"],
  [{ step: "verify", state: "filled" }, "4/4 Verify: ready, review and click Finish"],
  [{ step: "subject", state: "error" }, "1/4 Subject Data: fill failed, complete it manually"],
  [{ step: "result", state: "wait" }, "Submitted. Click Retrieve Status in NICS."],
  [{ step: "result", state: "final" }, "Result: Proceed", { status: "Proceed" }],
];
test("popup describes each stage of a check", async (t) => {
  const p = await open(t, "popup", {
    jobs: PROGRESS.map(([progress, , over], i) => job({ id: `j${i}`, progress: progress && { problems: 0, at: 0, ...progress }, ...over })),
  });
  assert.deepEqual(p.cards().map((c) => text(rowValue(c, "NICS"))), PROGRESS.map(([, expected]) => expected));
});

test("popup shows names as text and never asks for more than the list", async (t) => {
  const p = await open(t, "popup", { jobs: [job({ buyerName: "<img src=x onerror=alert(1)>" })] });
  assert.equal(p.cards()[0].querySelector(".name").textContent, "<img src=x onerror=alert(1)>");
  assert.equal(p.doc.querySelector("#jobs img"), null);
  assert.deepEqual(p.sent.map((m) => m.type), ["xrt/job/list"]);
});

// --- Popup: buttons ------------------------------------------------------------------------------

test("popup tab buttons switch to the tab and its window, then close the popup", async (t) => {
  const p = await open(t, "popup", { jobs: [job()] });
  button(p.cards()[0], "4473 tab").click();
  await tick();
  assert.deepEqual(p.focused, [
    ["tab", 100, { active: true }],
    ["window", 7, { focused: true }],
  ]);
  assert.equal(p.closed, true);

  p.focused.length = 0;
  button(p.cards()[0], "NICS tab").click();
  await tick();
  assert.deepEqual(p.focused[0], ["tab", 201, { active: true }]);
});

test("popup stays open if the tab is gone", async (t) => {
  const p = await open(t, "popup", { jobs: [job()] });
  p.goneTabs = [100];
  button(p.cards()[0], "4473 tab").click();
  await tick();
  assert.deepEqual(p.focused, []);
  assert.equal(p.closed, false);
});

test("cancelling takes two clicks and cancels only that check", async (t) => {
  const p = await open(t, "popup", { jobs: [job({ id: "a", buyerName: "Alice Able" }), job({ id: "b", buyerName: "Bob Baker" })] });
  const cancel = () => button(p.cards()[1], "Cancel check") || button(p.cards()[1], "Click to confirm");
  const clears = () => p.sent.filter((m) => m.type === "xrt/job/clear");

  cancel().click();
  await tick();
  assert.equal(cancel().textContent, "Click to confirm");
  assert.ok(cancel().classList.contains("armed"));
  assert.equal(button(p.cards()[0], "Cancel check").classList.contains("armed"), false, "the other check is not armed");
  assert.deepEqual(clears(), []);

  cancel().click();
  await tick();
  assert.deepEqual(clears(), [{ type: "xrt/job/clear", jobId: "b" }]);
  assert.deepEqual(p.cards().map((c) => c.querySelector(".name").textContent), ["Alice Able"]);
});

test("the first cancel click wears off; arming one check disarms another", async (t) => {
  const p = await open(t, "popup", { jobs: [job({ id: "a" }), job({ id: "b" })] });
  button(p.cards()[0], "Cancel check").click();
  await tick();
  button(p.cards()[1], "Cancel check").click();
  await tick();
  assert.deepEqual(p.cards().map((c) => c.querySelector(".danger").textContent), ["Cancel check", "Click to confirm"]);
  assert.deepEqual(p.sent.filter((m) => m.type === "xrt/job/clear"), []);

  await tick(3100);
  assert.deepEqual(p.cards().map((c) => c.querySelector(".danger").textContent), ["Cancel check", "Cancel check"]);
});

test("popup follows changes to the checks while it is open", async (t) => {
  const p = await open(t, "popup", { jobs: [job()] });
  p.jobs = [job({ ntn: "ABC123XYZ" }), job({ id: "j2", buyerName: "Second Buyer" })];
  for (const fn of p.listeners) fn({ settings: {} }, "local"); // a settings change: not a reason to ask again
  await tick();
  assert.equal(p.cards().length, 1);
  for (const fn of p.listeners) fn({ jobs: {} }, "session");
  await tick();
  assert.equal(p.cards().length, 2);
  assert.equal(text(rowValue(p.cards()[0], "NTN")), "ABC123XYZ");
});

// --- Settings ------------------------------------------------------------------------------------

test("popup has the everyday settings only, and saves a change at once", async (t) => {
  const p = await open(t, "popup");
  assert.deepEqual(p.flags().map((f) => [f.name, f.box.checked]), [
    ["Auto-continue", false],
    ["Open NICS actions in the same tab", true],
  ]);
  await p.toggle("Auto-continue");
  assert.deepEqual(p.stored.settings, { autoContinue: true, nicsSameTab: true, devMode: false });
  await p.toggle("Open NICS actions in the same tab");
  assert.deepEqual(p.stored.settings, { autoContinue: true, nicsSameTab: false, devMode: false });
  assert.deepEqual(p.confirms, [], "no confirmation for everyday settings");
});

test("popup warns while Dev Mode is on, including when it is turned on elsewhere", async (t) => {
  const on = await open(t, "popup", { settings: { devMode: true } });
  assert.equal(on.doc.getElementById("devmode").hidden, false);

  const off = await open(t, "popup");
  assert.equal(off.doc.getElementById("devmode").hidden, true);
  for (const fn of off.listeners) fn({ settings: { newValue: { devMode: true } } }, "local");
  assert.equal(off.doc.getElementById("devmode").hidden, false);
});

test("options page holds Dev Mode, and asks before turning it on", async (t) => {
  // Declined: nothing changes.
  const no = await open(t, "options", { confirm: false });
  assert.deepEqual(no.flags().map((f) => [f.name, f.box.checked]), [["Dev Mode", false]]);
  assert.equal(no.doc.getElementById("version").textContent, "v0.1.0");
  await no.toggle("Dev Mode");
  assert.equal(no.confirms.length, 1);
  assert.match(no.confirms[0], /Never use it for real background checks/);
  assert.equal(no.flags()[0].box.checked, false);
  assert.equal(no.stored.settings, undefined);
  assert.equal(no.doc.getElementById("devmode").hidden, true);

  // Confirmed: saved, and the warning shows.
  const yes = await open(t, "options", { settings: { autoContinue: true } });
  await yes.toggle("Dev Mode");
  assert.deepEqual(yes.stored.settings, { autoContinue: true, nicsSameTab: true, devMode: true }, "other settings are kept");
  assert.equal(yes.doc.getElementById("devmode").hidden, false);

  // Turning it off needs no confirmation.
  await yes.toggle("Dev Mode");
  assert.equal(yes.confirms.length, 1);
  assert.equal(yes.stored.settings.devMode, false);
  assert.equal(yes.doc.getElementById("devmode").hidden, true);
});

test("popup lists results waiting for their 4473, with Open and Discard", async (t) => {
  const p = await open(t, "popup", {
    jobs: [job({ id: "a", buyerName: "Alice Able" })],
    results: [
      { id: "r1", name: "Test E Tester IV", ntn: "ABC123XYZ", response: "Proceed", createdAt: Date.now(), hasForm: true },
      { id: "r2", name: "DOE, JANE", ntn: "ZZZ999ZZZ", response: "Denied", createdAt: Date.now(), hasForm: false },
    ],
  });
  assert.equal(p.doc.getElementById("idle").hidden, true);
  const [, known, unknown] = p.cards();
  assert.equal(p.cards().length, 3);
  assert.match(text(known), /Test E Tester IV.*Result waiting/);
  assert.equal(text(rowValue(known, "NICS")), "Proceed");
  assert.equal(text(rowValue(known, "NTN")), "ABC123XYZ");
  assert.match(text(rowValue(known, "4473")), /Not open/);
  assert.match(text(rowValue(unknown, "4473")), /Open the buyer's 4473/);
  assert.equal(button(unknown, "Open the 4473"), undefined, "its 4473 is not known");

  button(known, "Open the 4473").click();
  await tick();
  assert.deepEqual(p.sent.at(-1), { type: "xrt/result/open", resultId: "r1" });
  assert.equal(p.closed, true);

  // Two clicks, like cancelling a check.
  button(unknown, "Discard").click();
  await tick();
  assert.ok(!p.sent.some((m) => m.type === "xrt/result/clear"));
  button(p.cards()[2], "Click to confirm").click();
  await tick();
  assert.ok(p.sent.some((m) => m.type === "xrt/result/clear" && m.resultId === "r2"));
  assert.equal(p.cards().length, 2);
});

test("popup with only a held result is not idle", async (t) => {
  const p = await open(t, "popup", {
    results: [{ id: "r1", name: "Test E Tester IV", ntn: "ABC123XYZ", response: "Proceed", createdAt: Date.now(), hasForm: true }],
  });
  assert.equal(p.doc.getElementById("idle").hidden, true);
  assert.equal(p.doc.getElementById("jobs").hidden, false);
  assert.equal(p.cards().length, 1);
});

test("popup: a test buyer started without a 4473 is tagged and has no 4473 tab to go to", async (t) => {
  const p = await open(t, "popup", { jobs: [job({ buyerName: "Alex Jordan Sample", test: true, hasForm: false, sourceTabId: -1 })] });
  const [card] = p.cards();
  assert.match(text(card), /Alex Jordan Sample.*Test buyer/);
  assert.equal(button(card, "4473 tab").disabled, true);
  assert.equal(button(card, "NICS tab").disabled, false);
});

test("options page: test buyers show only in Dev Mode, and each starts a check by its id", async (t) => {
  const off = await open(t, "options");
  assert.equal(off.doc.getElementById("tests").hidden, true);

  const p = await open(t, "options", { settings: { devMode: true } });
  assert.equal(p.doc.getElementById("tests").hidden, false);
  const rows = [...p.doc.querySelectorAll(".test-buyer")];
  assert.deepEqual(rows.map((r) => r.querySelector(".name").textContent), TEST_BUYERS.map((b) => b.label));
  assert.ok(rows.every((r) => r.querySelector(".covers").textContent.length > 20));

  rows[3].querySelector("button").click();
  await tick();
  assert.deepEqual(p.sent.at(-1), { type: "xrt/test/start", buyerId: TEST_BUYERS[3].id }, "only the id is sent");
  assert.equal(p.doc.getElementById("test-error").hidden, true);

  // A refusal is shown on the page.
  p.testReply = { ok: false, error: "5 background checks are already active." };
  rows[0].querySelector("button").click();
  await tick();
  assert.equal(p.doc.getElementById("test-error").hidden, false);
  assert.match(p.doc.getElementById("test-error").textContent, /already active/);

  // Turning Dev Mode off hides them again.
  await p.toggle("Dev Mode");
  assert.equal(p.doc.getElementById("tests").hidden, true);
});
