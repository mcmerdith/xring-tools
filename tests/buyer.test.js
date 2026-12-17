// Run: node --test tests/
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

require("../src/shared/xrt.js");
const Buyer = require("../src/shared/buyer.js");

// Synthetic payload modeled on FastBound's v2 format (fake data).
function field(id, { value = null, checked = null, fireEvents = null } = {}) {
  return { method: "querySelector", id, value, checked, fireEvents, text: null, childFields: [] };
}
function makePayload(overrides = {}) {
  const o = {
    middle: "E",
    io: true,
    citizenship: "F",
    mnuType: "DL",
    mnu: "123456",
    ...overrides,
  };
  return {
    type: "FastBound",
    version: 2,
    title: "Test Tester IV",
    backgroundCheckUrl: "https://www.cjis.gov/",
    pages: [
      {
        title: "Fill Subject Data",
        fields: [
          field("input[name$='LAST_NAME']", { value: "Tester" }),
          field("input[name$='FIRST_NAME']", { value: "Test" }),
          field("input[name$='MIDDLE_NAME']", { value: o.middle }),
          field("input[name$='$pIOChecked'][type='checkbox']", { checked: o.io }),
          field("select[name$='pCADENCE_CODE']", { value: "IV" }),
          field("input[name$='STATE_CODE'][type='text']", { value: "DE" }),
          field("input[name$='POB_CODE'][type='text']", { value: "BOLIVIA" }),
          field("input[name$='pHeightString']", { value: "604" }),
          field("input[name$='pWeightString']", { value: 228 }),
          field("select[name$='GENDER_CODE']", { value: "M" }),
          field("input[name$='DOB']", { value: "19910220" }),
          field("input[name$='SSN']", { value: "123-45-6789" }),
          field("input[name$='UPIN']", { value: "V12345" }),
        ],
      },
      {
        title: "Fill Race and Ethnicity",
        fields: [
          field("input[name$='isHispanicOrLatino'][value='false']", { checked: true, fireEvents: ["click"] }),
          field("input[name$='Race$l2$pisChecked'][type='checkbox']", { checked: true }),
          field("input[name$='Race$l7$pisChecked'][type='checkbox']", { checked: true }),
          field("select[name$='CITIZEN_STATUS_CODE']", { value: o.citizenship }),
          field("input[name$='CITIZEN_COUNTRY_CODE']", { value: "ALBANIA" }),
          field("select[name$='EXC_CODE']", { value: "X" }),
        ],
      },
      {
        title: "Fill Additional Info",
        fields: [
          field("select[name$='MNU_TYPE_CODE']", { value: o.mnuType }),
          field("input[name$='MNU']", { value: o.mnu }),
          field("input[name$='pTransPurpose$l2$pisChecked'][type='checkbox']", { checked: true }),
        ],
      },
      {
        title: "Fill Verify",
        fields: [field("input[name$='LAST_NAME']", { value: "SHOULD-NOT-WIN" })],
      },
    ],
  };
}
const scraped = {
  arn: "000111222",
  residence: { street: "123 Fake St", city: "Newark", cityLimits: "Yes", state: "DE", zip: "19713", county: "New Castle" },
};

test("sanitizeMnu strips special characters and uppercases", () => {
  assert.deepEqual(Buyer.sanitizeMnu("d123-456 78"), { value: "D12345678", changed: true });
  assert.deepEqual(Buyer.sanitizeMnu("ABC123"), { value: "ABC123", changed: false });
  assert.deepEqual(Buyer.sanitizeMnu(null), { value: "", changed: false });
});

test("classifyArn distinguishes I-94 and A-number by format", () => {
  assert.equal(Buyer.classifyArn("000111222"), "AR");
  assert.equal(Buyer.classifyArn("A123456789"), "AR");
  assert.equal(Buyer.classifyArn("1234567"), "AR");
  assert.equal(Buyer.classifyArn("123456789A1"), "I9");
  assert.equal(Buyer.classifyArn("12345678901"), "I9");
  assert.equal(Buyer.classifyArn("12345"), null);
  assert.equal(Buyer.classifyArn("AB1234567"), null);
});

test("parseMiddleName follows 4473 rules", () => {
  assert.deepEqual(Buyer.parseMiddleName("NMN", false), { mode: "nmn", value: "NMN" });
  assert.deepEqual(Buyer.parseMiddleName('"NMN"', false), { mode: "nmn", value: "NMN" });
  assert.deepEqual(Buyer.parseMiddleName('E "IO"', false), { mode: "io", value: "E" });
  assert.deepEqual(Buyer.parseMiddleName('e"IO"', false), { mode: "io", value: "E" });
  assert.deepEqual(Buyer.parseMiddleName("E", true), { mode: "io", value: "E" });
  assert.deepEqual(Buyer.parseMiddleName("Aio", false), { mode: "full", value: "Aio" });
  assert.deepEqual(Buyer.parseMiddleName("Edward", false), { mode: "full", value: "Edward" });
  assert.deepEqual(Buyer.parseMiddleName("Edward", true), { mode: "io", value: "E" });
  assert.deepEqual(Buyer.parseMiddleName("", false), { mode: "missing", value: "" });
});

