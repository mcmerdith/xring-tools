// nics-sametab: NICS "create work in new tab" opens in the same tab unless Ctrl/Shift/Cmd is held.
// Runs the built bundle (pnpm test builds first).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { JSDOM, VirtualConsole } from "jsdom";

const SCRIPT = fs.readFileSync(path.join(import.meta.dirname, "..", "build", "content", "nics-sametab.js"), "utf8");
const BASE = "https://www.cjis.gov/nics/PRServletSSO/app/NICSECheckCosmos/x/!ECheckPortal_TabThread_1";
const CREATE = `${BASE}?pyActivity=x&actionName=nicsCreateWork&className=FBI-FW-NICSFW-Work-InitiateSearch-ECheck&ruleName=pyStartCase&insHandle=undefined`;

function setup() {
  const navigations = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => {
    if (/navigation/i.test(e.message)) navigations.push(e.message);
  });
  const { window } = new JSDOM(`<!doctype html><html><body><button id="b">Submit a Search</button></body></html>`, {
    url: BASE,
    runScripts: "outside-only",
    virtualConsole: vc,
  });
  const opened = [];
  window.open = (url) => {
    opened.push(url);
    return null;
  };
  window.eval(SCRIPT);
  window.document.documentElement.setAttribute("data-xrt-same-tab", "on"); // what nics.ts does
  const click = (init = {}) => {
    const b = window.document.getElementById("b");
    b.addEventListener("click", () => window.open(CREATE), { once: true });
    b.dispatchEvent(new window.MouseEvent("click", { bubbles: true, ...init }));
  };
  return { window, opened, navigations, click };
}

test("plain click: NICS create-work opens in the same tab", () => {
  const { opened, navigations, click } = setup();
  click();
  assert.equal(opened.length, 0);
  assert.equal(navigations.length, 1); // jsdom can't navigate, but the attempt is reported
});

test("Ctrl+click and Shift+click keep the new tab", () => {
  for (const mod of [{ ctrlKey: true }, { shiftKey: true }, { metaKey: true }]) {
    const { opened, navigations, click } = setup();
    click(mod);
    assert.equal(opened.length, 1, JSON.stringify(mod));
    assert.equal(navigations.length, 0);
  }
});

test("other window.open calls are untouched", () => {
  const { window, opened } = setup();
  window.open(`${BASE}?pyActivity=ShowReport`);
  window.open("https://example.com/?actionName=nicsCreateWork"); // other origin
  assert.equal(opened.length, 2);
});

test("setting off, or not known yet: new tab as before", () => {
  for (const value of ["off", null]) {
    const { window, opened, click } = setup();
    if (value) window.document.documentElement.setAttribute("data-xrt-same-tab", value);
    else window.document.documentElement.removeAttribute("data-xrt-same-tab");
    click();
    assert.equal(opened.length, 1, String(value));
  }
});
