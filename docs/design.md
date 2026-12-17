# X-Ring Tools — Design

Status: draft, pre-code. Sources: `reference/` captures (gitignored), `docs/fastbound-handshake.md`.

## Goals

1. On the FastBound 4473 Edit page, take the background-check data and open a NICS E-Check tab.
2. When a NICS step loads, auto-fill it correctly. This fixes FastBound's event emulation,
   order-of-operations, conditional fields, MNU rows and country codes.
3. On the NICS result page, copy the results back to the 4473:
   **Q27.a** = today (`MM/DD/YYYY`), **Q27.b** = NTN, **Q27.c** = response.
4. **Buyer data never persists.** It lives in memory only and is cleared when the job ends.

Non-goals: auto-saving the 4473, clicking Finish on NICS, POC states (later).

## Decisions

- Autofill runs automatically when a NICS step loads and an active Job exists.
- Continue is clicked only with the **Auto-continue** setting on, and only after a step fills
  with no problems (see "Popup and settings"). Never past Verify; never Finish.
- After a step fills (without auto-continue), the page scrolls back to the top.
- FFL verification radio (Subject Data) → **Yes**.
- No step 4 in practice. NICS numbers the steps internally as 1, 2, 3, 5.
- Country names → FBI/NCIC 2-letter codes (not ISO; e.g. Albania = `AA`).

## Flow

```
4473 tab  (cloud.fastbound.com/<acct>/Form4473s/R4/Edit/<uuid>)
  content/fastbound.js
   ├─ handshake: post {fastBound:{extension:{installed:true, manifest}}}
   ├─ user clicks "NICS Web" → page posts SendBuyerDataToExtension
   ├─ validate + parse payload; scrape Q20 (ARN) from DOM
   └─ build Job (normalized buyer record) → service worker
service worker
   ├─ Job → chrome.storage.session (RAM only); remember 4473 tabId
   └─ open NICS tab (https://www.cjis.gov/)
NICS tab  (www.cjis.gov/nics/...!ECheckPortal_TabThread_<n>)
  content/nics.js
   ├─ request Job from SW
   ├─ detect page: step 1/2/3/Verify, or Result page
   ├─ step: fill fields in dependency order, wait for Pega idle, verify, show status panel
   │        (user clicks Continue / Finish)
   └─ result: read NTN + status; when final → SW
service worker → 4473 tab: fill Q27.a/b/c, highlight. User clicks Save. Job cleared.
```

## Data handling (memory only)

- Job in `chrome.storage.session`, default access level (trusted contexts only). Content
  scripts receive data by messaging the SW.
- Never use `storage.local`/`sync`, `localStorage`, IndexedDB, or log PII to the console.
- Clear on: write-back done, 4473 tab closed, user cancels in the popup, or TTL (proposal: 30 min).
- One active Job at a time. A new "NICS Web" click replaces the previous Job.

## Normalized buyer record

Don't replay FastBound's selectors. Extract values from the payload by field suffix into our
own record, then fill using our own per-step field definitions.

| Record field | Source |
|---|---|
| last, first, middle, suffix | payload `LAST_NAME`, `FIRST_NAME`, `MIDDLE_NAME`, `pCADENCE_CODE` |
| middleInitialOnly | payload `$pIOChecked` |
| noMiddleName | derived: middle empty → NMN (confirm with the user) |
| stateOfResidence | payload `STATE_CODE` (USPS code, e.g. `DE`) |
| placeOfBirth | payload `POB_CODE` (country **name**, e.g. "BOLIVIA") → needs a code |
| heightFtIn, weight | `pHeightString` (`604`), `pWeightString` (number → string) |
| sex, dob | `GENDER_CODE`; `DOB` `yyyymmdd` → `M/d/yyyy` |
| ssn, upin | `SSN`, `UPIN` |
| hispanic | `isHispanicOrLatino` radio value |
| races | `Race$l{n}` indexes (see table) |
| citizenship | `CITIZEN_STATUS_CODE` `C` / `F` |
| citizenshipCountry | `CITIZEN_COUNTRY_CODE` (country **name**, e.g. "ALBANIA") → needs a code |
| visaException | `EXC_CODE` `Y` / `N` / `X` |
| idType, idNumber | payload `MNU_TYPE_CODE`, `MNU` = **Q26.a ID** (e.g. `DL`, `123456`) |
| arn, arnType | **4473 DOM Q20** (not in payload). Type inferred from format (below) |
| residence | **4473 DOM Q10** (street, city, city-limits Y/N, state, ZIP, county). Needed for the Delayed modal |
| purposes | `pTransPurpose$l{n}` indexes |

