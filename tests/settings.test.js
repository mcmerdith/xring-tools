"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

require("../src/shared/xrt.js");
const Settings = require("../src/shared/settings.js");

test("defaults: auto-continue and Dev Mode off, same-tab on", () => {
  assert.deepEqual({ ...Settings.DEFAULTS }, { autoContinue: false, nicsSameTab: true, devMode: false });
});

test("Dev Mode lives on the options page, not the popup", () => {
  const where = Object.fromEntries(Settings.FLAGS.map((f) => [f.key, f.page]));
  assert.deepEqual(where, { autoContinue: "popup", nicsSameTab: "popup", devMode: "options" });
});

test("clean keeps known boolean flags only (old fillUpin is dropped)", () => {
  assert.deepEqual(Settings.clean({ autoContinue: true, devMode: "yes", fillUpin: true, junk: true }), {
    autoContinue: true,
    nicsSameTab: true,
    devMode: false,
  });
  assert.deepEqual(Settings.clean(null), { ...Settings.DEFAULTS });
});

test("load without chrome.storage returns defaults", async () => {
  assert.deepEqual(await Settings.load(), { ...Settings.DEFAULTS });
});
