// FBI/NICS country codes (generated table in src/shared/country-codes.ts). These are not ISO codes.
import test from "node:test";
import assert from "node:assert/strict";

import * as CountryCodes from "../src/shared/country-codes.ts";

test("names resolve to FBI codes, not ISO ones", () => {
  // ISO would say AL, BO, GE.
  for (const [name, code] of [
    ["ALBANIA", "AA"],
    ["BOLIVIA", "BV"],
    ["GEORGIA", "GD"],
  ]) {
    assert.equal(CountryCodes.codeFor(name), code, name);
  }
});

test("lookup ignores case, extra spaces and punctuation", () => {
  const code = CountryCodes.codeFor("COSTA RICA");
  assert.ok(code);
  for (const spelling of ["Costa Rica", "  costa   rica ", "COSTA-RICA", "Costa Rica."]) {
    assert.equal(CountryCodes.codeFor(spelling), code, spelling);
  }
  // Words are not run together: a different string is a different (unknown) country.
  assert.equal(CountryCodes.codeFor("COSTARICA"), null);
});

test("unknown or empty names give null, never a guess", () => {
  for (const name of ["", "   ", null, undefined, "ATLANTIS", "DE", "DELAWARE", 42]) {
    assert.equal(CountryCodes.codeFor(name), null, String(name));
  }
});

test("codes map back to a name that resolves to the same code", () => {
  for (const code of ["AA", "BV", "GD"]) {
    const name = CountryCodes.nameFor(code);
    assert.ok(name, code);
    assert.equal(CountryCodes.codeFor(name), code);
  }
  assert.equal(CountryCodes.nameFor("aa"), CountryCodes.nameFor("AA"));
  assert.equal(CountryCodes.nameFor("??"), null);
  assert.equal(CountryCodes.nameFor(""), null);
});

test("the table is the full FBI list", () => {
  assert.ok(CountryCodes.count > 200, `only ${CountryCodes.count} entries`);
});
