"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

require("../src/shared/xrt.js");
const S = require("../src/shared/nics-status.js");

test("normalize handles text and CSS class forms", () => {
  assert.equal(S.normalize("Submitted to State"), "submittedtostate");
  assert.equal(S.normalize("ntn-status-proceed"), "proceed");
  assert.equal(S.normalize("PROCEED"), "proceed");
});

test("decide follows the write-back timing table", () => {
  assert.deepEqual(S.decide("New"), { action: "wait" });
  assert.deepEqual(S.decide(""), { action: "wait" });
  assert.deepEqual(S.decide("Researching"), { action: "writeAB" });
  assert.deepEqual(S.decide("Submitted to State"), { action: "writeAB" });
  assert.deepEqual(S.decide("Proceed"), { action: "final", response: "Proceed" });
  assert.deepEqual(S.decide("Delayed"), { action: "final", response: "Delayed" });
  assert.deepEqual(S.decide("Denied"), { action: "final", response: "Denied" });
  assert.deepEqual(S.decide("Canceled"), { action: "final", response: "Cancelled" });
  assert.deepEqual(S.decide("ntn-status-canceled"), { action: "final", response: "Cancelled" });
  assert.deepEqual(S.decide("Open"), { action: "ignore" });
  assert.deepEqual(S.decide("Expired"), { action: "warn" });
  assert.deepEqual(S.decide("Something New"), { action: "warn" });
});

test("ntnLooksValid is a soft 9-char alphanumeric check", () => {
  assert.equal(S.ntnLooksValid("ABC123XYZ"), true);
  assert.equal(S.ntnLooksValid("ABC-123"), false);
  assert.equal(S.ntnLooksValid(""), false);
});
