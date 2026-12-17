# FastBound ↔ Extension Handshake (protocol notes)

Our own description of the interface the FastBound web app expects from an autofill
extension. Sources: FastBound extension v2.0.5 behavior, the FastBound 4473 Edit page
bundle (`reference/edit-r4-bundle.js`), and a captured payload
(`reference/formData.*.json`). This documents the *contract* — do not copy their code.

## Pages

| Role | URL |
|---|---|
| Source — FastBound 4473 Edit | `https://cloud.fastbound.com/<account id>/Form4473s/R4/Edit/<form uuid>` |
| Destination — NICS E-Check (PEGA) | `https://www.cjis.gov/nics/PRServletSSO/<pega path>` (top-level URL contains `TabThread`; no iframes, see `design.md`) |

## 1. Handshake: "extension installed"

Extension content script on the 4473 page → `window.postMessage`:

```json
{ "fastBound": { "extension": { "installed": true, "manifest": { "version": "x.y.z", ... } } } }
```

What the page does with it (`onPageMessage` in the bundle):
- Requires `data.fastBound.extension.installed === true`.
- Reads `manifest.version` (logs it) — **must be present** or the page throws.
- **Does not check extension name or ID.** Any extension sending this message works.
- Builds the outgoing message(s), stores them URI-encoded in hidden inputs, then for each
  `.btn-bg-check-standard` element with `data-extension-allow-control=true` it hides the
  default button and wires up the button at `data-extension-button-selector`.
- It builds **two** variants of the message (same envelope, different `dataJson`) into
  two hidden inputs; which button uses which is set by `data-extension-data-selector`.
  TODO: identify what the second variant is (followup? different check type?).

Timing: the page's listener must be registered before our announcement is posted.
FastBound's extension posts at `document_idle`; we do the same. If the page ever loads
its listener late, we may need to re-announce (e.g. on a short retry or on request).

## 2. Buyer data message (page → extension)

On button click the page decodes the hidden input and calls `window.postMessage(msg)`:

```json
{
  "extensionType": "FastBound.Autofill",
  "extensionVersion": 2,
  "messageType": "SendBuyerDataToExtension",
  "dataJson": "<JSON string>"
}
```

**Correction from earlier notes:** at the postMessage level `dataJson` is a plain
`JSON.stringify` string, *not* URI-encoded (the URI-encoding is only on the hidden input,
and the page decodes it before posting). Parse with `JSON.parse(msg.dataJson)`.

Validate: ignore anything that isn't from `window` itself on the FastBound origin, and
doesn't match `extensionType` + `extensionVersion` + `messageType`.

### Decoded payload

```
{
  type: "FastBound", version: 2,
  title: string,                 // buyer display name, e.g. "Test Tester IV"
  backgroundCheckUrl: string,    // "https://www.cjis.gov/"
  pages: PageModel[]
}
PageModel {
  title, number, activeTabUrlRegex, fillDocumentUrlRegex, allFrames,
  markClicked, form4473EditUrl, errorReportUrl, loggedInUserEmail,
  alert: { before, after },
  fields: FieldModel[]
}
FieldModel {
  method: "querySelector" | "getElementById",
  id: string,              // selector, e.g. "input[name$='LAST_NAME']"
  value: string|number|null,
  checked: boolean|null,
  text: string|null,
  fireEvents: string[]|null,
  childFields: FieldModel[]
}
```

Observations from the captured payload:
- Pages: **Subject Data**, **Race and Ethnicity**, **Additional Info**, **Verify**.
- Every page has `number: 1` and the **same** NICS `fillDocumentUrlRegex`
  (`.../PRServletSSO/.*TabThread.*`). The URL can't tell you which NICS tab is showing;
  we must detect the tab from the DOM.
- `fireEvents` is null almost everywhere (only the Hispanic/Latino radio has `["click"]`).
  This is the root of the PEGA problem: FastBound sets values without simulating the user,
  and their payload gives no field-type hints.
