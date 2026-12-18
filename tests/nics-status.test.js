import test from "node:test";
import assert from "node:assert/strict";

import * as S from "../src/shared/nics-status.ts";

test("normalize handles text and CSS class forms", () => {
  assert.equal(S.normalize("Submitted to State"), "submittedtostate");
  assert.equal(S.normalize("ntn-status-proceed"), "proceed");
  assert.equal(S.normalize("PROCEED"), "proceed");
});

test("decide follows the write-back timing table", () => {
  assert.deepEqual(S.decide(""), { action: "wait" });
  assert.deepEqual(S.decide("New"), { action: "writeAB" });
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

test("sameSubject compares the words of two spellings of a name", () => {
  assert.equal(S.sameSubject("DOE, JOHN Q", "John Quincy Doe"), true);
  assert.equal(S.sameSubject("Test E Tester IV", "TESTER, TEST"), true);
  assert.equal(S.sameSubject("JOHN DOE", "John Doe"), true);
  // NICS: LAST, FIRST MIDDLE. The 4473 may have only the middle initial, and a suffix.
  assert.equal(S.sameSubject("TESTER, TEST EDWARD", "Test E Tester IV"), true);
  assert.equal(S.sameSubject("Test E Tester IV", "TESTER, TEST EDWARD"), true);
  assert.equal(S.sameSubject("VAN DYKE, MARY ANN", "Mary A Van Dyke"), true);
  // Wherever NICS puts the suffix, and whatever it shows of the middle name.
  for (const listed of ["TESTER, TEST EDWARD IV", "TESTER, TEST E IV", "TESTER, TEST IV", "TESTER IV, TEST EDWARD"]) {
    assert.equal(S.sameSubject(listed, "Test E Tester IV"), true, listed);
  }
  assert.equal(S.sameSubject("SMITH-JONES, MARY", "Mary Smith-Jones"), true);
  assert.equal(S.sameSubject("TESTER, EDWARD TEST", "Test E Tester IV"), false, "the first name must match");
  assert.equal(S.sameSubject("DOE, JOHN", "John Smith"), false);
  assert.equal(S.sameSubject("DOE, J", "John Doe"), false, "an initial is not a first name");
  assert.equal(S.sameSubject("JOHN DOE", "Jane Doe"), false);
  assert.equal(S.sameSubject("DOE", "John Doe"), false, "one word is not enough");
  assert.equal(S.sameSubject("", ""), false);
  assert.equal(S.sameSubject("J D", "J D"), false, "initials alone are not enough");
});

test("nicsDate reads the day NICS shows and never guesses", () => {
  assert.equal(S.nicsDate("Dec 17, 2026 6:46:44 PM"), "12/17/2026");
  assert.equal(S.nicsDate(" Jan  5,\n 2027 "), "01/05/2027");
  assert.equal(S.nicsDate("1/16/2027 6:46 PM"), "01/16/2027");
  assert.equal(S.nicsDate("12/23/2026"), "12/23/2026");
  assert.equal(S.nicsDate("Foo 17, 2026"), "");
  assert.equal(S.nicsDate("13/40/2026"), "");
  assert.equal(S.nicsDate(""), "");
  assert.equal(S.nicsDate(undefined), "");
});
