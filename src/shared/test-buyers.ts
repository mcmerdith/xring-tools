/**
 * Made-up buyers for testing the autofill, one per group of features.
 *
 * Each is a payload in the shape FastBound sends (plus the two things read from the 4473 page:
 * Q20 and Q10), so a test buyer goes through exactly the code a real one does: validate,
 * normalize, fill. Dev Mode offers them in place of the 4473's own data, and the automated
 * tests run every one through every NICS step.
 *
 * Nothing here is a real person. Never submit one of these to NICS.
 */
import { FastBound } from "./xrt.ts";
import type { FastBoundPayload } from "./buyer.ts";
import type { Residence } from "./types.ts";

interface Spec {
  last: string;
  first: string;
  /** Middle name as FastBound sends it: a name, an initial, "NMN", or "". */
  middle: string;
  io?: boolean;
  suffix?: string;
  state: string;
  /** A state code or a country name. */
  placeOfBirth: string;
  height: string;
  weight: number;
  sex: string;
  /** yyyymmdd */
  dob: string;
  ssn?: string;
  upin?: string;
  /** Omitted: ethnicity not answered. */
  hispanic?: boolean;
  /** NICS Race list rows (1, 2, 4, 5, 6, 7). */
  races: number[];
  /** "C" citizen, "F" non-citizen. */
  citizenship: string;
  citizenshipCountry?: string;
  /** "Y" | "N" | "X" */
  visaException?: string;
  idType?: string;
  idNumber?: string;
  /** NICS Transaction Purpose list rows (1-16). */
  purposes: number[];
  /** 4473 Q20, as typed there. */
  arn?: string;
  residence: Residence;
}

export interface TestBuyer {
  id: string;
  /** Shown on the chooser. */
  label: string;
  /** What this buyer is there to exercise. */
  covers: string;
  payload: FastBoundPayload;
  /** What the extension reads from the 4473 page itself. */
  scraped: { arn: string; residence: Residence };
}

const field = (id: string, props: { value?: string | number; checked?: boolean }): object => ({
  method: "querySelector",
  id,
  value: props.value ?? null,
  checked: props.checked ?? null,
  fireEvents: null,
  text: null,
  childFields: [],
});

/** Only what was given: a field FastBound has no value for is left out, as FastBound does. */
const given = (items: (object | false | undefined | "")[]): object[] => items.filter((x): x is object => !!x);

function payloadFor(s: Spec): FastBoundPayload {
  return {
    type: FastBound.PAYLOAD_TYPE,
    version: FastBound.PAYLOAD_VERSION,
    pages: [
      {
        title: "Fill Subject Data",
        fields: given([
          field("input[name$='LAST_NAME']", { value: s.last }),
          field("input[name$='FIRST_NAME']", { value: s.first }),
          field("input[name$='MIDDLE_NAME']", { value: s.middle }),
          s.io && field("input[name$='$pIOChecked'][type='checkbox']", { checked: true }),
          s.suffix && field("select[name$='pCADENCE_CODE']", { value: s.suffix }),
          field("input[name$='STATE_CODE'][type='text']", { value: s.state }),
          field("input[name$='POB_CODE'][type='text']", { value: s.placeOfBirth }),
          field("input[name$='pHeightString']", { value: s.height }),
          field("input[name$='pWeightString']", { value: s.weight }),
          field("select[name$='GENDER_CODE']", { value: s.sex }),
          field("input[name$='DOB']", { value: s.dob }),
          s.ssn && field("input[name$='SSN']", { value: s.ssn }),
          s.upin && field("input[name$='UPIN']", { value: s.upin }),
        ]),
      },
      {
        title: "Fill Race and Ethnicity",
        fields: given([
          s.hispanic !== undefined && field(`input[name$='isHispanicOrLatino'][value='${s.hispanic}']`, { checked: true }),
          ...s.races.map((n) => field(`input[name$='Race$l${n}$pisChecked'][type='checkbox']`, { checked: true })),
          field("select[name$='CITIZEN_STATUS_CODE']", { value: s.citizenship }),
          s.citizenshipCountry && field("input[name$='CITIZEN_COUNTRY_CODE']", { value: s.citizenshipCountry }),
          s.visaException && field("select[name$='EXC_CODE']", { value: s.visaException }),
        ]),
      },
      {
        title: "Fill Additional Info",
        fields: given([
          s.idType && field("select[name$='MNU_TYPE_CODE']", { value: s.idType }),
          s.idNumber && field("input[name$='MNU']", { value: s.idNumber }),
          ...s.purposes.map((n) => field(`input[name$='pTransPurpose$l${n}$pisChecked'][type='checkbox']`, { checked: true })),
        ]),
      },
    ],
  };
}

const HOME: Residence = { street: "100 Example Way", city: "Newark", cityLimits: "Yes", state: "DE", zip: "19711", county: "New Castle" };