- `value` types are inconsistent (weight is a number `228`, everything else a string).
- `<select>` fields use `value` (option value), not `text`.
- `childFields` is always empty — conditional/dependent fields are not modeled.

## 3. NICS field inventory (from payload)

Selectors match by `name` suffix (`name$=`); PEGA prefixes names with page context.

| Tab | Selector suffix | Control | Sample | Notes |
|---|---|---|---|---|
| Subject | `LAST_NAME`, `FIRST_NAME`, `MIDDLE_NAME` | text | | |
| Subject | `$pIOChecked` | checkbox | true | Probably "initial only" for middle name |
| Subject | `pCADENCE_CODE` | select | IV | Suffix (Jr/Sr/IV) |
| Subject | `STATE_CODE` (type=text) | text/autocomplete | DE | State of residence — PEGA autocomplete likely |
| Subject | `POB_CODE` (type=text) | text/autocomplete | BOLIVIA | Place of birth — autocomplete likely |
| Subject | `pHeightString` | text | 604 | ft+in |
| Subject | `pWeightString` | text | 228 | number in payload |
| Subject | `GENDER_CODE` | select | M | |
| Subject | `DOB` | text | 19910220 | yyyymmdd; may be masked/date-picker |
| Subject | `SSN` | text | | optional |
| Subject | `UPIN` | text | | optional |
| Race/Eth | `isHispanicOrLatino` value=false | radio | | |
| Race/Eth | `Race$l{n}$pisChecked` | checkbox list | l2, l7 | indexes into a PEGA repeating list |
| Race/Eth | `CITIZEN_STATUS_CODE` | select | F | **drives conditional fields** |
| Race/Eth | `CITIZEN_COUNTRY_CODE` | text/autocomplete | ALBANIA | appears when non-US citizen |
| Race/Eth | `EXC_CODE` | select | X | alien exception code; conditional |
| Addl Info | `MNU_TYPE_CODE` | select | DL | **drives conditional `MNU` field** |
| Addl Info | `MNU` | text | 123456 | only rendered after type is chosen |
| Addl Info | `pTransPurpose$l{n}$pisChecked` | checkbox list | l2 | transaction purpose |
| Verify | name fields + IO + cadence (repeat) | | | re-entry confirmation |

**Not in payload:** alien / admission number (and any second MNU). When
`CITIZEN_STATUS_CODE` is non-US, we show a warning that it must be entered by hand.

## 4. Design direction (fixes vs. FastBound)

1. **Field-type-aware input emulation.** Per control type, replay what a real user does:
   - text: focus → set value through the native value setter → `input` → `change` → blur
     (PEGA often listens on `change`/`blur`, and sometimes `keyup`).
   - select: focus → set `value` → `change` → blur.
   - checkbox/radio: real `click()` (so PEGA's handlers and `checked` stay in sync), only
     if the current state differs.
   - autocomplete (STATE/POB/COUNTRY): type, wait for the suggestion list, pick the match.
2. **Dependency-aware ordering.** Fill controlling fields first (citizenship, MNU type),
   then wait for PEGA's section refresh (MutationObserver / element appears) before filling
   dependent fields. Don't rely on fixed delays.
3. **Tab detection from DOM**, since all NICS tabs share one URL pattern.
4. **Verify after fill.** Re-read each control after PEGA settles; report anything that
   didn't stick.
5. **Manual-entry warnings** for data not in the payload (alien/admission number).
6. **PII handling.** Buyer data (SSN, DOB…) in `chrome.storage` — prefer
   `storage.session` (memory only, cleared on browser restart) and clear on completion
   or when the 4473 changes.

## Open questions

- What is the second `dataJson` variant on the 4473 page?
- Exact PEGA event handling per field — confirm on a live NICS session (or the
  `bgcheck.fastbound.net` mock if it's faithful).
- Does `MNU_TYPE_CODE` → `MNU` refresh re-render the whole section (stale element refs)?
- Which `CITIZEN_STATUS_CODE` values reveal which fields (country, EXC_CODE, alien #)?
