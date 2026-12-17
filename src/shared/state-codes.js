/**
 * U.S. state names → NICS/NCIC state codes. For the 50 states and DC these match USPS codes.
 * Territories are deliberately omitted (some NCIC codes differ from USPS); they fall back to
 * the NICS autocomplete popup.
 */
(function (root) {
  "use strict";

  const XRT = (root.XRT = root.XRT || {});

  const STATES = {
    ALABAMA: "AL", ALASKA: "AK", ARIZONA: "AZ", ARKANSAS: "AR", CALIFORNIA: "CA",
    COLORADO: "CO", CONNECTICUT: "CT", DELAWARE: "DE", "DISTRICT OF COLUMBIA": "DC",
    FLORIDA: "FL", GEORGIA: "GA", HAWAII: "HI", IDAHO: "ID", ILLINOIS: "IL", INDIANA: "IN",
    IOWA: "IA", KANSAS: "KS", KENTUCKY: "KY", LOUISIANA: "LA", MAINE: "ME", MARYLAND: "MD",
    MASSACHUSETTS: "MA", MICHIGAN: "MI", MINNESOTA: "MN", MISSISSIPPI: "MS", MISSOURI: "MO",
    MONTANA: "MT", NEBRASKA: "NE", NEVADA: "NV", "NEW HAMPSHIRE": "NH", "NEW JERSEY": "NJ",
    "NEW MEXICO": "NM", "NEW YORK": "NY", "NORTH CAROLINA": "NC", "NORTH DAKOTA": "ND",
    OHIO: "OH", OKLAHOMA: "OK", OREGON: "OR", PENNSYLVANIA: "PA", "RHODE ISLAND": "RI",
    "SOUTH CAROLINA": "SC", "SOUTH DAKOTA": "SD", TENNESSEE: "TN", TEXAS: "TX", UTAH: "UT",
    VERMONT: "VT", VIRGINIA: "VA", WASHINGTON: "WA", "WEST VIRGINIA": "WV", WISCONSIN: "WI",
    WYOMING: "WY",
  };

  const norm = (s) => String(s || "").toUpperCase().replace(/[^A-Z ]/g, " ").replace(/\s+/g, " ").trim();
  const codes = new Set(Object.values(STATES));

  XRT.StateCodes = {
    /** State name → code, or null. */
    codeFor(name) {
      return STATES[norm(name)] || null;
    },
    isCode(code) {
      return codes.has(String(code || "").toUpperCase());
    },
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = XRT.StateCodes;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
