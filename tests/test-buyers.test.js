// The made-up buyers Dev Mode offers (src/shared/test-buyers.ts): each must read the way it
// claims to, so that between them they exercise every feature of the payload reader.
// Run: pnpm test
import test from "node:test";
import assert from "node:assert/strict";

import * as Buyer from "../src/shared/buyer.ts";
import * as CountryCodes from "../src/shared/country-codes.ts";
import { TEST_BUYERS } from "../src/shared/test-buyers.ts";

const read = (id) => {
  const t = TEST_BUYERS.find((x) => x.id === id);
  assert.ok(t, `no test buyer "${id}"`);
  assert.equal(Buyer.validatePayload(t.payload), null);
  return Buyer.normalize(t.payload, t.scraped);
};
const manual = (warnings) => warnings.filter((w) => w.level === "manual");

test("every test buyer is a valid payload with its own id, label and description", () => {
  assert.equal(new Set(TEST_BUYERS.map((t) => t.id)).size, TEST_BUYERS.length);
  assert.equal(new Set(TEST_BUYERS.map((t) => t.label)).size, TEST_BUYERS.length);
  for (const t of TEST_BUYERS) {
    assert.ok(t.label && t.covers, t.id);
    assert.equal(Buyer.validatePayload(t.payload), null, t.id);
    const { buyer } = Buyer.normalize(t.payload, t.scraped);
    assert.ok(buyer.lastName && buyer.firstName && buyer.dob, t.id);
    assert.match(buyer.height, /^\d{3}$/, t.id);
    assert.deepEqual(buyer.residence, t.scraped.residence, t.id);
  }
});

test("only the 'gaps' buyer leaves anything for the user to enter", () => {
  for (const t of TEST_BUYERS) {
    const { warnings } = Buyer.normalize(t.payload, t.scraped);
    if (t.id === "gaps") assert.ok(manual(warnings).length >= 4, "gaps");
    else assert.deepEqual(manual(warnings), [], t.id);
  }
});

test("the buyers cover each middle-name rule, suffixes and both kinds of birthplace", () => {
  assert.deepEqual(read("citizen").buyer.middle, { mode: "full", value: "Jordan" });
  assert.deepEqual(read("initial").buyer.middle, { mode: "io", value: "L" });
  assert.deepEqual(read("nmn").buyer.middle, { mode: "nmn", value: "NMN" });
  assert.deepEqual(read("gaps").buyer.middle, { mode: "missing", value: "" });
  assert.equal(read("names").buyer.middle.value, "De La Test");
  assert.equal(read("names").buyer.lastName, "O'Sample-Example");
  assert.deepEqual(["citizen", "initial", "alien", "names"].map((id) => read(id).buyer.suffix), ["", "JR", "III", "II"]);

  assert.equal(read("citizen").buyer.placeOfBirth, "PA"); // a state
  // Georgia the country, for someone living in Georgia the state.
  const nmn = read("nmn").buyer;
  assert.deepEqual([nmn.stateOfResidence, nmn.placeOfBirth, CountryCodes.codeFor(nmn.placeOfBirth)], ["GA", "GEORGIA", "GD"]);
  assert.equal(CountryCodes.codeFor(read("names").buyer.placeOfBirth), "KO");
  assert.equal(CountryCodes.codeFor(read("gaps").buyer.placeOfBirth), null, "a country NICS has no code for");
});

test("the buyers cover SSN, UPIN, ethnicity, race and purpose variations", () => {
  assert.equal(read("citizen").buyer.ssn, "123456789", "dashes removed");
  assert.equal(read("initial").buyer.ssn, "");
  assert.equal(read("initial").buyer.upin, "V1234567");
  assert.equal(read("gaps").buyer.ssn, "", "a partial SSN is never sent");

  assert.deepEqual(["citizen", "initial", "gaps"].map((id) => read(id).buyer.hispanic), [false, true, null]);
  assert.deepEqual(read("names").buyer.races, [1, 2, 4, 5, 6, 7]);
  assert.deepEqual(read("gaps").buyer.races, []);
  assert.deepEqual(read("names").buyer.purposes, [1, 2, 3, 16]);
  assert.deepEqual(read("gaps").buyer.purposes, []);
});

test("the buyers cover citizens, both alien-number types, and IDs that need cleaning", () => {
  const citizen = read("citizen").buyer;
  assert.deepEqual([citizen.citizenship, citizen.arn], ["C", null]);
  assert.deepEqual(citizen.id, { type: "DL", number: "1234567", sanitized: false });

  const initial = read("initial");
  assert.deepEqual(initial.buyer.id, { type: "PI", number: "ID551234", sanitized: true });
  assert.ok(initial.warnings.some((w) => w.level === "info" && /ID number/.test(w.text)));

  const alien = read("alien");
  assert.deepEqual(alien.buyer.arn, { type: "AR", number: "A012345678", sanitized: true });
  assert.deepEqual([alien.buyer.citizenship, alien.buyer.citizenshipCountry, alien.buyer.visaException], ["F", "BOLIVIA", "N"]);

  const i94 = read("i94").buyer;
  assert.deepEqual(i94.arn, { type: "I9", number: "12345678A01", sanitized: false });
  assert.equal(i94.visaException, "Y");

  const gaps = read("gaps").buyer;
  assert.deepEqual([gaps.citizenship, gaps.arn, gaps.id], ["F", null, null]);
});