**MNU sanitizing (every MNU row: ARN *and* all ID types: DL, passport, state ID, military, …):**
NICS rejects special characters. Uppercase, then strip everything that isn't `A-Z0-9` (hyphens,
spaces, slashes…). FastBound passes hyphens through. Show the user when we've changed a value.

**ARN type from format** (after sanitizing):
- 11 alphanumeric characters → `I9` (I-94 admission number, e.g. `123456789A1` or all-numeric legacy)
- optional `A` prefix + 7–9 digits → `AR` (A-number / USCIS#). **Keep the `A`** if the 4473 has it.
- anything else → leave the type unselected, fill nothing, flag "enter manually"
- Test value `000111222` → `AR`.

**Middle name** (4473 rules: exactly one of a full middle name, `X "IO"`, or `"NMN"`).
FastBound sends `NMN` as the middle-name text.
- the middle name is `NMN` / `"NMN"` → click the **NMN checkbox only**. Don't type: NICS puts
  `NMN` into MIDDLE_NAME itself and disables both it and the IO checkbox (confirmed in the
  `P1 NMN` capture). Then check the field reads `NMN`.
- payload IO flag true, or the middle name matches `^[A-Z]\s*"?IO"?$` → **IO** with that initial
- otherwise → full middle name
- blank (invalid per 4473 rules, shouldn't happen) → fill nothing, flag "enter manually".

## 4473 page

- Handshake details: `fastbound-handshake.md`. The page checks only `installed === true` +
  `manifest.version`. Only `#sellerExtensionData` is used.
- **Q20 ARN:** a disabled input with no id. Find the `#sectionB-body` column whose leading
  text starts with `20.`, then read its `input.form-control`.
- **Q10 residence:** disabled inputs with no ids, under `#sectionB-body` (street, city,
  city-limits radio, ZIP, county; state is in the payload). Scrape by question/label text the
  same way as Q20. Exact markup still TBD.
- **Write-back** (`form#sellerForm`):

| Q | Element | How |
|---|---|---|
| 27.a | `#Q27A_Transmitted` (datetimepicker, `MM/DD/YYYY`) | value → `input`, `change`, `blur` (bubbling) |
| 27.b | `#Q27B_NicsStateTransactionNumber` (textarea) | value → `input`, `change` |
| 27.c | `input[name=Q27C_NicsResponse][value=Proceed\|Delayed\|Denied\|Cancelled]` | `.click()` |

- Don't overwrite non-empty Q27 values without confirming.
- No autosave. The user clicks **Save**, which also runs the duplicate-NTN check.
- Fallback source (not planned for v1): the "Manual Background Check" page
  (`/Form4473s/BackgroundNoFrames/<id>`) has a label/value table. It lacks the ID type/number,
  citizenship country, IO/NMN flags and status codes, so it can't replace the payload.

## NICS (Pega Cosmos)

### Page detection

There are no iframes, and the URL is identical on every page. Detect from the DOM:

| Page | Signal |
|---|---|
| Step 1 Subject Data | `input[name=TaskSectionReference][value=SearchRequestSubjectData]` |
| Step 2 Race and Ethnicity | `...[value=SearchReuestSubjectRaceAndEth]` (sic) |
| Step 3 Additional info | `...[value=SearchReuestAddInfo]` (sic) |
| Step 4 Verify | `...[value=VerifySearchInformationSFWrapper]` |
| Result | `input[name=Purpose][value=Confirm]` + `[data-node-id=ECheckAnotherRequestAddInfo]` |

Also `#ScreenFlowTabs a.current[title]`. Re-detect on DOM mutation, because steps render in place.

### Pega mechanics

- Listeners are delegated: `change` bubbles to `document.body`, focus/blur are captured,
  click/keyup are on `document`. FastBound's `new Event(x)` without `bubbles:true` never
  reaches them.
- Values are serialized from the DOM. When two elements share a name, the last one wins. Each
  checkbox has a hidden `"false"` twin that the real checkbox overrides.
- **Idle signal:** `div.document-statetracker[data-state-busy-status]` goes `busy` → `none`.
  Watch it with a MutationObserver and debounce.
- Fields with `data-change` refresh (Height, Weight, MNU type, IO/NMN, citizenship) re-render
  their section. Wait for idle, then **re-query** the DOM before the next field.

### Fill strategy: stacked bursts (speed)

Pega queues its own server actions, and every request serializes values from the DOM.
So each step:
1. puts **every** value in and fires every change in one burst, in dependency order, with no waits;
2. waits for idle **once**;
3. verifies every field and retries anything that didn't stick, one at a time (slow path).

Things that need a previous round trip come in a later burst:
- IO/NMN, after Middle Name has been processed
- Country of citizenship, after the Citizenship refresh shows it
- MNU numbers, after the type refresh enables them

**Places are written directly as codes**, with no search popup. State, POB and Country store
only the 2-letter code, so the code goes into the visible input plus its hidden twin. Codes are
resolved locally: an existing 2-letter value, `state-codes.js` (50 states + DC), or
`country-codes.js` (FBI table). Unresolvable names, or a direct write that doesn't stick, fall
back to the autocomplete popup.

### Fill primitives

| Control | Sequence |
|---|---|
| Text | focus → native value setter → `input` + `change` (bubbles) → blur. **The blur is required**: the field must really lose focus (`el.blur()` plus a `FocusEvent('blur')` fallback) |
| Date (DOB) | `M/d/yyyy`; remove stale `data-value`; then as text |
| Select | check the option exists → focus → set → `change` (bubbles) → blur → wait idle |
| Checkbox / radio | if the state differs: `el.click()` → wait idle |
| AutoCompleteAG (State, POB, Country) | focus → type the name → `keyup`/`input` → wait for results rows `tr[data-gargs]` → click the row whose description matches → wait idle → verify the stored code |

**Country codes:** the NICS autocomplete rows contain both the code and the description
(`data-gargs=["AA"]`, cells `AA` / `Albania`). Plan A: type the country name and pick the row
whose description matches (case- and space-insensitive). No table to maintain. Plan B: a bundled
static name→code table built from `reference/nics-country-codes-01.pdf` (the FBI country code
reference the user supplied). Used to check the selected code, and as a fallback when no popup row
matches exactly (e.g. FastBound's spelling differs from NICS's description). The test record shows POB stored as `BOLIVIA` (a name), which is the same bug.

### Step 1 — Subject Data

Order:
1. FFL verification → `input[name$='pFFLVerification'][value='Yes']` click.
2. Last, First.
3. Middle-name block:
   - NMN case: click the NMN checkbox → wait. Don't type.
   - IO case: fill `MIDDLE_NAME` with the initial using the **full text sequence including
     blur** (the field must lose focus) → wait idle → click IO → wait → re-query → check that
     `InitialOnlyMiddleName` holds the initial. NICS carries the value between MIDDLE_NAME and
     InitialOnlyMiddleName in both directions, but only if the events including blur fired first.
     Without the blur the behavior is erratic (the user verified this live).
   - Otherwise: fill `MIDDLE_NAME`.
4. Suffix (select).
5. State (autocomplete) and POB (autocomplete, name → code).
6. Height → wait. Weight → wait (both re-render the section).
7. Sex, DOB, SSN, UPIN.

Selector notes: State and POB have a hidden twin with the same name, so use `[type=text]`.
The IO field name is `...$pSearchRequest$pInitialOnlyMiddleName`.

### Step 2 — Race and Ethnicity

1. Hispanic radio (`isHispanicOrLatino` `true`/`false`) click → wait.
2. Race checkboxes `...$pRace$l{n}$pisChecked`:
   `l1` Asian, `l2` Black/African American, `l4` American Indian/Alaskan Native,
   `l5` Middle Eastern/North African, `l6` Native Hawaiian/Pacific Islander, `l7` White (no `l3`).
3. Citizenship `CITIZEN_STATUS_CODE` (`C`/`F`) → wait (server refresh).
4. If `F`: Country of Citizenship (autocomplete → code). It has no hidden twin. Country 2/3 are optional.
   If `C`: the country field stays in the DOM but is hidden (`display:none`), so skip it.
5. `EXC_CODE` (`Y`/`N`/`X`). It defaults to `X` "Not Answered" for citizens.

### Step 3 — Additional info

MNU rows (`...$pSubject$pMiscNo$l{n}$p...`):
- **Non-citizen:** row `l1` = ARN, type options only `AR` (Alien Reg / USCIS) or `I9`
  (Non-Immigrant Admissions). Row `l2` = standard ID (type list below; number disabled until a
  type is chosen).
- **Citizen:** one row `l1` = standard ID. Its type list is the full list, including `AR`/`I9`
  (confirmed in the `P3 US Citizen` capture).
- For each row: set type → wait (refresh thisSection) → re-query → fill number (maxlength 30).
- FastBound's `[name$='MNU_TYPE_CODE']` hits row `l1` first, so for non-citizens it puts the
  DL into the ARN row. Always select by row index.
- ID types: `DL` Driver's License/State ID, `PP` Passport, `PI` State ID (non-DL), `AF`/`AS`/`MC`/`NS`/`CG`
  military, `VA`, `SS`, `OA`, `FN`, `MD`, `PS`, `CI`, `MP`.

Transaction purpose checkboxes `...$pPurge$pTransPurpose$l{n}$pisChecked`:
`l1` hand gun, `l2` long gun, `l3` other (frame/receiver), `l4`–`l6` pre-pawn, `l7`–`l9` redemption,
`l10`–`l15` private sale / returned to seller, `l16` firearm handlers check.

### Step 4 — Verify

Re-entry fields live directly on `pyWorkPage`: `$PpyWorkPage$pLAST_NAME`, `$pFIRST_NAME`,
`$pMIDDLE_NAME`, `$pInitialOnlyMiddleName`, `$pIOChecked`, `$pNMNChecked`, `$pCADENCE_CODE`.
Use the same middle-name order as step 1. The final button is labelled **Finish**; we don't click it.

### Result page

- **NTN:** in `[data-node-id=ECheckAnotherRequestAddInfo]`, the `.content-item.content-field`
  whose `.field-caption` = "NTN" → `.field-item span`. Cross-check against the success sentence
  `.flex-paragraph strong`. It's present on first render.
- **Status:** `[data-node-id=ShowDerivedNTNStatus] [class*=ntn-status-]`. Read the class suffix
  and `textContent`. Don't use `innerText`, because CSS uppercases it.

| NICS status | → Q27.c |
|---|---|
| Proceed | Proceed |
| Delayed | Delayed |
| Denied | Denied |
| Canceled | Cancelled |
| New, Open, Researching, Submitted to State | not final; don't write |
| Expired | no mapping; warn |

- There's no auto-poll. **The user clicks Retrieve Status**
  (`button[name^=ECheckRetrieveInfoButtonAddInfo_]`), which Ajax-refreshes the section and may
  `alert()` "currently being worked on". We only observe.
- Observe `[data-node-id=ECheckAnotherRequestAddInfoCaseWrapper]`, which survives refreshes.
- Sanity check: the result page's First/Last Name should match the Job before writing back.
- NTN validation is soft: typically 9 alphanumeric characters (no published format).
  Warn if it doesn't match `^[A-Z0-9]{9}$`, but never block.

**Write-back timing**

| Observed status | Action |
|---|---|
| New | wait (the user hasn't retrieved a status yet) |
| Researching | write **Q27.a** (today) + **Q27.b** (NTN); keep observing |
| Proceed / Denied / Canceled | write Q27.a + b if not already written, then **Q27.c**; end Job |
| Delayed | handle the Delayed modal (below), write Q27.a + b + **Q27.c = Delayed**; end Job |
| Submitted to State | same as Researching (shouldn't occur; Delaware isn't a POC state) |
| Open | do nothing. Only appears after 3 days on the separate "Check NTN Status" page; Delaware Brady rules apply |
| Expired | warn; no write |

**Delayed modal:** on Delayed, NICS pops up a modal that requires the buyer's **residential
address (4473 Q10)**. Auto-fill it from `residence`. The same rule applies: never click its submit.
Markup not yet captured.

## Popup and settings

The toolbar popup (`src/popup/`) is the status panel and the only settings UI (no options page).

- **Status:** buyer name, NICS progress (step n/4 and filling / filled / needs attention, then
  the result status), NTN, which Q27 fields have been written, and the job's expiry. Buttons to
  focus the NICS or 4473 tab, and "Cancel check" (two clicks) → `JOB_CLEAR`.
- Progress comes from `nics.js` via `NICS_PROGRESS` `{step, state, problems}` (no buyer data);
  the SW keeps it on the job. The popup listens to `storage.session` changes for live updates.
- **Feature flags** (`src/shared/settings.js`): stored in `chrome.storage.local`. They aren't
  form data, so they may persist. Unknown keys and non-booleans are dropped on load.
  - `autoContinue` (default off): after a step fills with no `failed`/`manual` items, wait for
    idle and click the button whose text is exactly "Continue". Continue and Finish share
    the same Pega action, so the match is by text. Never on Verify. If NICS stays on the same
    step (a validation error), the banner says so. Informational notes ("special characters
    removed", see `Buyer.isInfoWarning`) don't block it.
  - `fillUpin` (default off): temporary, until real UPINs are in use.

## Manifest

- Content scripts: `fastbound.js` on `.../Form4473s/R4/Edit/*`; `nics.js` on `www.cjis.gov/nics/*` (top frame).
- Permissions: `storage`, `alarms`. Hosts: `cloud.fastbound.com`, `www.cjis.gov/nics`.

## Open questions

1. **Delayed modal**: can't be produced on demand. Build it defensively (find the address
   fields by label inside the modal, fill only when confident, otherwise show the Q10 values
   for copy/paste), and refine it on the first real Delayed result.
2. Q10 markup on the 4473 page: still to be confirmed against the capture.
3. "Check NTN Status" page: out of scope for v1.
