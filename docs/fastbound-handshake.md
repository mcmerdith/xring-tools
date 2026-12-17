# FastBound ↔ extension interface (protocol notes)

Our own description of the interface the FastBound web app expects from an autofill
extension: how the 4473 page learns that an extension is installed, and what it hands over
when the user starts a background check.

Sources: the observed behavior of FastBound's extension (v2.0.5), the 4473 Edit page's script,
and a captured payload, all kept locally in `reference/` (not in the repository). This
documents the *contract* only. None of FastBound's code is used; how X-Ring Tools reads the
payload and fills NICS is in `design.md`.

## Pages

| Role | URL |
|---|---|
| Source: FastBound 4473 Edit | `https://cloud.fastbound.com/<account id>/Form4473s/R4/Edit/<form uuid>` |
| Destination: NICS E-Check (Pega) | `https://www.cjis.gov/nics/PRServletSSO/<pega path>` (the top-level URL contains `TabThread`; no iframes) |

## 1. Handshake: "extension installed"

The extension's content script on the 4473 page calls `window.postMessage` with:

```json
{ "fastBound": { "extension": { "installed": true, "manifest": { "name": "...", "version": "x.y.z" } } } }
```

What the page does with it:

- It requires `fastBound.extension.installed === true`.
- It reads `manifest.version`, which **must be present** (the page throws without it).
- It **does not check the extension's name or ID.** Any extension sending this message works.
- It builds the outgoing message(s), stores them URI-encoded in hidden inputs, then for each
  `.btn-bg-check-standard` element with `data-extension-allow-control=true` it hides the
  default button and wires up the button named by `data-extension-button-selector`.
- It builds **two** variants of the message (same envelope, different `dataJson`) into two
  hidden inputs; `data-extension-data-selector` says which button uses which. Only
  `#sellerExtensionData` is used here; what the other variant is for is not known.

Timing: the page's listener has to be registered before the announcement is posted. We post
at `document_idle`, which has been reliable. If the page ever registers its listener later
than that, the announcement would need repeating.

## 2. Buyer data message (page → extension)

When the user clicks the background check button, the page decodes the hidden input and calls
`window.postMessage(msg)`:

```json
{
  "extensionType": "FastBound.Autofill",
  "extensionVersion": 2,
  "messageType": "SendBuyerDataToExtension",
  "dataJson": "<JSON string>"
}
```

- At this level `dataJson` is a plain `JSON.stringify` string, *not* URI-encoded (the
  URI-encoding is only on the hidden input, and the page decodes it before posting).
- We accept the message only if it comes from the page's own `window`, on the FastBound
  origin, and matches `extensionType`, `extensionVersion` and `messageType`.

### Decoded payload

```
{
  type: "FastBound", version: 2,
  title: string,                 // buyer display name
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
  id: string,              // a selector, e.g. "input[name$='LAST_NAME']"
  value: string|number|null,
  checked: boolean|null,
  text: string|null,
  fireEvents: string[]|null,
  childFields: FieldModel[]
}
```

The payload is a script for FastBound's own extension: a list of NICS selectors and the value
to put in each. We don't replay it. We read the values out of it by selector suffix and build
our own buyer record (`design.md`, "Normalized buyer record").

Observations from the captured payload:

- Pages: **Subject Data**, **Race and Ethnicity**, **Additional Info**, **Verify**.
- Every page has `number: 1` and the **same** NICS `fillDocumentUrlRegex`
  (`.../PRServletSSO/.*TabThread.*`). The URL can't tell which NICS step is showing; that has
  to come from the page itself.
- `backgroundCheckUrl` is `https://www.cjis.gov/`, which often fails to load. We never open a
  URL from the payload; NICS is opened at a fixed address.
- `fireEvents` is null almost everywhere (only the Hispanic/Latino radio has `["click"]`), and
  there are no field-type hints: values are set without simulating a user, which Pega mostly
  ignores.
- `value` types are inconsistent (weight is a number, everything else a string).
- `<select>` fields use `value` (the option value), not `text`.
- `childFields` is always empty: conditional and dependent fields are not modeled.
- Countries (place of birth, citizenship) are sent as full **names**; states as 2-letter codes.

## 3. NICS fields in the payload

Selectors match by `name` suffix (`name$=`); Pega prefixes names with the page context.

| Step | Selector suffix | Control | Sample | Notes |
|---|---|---|---|---|
| Subject | `LAST_NAME`, `FIRST_NAME`, `MIDDLE_NAME` | text | | Middle name is `NMN` when there is none |
| Subject | `$pIOChecked` | checkbox | true | Middle name is an initial only |
| Subject | `pCADENCE_CODE` | select | IV | Suffix (Jr/Sr/IV) |
| Subject | `STATE_CODE` (type=text) | autocomplete | DE | State of residence |
| Subject | `POB_CODE` (type=text) | autocomplete | BOLIVIA | Place of birth: a name, where NICS stores a code |
| Subject | `pHeightString` | text | 604 | Feet and inches |
| Subject | `pWeightString` | text | 228 | A number in the payload |
| Subject | `GENDER_CODE` | select | M | |
| Subject | `DOB` | text | 19910220 | `yyyymmdd` |
| Subject | `SSN` | text | | Optional |
| Subject | `UPIN` | text | | Optional |
| Race/Eth | `isHispanicOrLatino` value=false | radio | | |
| Race/Eth | `Race$l{n}$pisChecked` | checkbox list | l2, l7 | Indexes into a Pega repeating list |
| Race/Eth | `CITIZEN_STATUS_CODE` | select | F | Shows or hides the country field |
| Race/Eth | `CITIZEN_COUNTRY_CODE` | autocomplete | ALBANIA | Non-citizens only; a name |
| Race/Eth | `EXC_CODE` | select | X | Visa exception |
| Addl Info | `MNU_TYPE_CODE` | select | DL | ID type (4473 Q26.a); enables the number field |
| Addl Info | `MNU` | text | 123456 | ID number |
| Addl Info | `pTransPurpose$l{n}$pisChecked` | checkbox list | l2 | Transaction purpose |
| Verify | name fields, IO, suffix (again) | | | Re-entry for confirmation |

**Not in the payload:**

- The alien / admission number (4473 Q20). NICS asks for it for non-citizens, in its own row
  ahead of the ID. We read it from the 4473 page.
- The residence address (4473 Q10), which NICS asks for when a check is delayed. Also read
  from the 4473 page.

## Open questions

- What the second `dataJson` variant on the 4473 page is for.
