// On-page UI (src/shared/ui.ts): the banner, modal questions, the Dev Mode strip, tab titles
// and highlighting. Imported directly, against a jsdom document.
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><head><title>Page</title></head><body><input id='field'></body></html>", {
  pretendToBeVisual: true,
});
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
globalThis.MutationObserver = window.MutationObserver;

const UI = await import("../src/shared/ui.ts");
const doc = window.document;

const shadow = (id) => doc.getElementById(id)?.shadowRoot ?? null;
const banner = () => shadow("xrt-banner-host")?.querySelector(".box") ?? null;
const questions = () => [...(shadow("xrt-modal-host")?.querySelectorAll(".ask") ?? [])];
const buttons = (root) => [...root.querySelectorAll("button")];
const button = (root, label) => buttons(root).find((b) => b.textContent === label);
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

test.after(() => window.close());

// --- Banner ------------------------------------------------------------------------------------

test("banner shows a title and lines, as text", () => {
  UI.banner({ level: "warning", title: "Two fields need attention.", lines: ["SSN: enter manually", "<img src=x onerror=alert(1)>"] });
  const box = banner();
  assert.equal(box.querySelector(".title").textContent, "X-Ring Tools: Two fields need attention.");
  assert.deepEqual([...box.querySelectorAll("li")].map((li) => li.textContent), ["SSN: enter manually", "<img src=x onerror=alert(1)>"]);
  assert.equal(box.querySelector("img"), null, "page-derived text is never parsed as HTML");
  assert.equal(box.getAttribute("role"), "alert");
});

test("a new banner replaces the old one; info and success are announced politely", () => {
  UI.banner({ title: "First" });
  UI.banner({ level: "success", title: "Second" });
  const boxes = shadow("xrt-banner-host").querySelectorAll(".box");
  assert.equal(boxes.length, 1);
  assert.match(boxes[0].textContent, /Second/);
  assert.equal(boxes[0].getAttribute("role"), "status");
  assert.equal(doc.querySelectorAll("#xrt-banner-host").length, 1, "one host, reused");
});

test("banner can be dismissed, and hides by itself only when given a timeout", async () => {
  UI.banner({ title: "Stays" });
  await tick(30);
  assert.ok(banner(), "no timeout: stays until dismissed or replaced");
  button(banner(), "×").click();
  assert.equal(banner(), null);

  UI.banner({ title: "Goes", timeoutMs: 10 });
  assert.ok(banner());
  await tick(40);
  assert.equal(banner(), null);

  // A banner that replaced a timed one is not taken down by the old timer.
  UI.banner({ title: "Timed", timeoutMs: 20 });
  UI.banner({ title: "Kept" });
  await tick(50);
  assert.match(banner().textContent, /Kept/);
});

test("banner buttons run their action and leave the banner up", () => {
  const clicked = [];
  UI.banner({
    title: "Q27 sent to the 4473.",
    actions: [
      { label: "Go to the 4473", onClick: () => clicked.push("go") },
      { label: "Try again", onClick: () => clicked.push("retry") },
    ],
  });
  button(banner(), "Go to the 4473").click();
  button(banner(), "Try again").click();
  assert.deepEqual(clicked, ["go", "retry"]);
  assert.ok(banner());
  assert.deepEqual(buttons(banner()).map((b) => b.textContent), ["Go to the 4473", "Try again", "×"]);
});

// --- Modal questions -------------------------------------------------------------------------------