const buyer = (id: string, label: string, covers: string, spec: Spec): TestBuyer => ({
  id,
  label,
  covers,
  payload: payloadFor(spec),
  scraped: { arn: spec.arn ?? "", residence: spec.residence },
});

export const TEST_BUYERS: readonly TestBuyer[] = [
  buyer("citizen", "Citizen, full middle name", "The plain case: U.S. citizen born in a U.S. state, full middle name, SSN, driver's license, one race, one purpose.", {
    last: "Sample",
    first: "Alex",
    middle: "Jordan",
    state: "DE",
    placeOfBirth: "PA",
    height: "510",
    weight: 180,
    sex: "M",
    dob: "19850704",
    ssn: "123-45-6789",
    hispanic: false,
    races: [7],
    citizenship: "C",
    idType: "DL",
    idNumber: "1234567",
    purposes: [1],
    residence: HOME,
  }),
  buyer("initial", "Initial only, suffix, UPIN", "Middle initial with IO, a suffix, Hispanic with two races, UPIN, no SSN, and an ID number with punctuation that has to be removed.", {
    last: "Example",
    first: "Maria",
    middle: "L",
    io: true,
    suffix: "JR",
    state: "DE",
    placeOfBirth: "TX",
    height: "502",
    weight: 125,
    sex: "F",
    dob: "19991231",
    upin: "V1234567",
    hispanic: true,
    races: [2, 7],
    citizenship: "C",
    idType: "PI",
    idNumber: "ID-55-1234",
    purposes: [2],
    residence: { ...HOME, cityLimits: "No" },
  }),
  buyer("nmn", "No middle name, born abroad", "NMN, a citizen born in another country, and the Georgia trap: born in the country Georgia (GD) while living in the state GA. Passport, two purposes.", {
    last: "Placeholder",
    first: "Sam",
    middle: "NMN",
    state: "GA",
    placeOfBirth: "GEORGIA",
    height: "600",
    weight: 210,
    sex: "M",
    dob: "19700101",
    ssn: "987654321",
    hispanic: false,
    races: [1],
    citizenship: "C",
    idType: "PP",
    idNumber: "X1234567",
    purposes: [1, 2],
    residence: { street: "200 Sample Rd", city: "Atlanta", cityLimits: "Unknown", state: "GA", zip: "30301", county: "Fulton" },
  }),
  buyer("alien", "Non-citizen, A-number", "Non-U.S. citizen: country of citizenship, visa exception, an A-number in Q20 (typed with a dash) in row 1 and the ID in row 2.", {
    last: "Specimen",
    first: "Lucia",
    middle: "Elena",
    suffix: "III",
    state: "DE",
    placeOfBirth: "BOLIVIA",
    height: "505",
    weight: 140,
    sex: "F",
    dob: "19910220",
    hispanic: true,
    races: [4],
    citizenship: "F",
    citizenshipCountry: "BOLIVIA",
    visaException: "N",
    idType: "DL",
    idNumber: "7654321",
    purposes: [3],
    arn: "A-012345678",
    residence: HOME,
  }),
  buyer("i94", "Non-citizen, I-94 number", "Non-U.S. citizen with an 11-character I-94 admission number (type I9), a visa exception of Yes, middle initial, two races.", {
    last: "Mockson",
    first: "Arben",
    middle: "K",
    io: true,
    state: "DE",
    placeOfBirth: "ALBANIA",
    height: "511",
    weight: 175,
    sex: "M",
    dob: "19880615",
    hispanic: false,
    races: [5, 6],
    citizenship: "F",
    citizenshipCountry: "ALBANIA",
    visaException: "Y",
    idType: "PP",
    idNumber: "P0001234",
    purposes: [9],
    arn: "12345678A01",
    residence: HOME,
  }),
  buyer("names", "Long and punctuated names", "Apostrophe, hyphen and spaces in names, every race, several purposes, a country whose name has a space.", {
    last: "O'Sample-Example",
    first: "Mary Ann",
    middle: "De La Test",
    suffix: "II",
    state: "DE",
    placeOfBirth: "SOUTH KOREA",
    height: "411",
    weight: 99,
    sex: "F",
    dob: "20000229",
    ssn: "111223333",
    hispanic: true,
    races: [1, 2, 4, 5, 6, 7],
    citizenship: "C",
    idType: "DL",
    idNumber: "A1B2C3D4",
    purposes: [1, 2, 3, 16],
    residence: HOME,
  }),
  buyer("gaps", "Missing and unusable data", "Everything that has to be left for the user: blank middle name, no race or ethnicity, no ID, a partial SSN, no purpose, an unknown country, a non-citizen with no Q20. Each should be reported, and auto-continue should hold.", {
    last: "Incomplete",
    first: "Pat",
    middle: "",
    state: "DE",
    placeOfBirth: "ATLANTIS",
    height: "509",
    weight: 160,
    sex: "M",
    dob: "19800315",
    ssn: "12345",
    races: [],
    citizenship: "F",
    citizenshipCountry: "ATLANTIS",
    purposes: [],
    residence: HOME,
  }),
];