test("parseDob validates and formats for NICS", () => {
  const dob = Buyer.parseDob("19910220");
  assert.deepEqual(dob, { year: 1991, month: 2, day: 20 });
  assert.equal(Buyer.formatDobForNics(dob), "2/20/1991");
  assert.equal(Buyer.parseDob("19910230"), null);
  assert.equal(Buyer.parseDob("02/20/1991"), null);
});

test("formatDate4473 is MM/DD/YYYY", () => {
  assert.equal(Buyer.formatDate4473(new Date(2026, 11, 6)), "12/06/2026");
});

test("normalize builds the buyer record from a non-citizen payload", () => {
  const p = makePayload();
  assert.equal(Buyer.validatePayload(p), null);
  const { buyer, warnings } = Buyer.normalize(p, scraped);

  assert.equal(buyer.lastName, "Tester"); // first occurrence wins, not the Verify page copy
  assert.equal(buyer.firstName, "Test");
  assert.deepEqual(buyer.middle, { mode: "io", value: "E" });
  assert.equal(buyer.suffix, "IV");
  assert.equal(buyer.weight, "228");
  assert.equal(buyer.ssn, "123456789");
  assert.deepEqual(buyer.dob, { year: 1991, month: 2, day: 20 });
  assert.equal(buyer.hispanic, false);
  assert.deepEqual(buyer.races, [2, 7]);
  assert.equal(buyer.citizenship, "F");
  assert.equal(buyer.citizenshipCountry, "ALBANIA");
  assert.deepEqual(buyer.arn, { type: "AR", number: "000111222", sanitized: false });
  assert.deepEqual(buyer.id, { type: "DL", number: "123456", sanitized: false });
  assert.deepEqual(buyer.purposes, [2]);
  assert.equal(buyer.residence.city, "Newark");
  assert.deepEqual(warnings, []);
  assert.equal(Buyer.displayName(buyer), "Test E Tester IV");
});

test("normalize: citizen ignores Q20; hyphenated ID is sanitized with a warning", () => {
  const { buyer, warnings } = Buyer.normalize(makePayload({ citizenship: "C", mnu: "D123-4567" }), scraped);
  assert.equal(buyer.arn, null);
  assert.deepEqual(buyer.id, { type: "DL", number: "D1234567", sanitized: true });
  // Informational: the extension already fixed it, so it doesn't hold up auto-continue.
  assert.deepEqual(warnings, [{ level: "info", text: "ID number had special characters removed." }]);
});

test("normalize: a partial SSN is dropped with a warning, never sent to NICS", () => {
  const p = makePayload();
  p.pages[0].fields.find((f) => /SSN/.test(f.id)).value = "123-45";
  const { buyer, warnings } = Buyer.normalize(p, scraped);
  assert.equal(buyer.ssn, "");
  assert.ok(warnings.some((w) => w.level === "manual" && /SSN/.test(w.text)));
});

test("normalize: malformed pages are skipped, not thrown on", () => {
  const p = makePayload();
  p.pages.push(null, "junk", { title: "no fields" });
  assert.equal(Buyer.normalize(p, scraped).buyer.lastName, "Tester");
});

test("normalize: non-citizen without Q20 warns", () => {
  const { buyer, warnings } = Buyer.normalize(makePayload(), { arn: "" });
  assert.equal(buyer.arn, null);
  assert.ok(warnings.some((w) => w.level === "manual" && /Q20/.test(w.text)));
});

test("normalize: NMN and blank middle names", () => {
  assert.equal(Buyer.normalize(makePayload({ middle: "NMN", io: false }), scraped).buyer.middle.mode, "nmn");
  const blank = Buyer.normalize(makePayload({ middle: "", io: false }), scraped);
  assert.equal(blank.buyer.middle.mode, "missing");
  assert.ok(blank.warnings.some((w) => w.level === "manual" && /Middle name/.test(w.text)));
});

test("warnings never contain buyer values", () => {
  const { warnings } = Buyer.normalize(makePayload({ citizenship: "C", mnu: "D123-4567" }), { arn: "" });
  assert.ok(warnings.length > 0);
  const joined = warnings.map((w) => w.text).join(" ");
  for (const secret of ["Tester", "D1234567", "123456789", "000111222"]) {
    assert.ok(!joined.includes(secret), `warning leaked ${secret}`);
  }
});

test("validatePayload rejects bad shapes", () => {
  assert.ok(Buyer.validatePayload(null));
  assert.ok(Buyer.validatePayload({ type: "Other", version: 2, pages: [{}] }));
  assert.ok(Buyer.validatePayload({ type: "FastBound", version: 3, pages: [{}] }));
  assert.ok(Buyer.validatePayload({ type: "FastBound", version: 2, pages: [] }));
});
