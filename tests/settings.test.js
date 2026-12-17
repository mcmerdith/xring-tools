"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

require("../src/shared/xrt.js");
const Settings = require("../src/shared/settings.js");

test("defaults: auto-continue and UPIN off", () => {
  assert.deepEqual({ ...Settings.DEFAULTS }, { autoContinue: false, fillUpin: false });
});

test("clean keeps known boolean flags only", () => {
  assert.deepEqual(Settings.clean({ autoContinue: true, fillUpin: "yes", junk: true }), { autoContinue: true, fillUpin: false });
  assert.deepEqual(Settings.clean(null), { ...Settings.DEFAULTS });
});

test("load without chrome.storage returns defaults", async () => {
  assert.deepEqual(await Settings.load(), { ...Settings.DEFAULTS });
});