test("ask shows a modal that stays until answered, then goes away", () => {
  const picked = [];
  UI.ask({
    id: "Q27.b",
    title: 'Q27.b already contains "<b>OLD</b>".',
    lines: ['NICS value: "NEW"'],
    actions: [
      { label: "Replace", primary: true, onClick: () => picked.push("replace") },
      { label: "Keep" },
    ],
  });
  const root = shadow("xrt-modal-host");
  const dialog = root.querySelector(".dialog");
  assert.equal(dialog.getAttribute("role"), "alertdialog");
  assert.equal(dialog.getAttribute("aria-modal"), "true");
  assert.ok(root.querySelector(".backdrop"), "covers the page");

  const [q] = questions();
  assert.equal(q.querySelector(".title").textContent, 'Q27.b already contains "<b>OLD</b>".');
  assert.equal(q.querySelector("b"), null);
  assert.deepEqual(buttons(q).map((b) => [b.textContent, b.className]), [
    ["Replace", "primary"],
    ["Keep", ""],
  ]);
  assert.equal(buttons(dialog).length, 2, "no close button: it has to be answered");

  // A banner does not displace it.
  UI.banner({ title: "Something else" });
  assert.equal(questions().length, 1);

  button(q, "Replace").click();
  assert.deepEqual(picked, ["replace"]);
  assert.equal(doc.getElementById("xrt-modal-host"), null);
});

test("questions stack in one dialog; the same id replaces; an answer without a handler just closes", () => {
  const picked = [];
  const ask = (id, title) =>
    UI.ask({ id, title, actions: [{ label: "Yes", onClick: () => picked.push(title) }, { label: "No" }] });
  ask("Q27.b", "b first");
  ask("Q27.c", "c");
  ask("Q27.b", "b second"); // replaces "b first", and moves to the end
  assert.deepEqual(questions().map((q) => q.querySelector(".title").textContent), ["c", "b second"]);
  assert.equal(doc.querySelectorAll("#xrt-modal-host").length, 1);

  button(questions()[0], "No").click();
  assert.deepEqual(picked, []);
  assert.equal(questions().length, 1, "the modal stays for the question still open");

  button(questions()[0], "Yes").click();
  assert.deepEqual(picked, ["b second"]);
  assert.equal(doc.getElementById("xrt-modal-host"), null);
});

test("unask takes back one question, and the modal with the last one", () => {
  UI.ask({ id: "a", title: "A", actions: [{ label: "OK" }] });
  UI.ask({ id: "b", title: "B", actions: [{ label: "OK" }] });
  UI.unask("missing"); // nothing to do
  assert.equal(questions().length, 2);
  UI.unask("a");
  assert.deepEqual(questions().map((q) => q.getAttribute("data-ask")), ["b"]);
  UI.unask("b");
  assert.equal(doc.getElementById("xrt-modal-host"), null);
  UI.unask("b"); // no modal at all: harmless
});

// --- Dev Mode strip, title, highlight -------------------------------------------------------------

test("Dev Mode strip appears once and can be removed", () => {
  UI.devModeStrip(true);
  UI.devModeStrip(true);
  assert.equal(doc.querySelectorAll("#xrt-devmode-host").length, 1);
  assert.match(shadow("xrt-devmode-host").textContent, /DEV MODE/);
  UI.devModeStrip(false);
  assert.equal(doc.getElementById("xrt-devmode-host"), null);
  UI.devModeStrip(false);
});

test("pinTitle keeps the title against the page rewriting it, until released", async () => {
  UI.pinTitle("Test Tester - 4473");
  assert.equal(doc.title, "Test Tester - 4473");
  doc.title = "Edit 4473 - FastBound";
  await tick();
  assert.equal(doc.title, "Test Tester - 4473");

  UI.pinTitle("Other Buyer - E-Check");
  doc.title = "NICS";
  await tick();
  assert.equal(doc.title, "Other Buyer - E-Check");

  UI.pinTitle(null);
  doc.title = "NICS";
  await tick();
  assert.equal(doc.title, "NICS");
});

test("highlight outlines a filled field until the user goes to it", () => {
  const field = doc.getElementById("field");
  UI.highlight(field);
  assert.match(field.style.outline, /solid/);
  field.dispatchEvent(new window.Event("focus"));
  assert.equal(field.style.outline, "");
  UI.highlight(null); // a field that wasn't found: nothing to do
});
