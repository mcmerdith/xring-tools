# X-Ring Tools — Design

Status: implemented; this describes the code as it is. Sources: `reference/` captures
(gitignored), `fastbound-handshake.md`. Setup and commands: `../README.md`.

## Goals

1. On the FastBound 4473 Edit page, take the background-check data and open a NICS E-Check tab.
2. When a NICS step loads, auto-fill it correctly. This fixes FastBound's event emulation,
   order-of-operations, conditional fields, MNU rows and country codes.
3. On the NICS result page, copy the results back to the 4473:
   **Q27.a** = the date of the first write-back (`MM/DD/YYYY`), **Q27.b** = NTN (both as soon
   as NICS shows an NTN), **Q27.c** = response (once the user retrieves one).
4. On the NICS "Check NTN Status" page, take a final response from a row and put it on the
   buyer's 4473: Q27.c, or Q27.d when it follows a Delayed.
5. A result whose 4473 isn't open is **held** and written when that 4473 is next opened.
6. **Buyer data never persists.** It lives in memory only; the buyer record is cleared when the
   Job ends, a held result when it is written or discarded, everything when the browser closes.
7. Several checks can run side by side, each tied to its own 4473 and NICS tab.

Non-goals: auto-saving the 4473, clicking Finish on NICS, POC states (later).

## Decisions

- Autofill runs automatically when a NICS step loads and the tab has a Job (see "Jobs").
- Continue is clicked only with the **Auto-continue** setting on, and only after a step fills
  with no problems (see "Popup and settings"). Never past Verify; never Finish.
- After a step fills (without auto-continue), the page scrolls back to the top.
- FFL verification radio (Subject Data) → **Yes**.
- No step 4 in practice. NICS numbers the steps internally as 1, 2, 3, 5.
- Country names → FBI/NCIC 2-letter codes (not ISO; e.g. Albania = `AA`).

## Source layout and build

- The source is TypeScript ES modules in `src/` (`shared/`, `content/`, `background/`,
  `popup/`, `options/`), plus `src/manifest.json` and the HTML/CSS.
- `pnpm build` (`tools/build.js`, esbuild) bundles each entry point into one classic script
  and copies the static files into `build/`. **Load unpacked from `build/`**, and rebuild +
  reload the extension after every change. `build/` is not committed.
- `pnpm typecheck` (`tsc --noEmit`, strict), `pnpm lint`, `pnpm test` (builds first: the
  DOM and service-worker tests run the built bundles), `pnpm check` (all three).
- `pnpm run package` runs the checks, then zips `build/` into `dist/` for the Web Store
  (`tools/package.js`; it refuses a build with broken references, TypeScript sources or
  scripts that don't parse, and won't overwrite an existing version's zip without `--force`).
- Message shapes and the Job/buyer types are in `src/shared/types.ts`.

### Tests (`tests/`, `node --test`)

| File | Covers | How |
|---|---|---|
| `buyer`, `nics-status`, `settings`, `country-codes` | payload → buyer record, status → Q27 decision, flags, FBI codes | import the `.ts` modules directly |
| `test-buyers` | each Dev Mode test buyer reads as it claims to, and together they cover every payload feature | import the `.ts` modules directly |
| `service-worker` | Jobs: who may ask for what, binding, restart/reject, cap, expiry, write-back, finding the 4473; held results and their delivery | built bundle in a `vm` context with a fake `chrome` |
| `nics.dom` | page detection, filling each step, every test buyer through every step (checked field by field), auto-continue, chooser, result reporting, Check NTN Status rows, banner buttons | built bundle in jsdom against the stand-in NICS pages |
| `fastbound.dom` | handshake, payload hand-off, the Dev Mode test-buyer chooser, restart prompt, Q27 write-back, the merged Replace/Keep question, Q27.c or Q27.d placement, matching a held result to the form | built bundle in jsdom against the stand-in 4473 |
| `nics-sametab` | `window.open` wrapper | built bundle in jsdom |
| `popup.dom` | popup job list, buttons, cancel, settings; options page and its test-buyer list | built pages in jsdom |
| `ui.dom` | banner, modal questions, Dev Mode strip, title pinning | imports `ui.ts` against a jsdom document |
| `package` | what the zip contains and what stops it being built | runs the tool on made-up build folders |

The NICS and 4473 DOM tests run against `tests/fixtures/`: stand-ins for the saved pages, cut
down to the elements the extension reads or fills (wrappers, scripts, styles and page chrome
removed) and with every name, NTN, account number and address replaced by made-up values. They
were produced from the captures in `reference/` (gitignored) by `reference/make-fixtures.mjs`,
which stays there with them; when a page changes or a new one is captured, re-run it or edit
the fixture by hand, and check the result holds nothing real before committing it. Pega itself doesn't run in jsdom, so server refreshes
and the autocomplete popup are simulated or not exercised; those need a live check.

## Flow

```
4473 tab  (cloud.fastbound.com/<acct>/Form4473s/R4/Edit/<uuid>)
  content/fastbound.ts
   ├─ handshake: post {fastBound:{extension:{installed:true, manifest}}}
   ├─ user clicks "NICS Web" → page posts SendBuyerDataToExtension
   ├─ validate + parse payload; scrape Q20 (ARN) and Q10 (residence) from DOM
   └─ normalized buyer record + warnings → service worker
service worker
   ├─ Job → chrome.storage.session (RAM only); remember 4473 tabId
   └─ open NICS tab (https://www.cjis.gov/nics/PRServletSSO)
NICS tab  (www.cjis.gov/nics/...!ECheckPortal_TabThread_<n>)
  content/nics.ts
   ├─ detect page: step 1/2/3/Verify, Result page, or Check NTN Status list
   ├─ search form shows: ask the SW for this tab's Job (JOB_CLAIM; binds a waiting Job)
   ├─ step: confirm with the SW that the Job is still this tab's, then fill in stacked
   │        bursts, wait for Pega idle, verify, show a banner (user clicks Continue / Finish)
   ├─ result: read NTN + status → SW (with the Job id); fill the Delayed address modal
   └─ Check NTN Status: each row with a final response → SW (NTN, name, status, create date)
service worker
   ├─ NTN known, no response yet → write Q27.a/b to the 4473 (reopened once if it is closed)
   └─ final response → the Job becomes a held result; deliver it to the 4473 now, or when a
      matching 4473 page loads (FORM_READY)
4473 tab: fill Q27.a/b/c (or d), highlight. User clicks Save.
```

## Jobs

Several checks can be active at once (e.g. one is Researching while the next is started).

- **One Job per 4473**, matched by form URL; at most `MAX_JOBS` (5) at a time, a sixth is
  refused with a message.
- **"NICS Web" clicked again on a 4473 that has a Job:**
  - not submitted yet → the SW answers `code: "in-progress"` and the 4473 shows a modal:
    "A NICS check is in progress for this 4473. Restart the check with the current 4473
    data?" Restart sends the data again with `restart: true`; the old Job is replaced (the
    NICS tab that had it is told it is stale) and a new NICS tab opens.
  - submitted → refused (`code: "submitted"`): "A NICS check has already been submitted for
    this 4473." The existing Job has to be cancelled in the popup first.
- **Binding to a NICS tab** (`claimJob` in the SW, `JOB_CLAIM` from `nics.ts`). A Job starts
  out *waiting* (`nicsTabId: null`) and is bound when autofill starts:
  - a tab asks once per search form, and once on a result page (to get its Job back after a
    reload);
  - a tab that already has an unsubmitted Job gets it back;
  - otherwise, only on the first step, a waiting Job is bound: the one "NICS Web" opened this
    tab for (`openedTabId`), else the only one waiting. With several waiting, the SW returns
    their names and the NICS page shows a modal chooser; nothing is filled until the user
    picks one (or "None of them").
  - from then on only that tab may report for the Job (`NICS_PROGRESS`, `NICS_RESULT`,
    `JOB_ACTIVE`); anyone else gets `stale: true`.
  - if the tab closes before the search is submitted, the Job waits again. The same happens,
    when another tab asks for a Job, to Jobs whose tab is no longer on NICS.
  - the binding shows in the tab title ("<buyer> - E-Check") and in the popup.
- **Submitted** (`job.submitted`): set when the tab reports the result page. No more filling
  for this buyer; a search form that appears in that tab afterwards is a new search and may
  take another waiting Job. A submitted Job is never offered to another tab.
- **Expiry:** 60 minutes from the start (NICS can take a full 30 minutes to return a status),
  starting over when the search is submitted. One alarm, set for the earliest expiry; expired
  Jobs are also dropped whenever the Jobs are read.
- A Job ends on: a final response (it becomes a held result, see below), cancel in the popup,
  or expiry. Closing the 4473 tab does not end it, before or after submission: the 4473 is
  found or reopened when there is something to write back (see "Finding the 4473").

## Held results

A final response is never lost because its 4473 wasn't there to take it.

- A **held result** (`HeldResult`, `StorageKey.RESULTS`) is the least that Q27 needs: the name
  as NICS or the 4473 shows it, NTN, response, the date for Q27.a, the day it was retrieved
  (for Q27.d), and the 4473's URL when it is known. No buyer record.
- Created in two places: the result page reporting a final status (the Job is removed and its
  form URL carried over), and a Check NTN Status row with a final response (see that section).
- **Delivery** (`deliver` in the SW): send it to the tab showing its 4473. If the 4473 takes
  it, the result is done and removed; if the response's own field could not be filled (Q27.c or
  Q27.d reported `missing`), it stays held and is tried again when the page next loads. If the 4473 is asking the user something first, it stays
  until the answer comes back (`RESULT_SETTLED`; only the asking tab's answer counts). If no
  tab can take it, it stays held.
- **Every 4473 page reports when it loads** (`FORM_READY` with its own URL). The SW then
  writes that form's Job values (Q27.a/b) and offers it each held result that is addressed to
  it or to no form at all (unless another 4473 tab is asking the user about that result); the 4473 decides whether an unaddressed one is its own (see
  "4473 page").
- Kept until written, discarded in the popup, or the browser closes. No expiry: the user may
  come back to the 4473 hours later. At most `MAX_RESULTS` (20); the oldest goes first.
- **Who decides what.** The NICS scripts pass on what a page shows, as read. The SW works out
  whether there is a response in it and which 4473 it is addressed to, if any. Everything
  about writing is the 4473's: is this result mine, does the response go in Q27.c or Q27.d,
  and may a value be replaced. Nothing is remembered about earlier writes: a response seen
  again is passed on again, and a 4473 that already has it answers `unchanged`.
- The popup lists them ("Result waiting") with **Open the 4473** (when it is known) and
  **Discard** (two clicks: NICS shows a retrieved response only once); the badge counts them
  with the Jobs.

## Data handling (memory only)

- Jobs and held results in `chrome.storage.session`, access level `TRUSTED_CONTEXTS` (set explicitly). Content
  scripts receive data by messaging the SW.
- Never use `storage.local`/`sync`, `localStorage`, IndexedDB, or log PII to the console.
- Only the NICS tab that takes a Job receives its buyer record. The chooser gets names only.
- A NICS tab keeps its own copy of its Job, so the SW's copy going away is not enough:
  - before filling each step the tab asks the SW whether the Job is still its own
    (`JOB_ACTIVE`), and drops its copy (and says so) if not;
  - every `NICS_PROGRESS` / `NICS_RESULT` carries the Job id; the SW answers a missing,
    unknown or other tab's id with `stale: true`, which also makes the tab drop its copy;
  - once the result page shows, the tab keeps only the name and residence; on a final status,
    nothing.
- The popup never receives a buyer record, only display names.
- The SW runs everything that touches the Jobs one at a time (a promise queue), so a slow Q27
  write can't bring back a Job that was cancelled meanwhile.

## Normalized buyer record

Don't replay FastBound's selectors. Extract values from the payload by field suffix into our
own record, then fill using our own per-step field definitions.

`BuyerRecord` in `src/shared/types.ts`, built by `Buyer.normalize` (`src/shared/buyer.ts`).
The payload is validated first (`Buyer.validatePayload`); malformed pages are skipped.

| Record field | Source |
|---|---|
| `lastName`, `firstName`, `suffix` | payload `LAST_NAME`, `FIRST_NAME`, `pCADENCE_CODE` |
| `middle` `{mode, value}` | payload `MIDDLE_NAME` + `$pIOChecked` / `$pNMNChecked`; mode `full`, `io`, `nmn` or `missing` (rules below) |
| `stateOfResidence` | payload `STATE_CODE` (USPS code, e.g. `DE`) |
| `placeOfBirth` | payload `POB_CODE`: a 2-letter state code, or a country **name** (e.g. "BOLIVIA") resolved to a code at fill time |
| `height`, `weight` | `pHeightString` (`604`), `pWeightString` (number → string) |
| `sex`, `dob` | `GENDER_CODE`; `DOB` `yyyymmdd` → `{year, month, day}`, filled as `M/d/yyyy` |
| `ssn`, `upin` | `SSN` (digits only; anything but 9 digits is dropped and flagged), `UPIN` |
| `hispanic` | `isHispanicOrLatino` radio value |
| `races` | `Race$l{n}` indexes (see Step 2) |
| `citizenship` | `CITIZEN_STATUS_CODE` `C` / `F` |
| `citizenshipCountry` | `CITIZEN_COUNTRY_CODE` (country **name**, e.g. "ALBANIA"), resolved to a code at fill time |
| `visaException` | `EXC_CODE` `Y` / `N` / `X` |
| `id` `{type, number, sanitized}` | payload `MNU_TYPE_CODE`, `MNU` = **Q26.a ID** (e.g. `DL`, `123456`) |
| `arn` `{type, number, sanitized}` | **4473 DOM Q20** (not in the payload). Type inferred from the format (below) |
| `residence` | **4473 DOM Q10** (street, city, city limits, state, ZIP, county). Needed for the Delayed modal |
| `purposes` | `pTransPurpose$l{n}` indexes |

Alongside the record come **warnings** `{level, text}`: `manual` (the user must enter or
check something; stops auto-continue) or `info` (already corrected, e.g. special characters
removed). They name fields, never buyer values.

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
- **Q10 residence:** disabled inputs with no ids, under `#sectionB-body`. Find the
  `.form-group` whose heading starts with `10.`, then read each column by its label text
  (number and street, city, state, ZIP, county; city limits from the checked radio's label).
- **Write-back** (`form#sellerForm`):

| Q | Element | How |
|---|---|---|
| 27.a | `#Q27A_Transmitted` (datetimepicker, `MM/DD/YYYY`) | value → `input`, `change`, `blur` (bubbling) |
| 27.b | `#Q27B_NicsStateTransactionNumber` (textarea) | value → `input`, `change` |
| 27.c | `input[name=Q27C_NicsResponse][value=Proceed\|Delayed\|Denied\|Cancelled]` | `.click()` |
| 27.d | `input[name=Q27D_NicsDelayedResponse][value=Proceed\|Denied\|Cancelled]`, disabled until 27.c is Delayed | wait for it to be enabled, then `.click()` |
| 27.d date | `#Q27D_ProceedDate` / `#Q27D_DeniedDate` / `#Q27D_CancelledDate` (`type=date`, `YYYY-MM-DD`) | the day the response was retrieved; only if empty |

- **Anything that doesn't match gets a Replace prompt.** A non-empty Q27 value is never
  overwritten: it is reported as `pending` and a modal on the 4473 (`UI.ask`: dimmed page,
  centered dialog) shows both values with Replace / Keep buttons. It can't be dismissed
  without answering. No `window.confirm()`: the 4473 tab is in the background when results
  arrive, and Chrome suppresses dialogs there.
  - **Conflicts are merged into one question.** A conflict that arrives while another is still
    unanswered (Q27.a/b at NTN time, then Q27.c when the response is retrieved) joins the same
    dialog as another line; with several there are also Replace all / Keep all.
  - "Keep" is remembered for that page, so the same NICS value arriving again reports `kept`
    instead of asking twice.
- **Where the response goes** (`placeQ27`). From the result page it is the initial response:
  Q27.c. From Check NTN Status (`place: "ask"`) nothing is assumed:
  - what Q27 holds only counts if it is about this check: with a different NTN in Q27.b (a
    re-run) the question below is asked, and each differing value gets its Replace prompt;
  - Q27.a, b and c all filled and c is Delayed → Q27.d, with the retrieval date;
  - all filled and c already is this response → nothing to place;
  - anything blank → ask "Is this the initial response, or a response received after a status
    of Delayed?": **Initial response (27.c)** fills a/b/c; **Response after a delay (27.d)**
    fills a/b, sets c to Delayed and puts the response and date in d; **Cancel** leaves the
    result held;
  - c holds a different final response → the same question with a warning that this should not
    happen; the choice is required and replaces Q27.c.
- **Whose result is it** (`writeQ27`). A write addressed to this form's URL is taken. One with
  no URL (a Check NTN Status row with no Job behind it) is taken if Q27.b holds its NTN;
  otherwise, if the name matches the buyer on the page (`sameSubject`: NICS lists
  "LAST, FIRST MIDDLE"; the last and first names must both be in the 4473's name, initials
  ignored; middle name and suffix not compared, since where NICS puts the suffix is not
  known), the 4473 asks "Is this result for this 4473?" first, showing both sides in full
  (NICS: name, NTN, date submitted, response; 4473: name, Q27.a, Q27.b); otherwise it
  answers `code: "no-match"` and the result stays held.
- **Every write carries everything known so far** (date, NTN, and the response once final),
  not only what is new: the 4473 page may have been reloaded or reopened since the last write,
  losing values that were never saved. Fields already holding the value report `unchanged`.
  The date is fixed at the first write (`job.date`).
- **Finding the 4473**: try the tab it was last seen in; then any other tab showing that form
  URL (`tabs.query`). If there is none (closed, or navigated away: the content script answers
  `code: "wrong-form"` or not at all), reopen the form URL once in a background tab and stop
  there: nothing waits for it. When the page loads it sends `FORM_READY` and gets what is
  waiting, whether that takes a second or a FastBound sign-in first. Meanwhile the NICS banner
  says the result is being held. A result with no form URL is offered to every open 4473. The
  form URL was validated as a FastBound 4473 Edit URL, and as the sender's own, when the Job
  started.
- After a write the NICS banner has a **Go to the 4473** button (`TAB_FOCUS` → the SW
  switches to that tab, only if it shows a 4473).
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
resolved locally: an existing 2-letter value is used as it is, and anything longer is a country
name looked up in `country-codes.ts` (FBI table). FastBound sends states as 2-letter codes and
countries as full names, so state names are never looked up ("GEORGIA" is the country, `GD`).
State of Residence takes a 2-letter code only. Unresolvable names, or a direct write that
doesn't stick, fall back to the autocomplete popup.

### Fill primitives

| Control | Sequence |
|---|---|
| Text | focus → native value setter → `input` + `change` (bubbles) → blur. **The blur is required**: the field must really lose focus (`el.blur()` plus a `FocusEvent('blur')` fallback) |
| Date (DOB) | `M/d/yyyy`; remove stale `data-value`; then as text |
| Select | check the option exists → focus → set → `change` (bubbles) → blur → wait idle |
| Checkbox / radio | if the state differs: `el.click()` → wait idle |
| AutoCompleteAG (State, POB, Country) | focus → type the name → `keyup`/`input` → wait for results rows `tr[data-gargs]` → click the row whose description matches → wait idle → verify the stored code |

The autocomplete sequence is the fallback for places only (see "Places are written directly as
codes" above); its rows carry both the code and the description (`data-gargs=["AA"]`, cells
`AA` / `Albania`), and the row is matched on the description, ignoring case and spacing.

**Country codes:** `src/shared/country-codes.ts` is a name→code table generated by
`tools/build-country-codes.js` from the FBI country code reference
(`reference/nics-country-codes-01.pdf`). FastBound's own extension typed the country *name*
into the code field (its test record shows POB stored as `BOLIVIA`), which is the bug this
replaces.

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

1. Race checkboxes `...$pRace$l{n}$pisChecked`, **first**: the list re-renders on every
   change, and a box clicked after the Ethnicity radio occasionally came back unchecked.
   `l1` Asian, `l2` Black/African American, `l4` American Indian/Alaskan Native,
   `l5` Middle Eastern/North African, `l6` Native Hawaiian/Pacific Islander, `l7` White (no `l3`).
2. Hispanic radio (`isHispanicOrLatino` `true`/`false`) click.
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
- The result page always shows an NTN, a status and the buyer's name. If one can't be read,
  nothing is sent and the banner says so.
- A write from the result page is **addressed** to the Job's 4473, and only an addressed write
  from here puts a response in Q27.c without asking. What makes it addressed is the Job: the
  report must come from the Job's NICS tab and the page's First and Last Name must match the
  Job's buyer (checked in the SW, which alone has the buyer record).
- **A result page with no Job** (cancelled, expired, or the check was started elsewhere) is
  passed on exactly like a Check NTN Status row, with the name as "LAST, FIRST" and no create
  date. Here Delayed is a response too.
- The SW returns what the 4473 did with each field (`written` / `unchanged` / `pending` /
  `kept` / `missing`) and which tab it wrote to, and the NICS banner is built from that: it
  never says "done" for a field the 4473 could not take, and it has a **Go to the 4473**
  button (or **Try again** after a failed write).
- NTN validation is soft: typically 9 alphanumeric characters (no published format).
  Warn if it doesn't match `^[A-Z0-9]{9}$`, but never block.

**Write-back timing**

| Observed status | Action |
|---|---|
| New | write **Q27.a** (date) + **Q27.b** (NTN) as soon as the NTN shows; keep observing |
| Researching | same as New |
| Proceed / Denied / Canceled | write Q27.a + b + **Q27.c**; end Job |
| Delayed | write Q27.a + b + **Q27.c = Delayed**; end Job (the modal below was already submitted) |
| Submitted to State | same as Researching (shouldn't occur; Delaware isn't a POC state) |
| Open | do nothing. Only appears after 3 days on the "Check NTN Status" page; Delaware Brady rules apply |
| Expired | warn; no write |

Writing a/b before any status is retrieved means the 4473 almost always carries the NTN by the
time a response exists, so a later result (here or on Check NTN Status) can be matched to it
with certainty. Every write repeats all the values known so far (see "4473 page"), so a/b are
sent again with c. On a final status the Job ends and the response becomes a held result,
delivered at once if the 4473 is open (see "Held results").

**Delayed modal:** the status never jumps straight to Delayed. The result page shows New (or
Researching); when the user clicks Retrieve Status on a check that is going to be delayed, NICS
opens a modal that requires the buyer's **residential address (4473 Q10)**. Only after the user
submits it does the status become Delayed, and only then is Q27 written. So the modal is looked
for on the result page while the status is not final, and auto-filled from `residence`. The same
rule applies: never click its submit. Markup not yet captured.

The NICS tab keeps only the buyer's name and residence once the result page shows, and drops
those too on a final status.

### Check NTN Status page

Lists every check whose response hasn't been retrieved (status New, Delayed or Open),
including ones started on another machine or long after their Job expired. Capture:
`reference/E-Check Status Retrieval.html`. **A retrieved row shows its final status once**: it
is gone after a refresh, and the response can then only be found by looking the NTN up. That
is why a response read here is held until it is on a 4473.

A row can only be retrieved while it says New: a delayed check sits at Delayed with the button
disabled, and goes back to **New** when its response is ready. So the row's status before
retrieval never tells an initial response from one after a delay, which is why the 4473 asks
(see "Where the response goes").

- **Detected** by a row button `[data-node-id=ECheckRetrieveInfoButton]`, or by a table row
  with NTN and Status cells (in case a retrieved row loses its button), before the result page
  (the list contains the result page's markers too).
- **Rows:** cells `td[data-attribute-name='NTN' | 'Subject name' | 'Create date' | 'Status']`
  (also `'Brady Transfer Date'`, `'Expiration Date'`, unused); status as on the result page.
- **The user clicks Status retrieval**; we only observe. Every row is passed on as read
  (`NICS_STATUS_ROW`, once per NTN + status).
- **The SW** acts on a row only when it shows Proceed, Denied or Canceled (New, Delayed and
  Open are checks still waiting) and makes it a held result: Q27.a from the Job's date if
  there is one, else the row's create date; received = today. If a Job has that NTN, its 4473 is used and the Job ends; otherwise the
  result has no form and is offered to open 4473s, which match it by Q27.b or by name.
- One banner lists what happened to each row (written, asking on the 4473, held), with **Go to
  the 4473**.

## Tabs

- **NICS start URL:** `https://www.cjis.gov/nics/PRServletSSO`. FastBound's payload says
  `https://www.cjis.gov/`, which often fails to load. The page's URL is never used anyway.
- **Tab titles** (`UI.pinTitle`, re-applied whenever the page rewrites `<title>`):
  - 4473: `<name> - 4473`, using the text of the contact link
    `a[href*='/Contacts/Edit/'][href*='form4473Id=']`, or the payload name if that link is missing.
  - NICS E-Check: `<name> - E-Check` (`Buyer.displayName`) on the step and result pages of the
    tab's Job. It is how you can tell which buyer a NICS tab is bound to.
- **Same-tab NICS actions** (`content/nics-sametab.ts`, MAIN world, `document_start`):
  - NICS's menu actions call `pega.desktop.infinity.nicsCreateWorkInNewTab`, which does
    `window.open(<url>&actionName=nicsCreateWork...)`. These are Submit a Search, Check NTN
    Status, NTN History and the SG query.
  - The script wraps `window.open`: a same-origin `nicsCreateWork` URL becomes
    `location.assign(url)`, so the action loads in the current tab.
  - Ctrl, Shift or Cmd (or a middle click) within 1.5 s before the call keeps the new tab.
  - Every other `window.open` call is passed through unchanged.
  - The `nicsSameTab` setting reaches the page as `<html data-xrt-same-tab="on|off">`, set by
    `nics.ts`; the MAIN world can't read extension storage. Anything but `on` (including
    "not set yet") means off.
- **New search in the same tab:** once this buyer's search reaches the result page
  (`job.submitted`), a search form that appears afterwards is a new search and is not filled
  with this buyer (see "Jobs").

## Popup and settings

The toolbar popup (`src/popup/`) is the status panel and holds the everyday settings; test-only
settings are on a separate options page (below).

- **Held results:** one card each, after the Jobs (see "Held results").
- **Status:** one card per active Job (`JOB_LIST`): buyer name, NICS progress (step n/4 and
  filling / filled / needs attention, then the result status), NTN, which Q27 fields have been
  written, and the Job's expiry. Buttons to focus its NICS or 4473 tab, and "Cancel check"
  (two clicks) → `JOB_CLEAR {jobId}`.
  - The Job whose NICS tab or 4473 is the current tab is highlighted ("This tab").
  - A Job with no NICS tab yet is tagged "Waiting" ("Waiting for a NICS tab").
  - The toolbar badge shows the number of active Jobs plus held results.
- Progress comes from `nics.ts` via `NICS_PROGRESS` `{step, state, problems}` (no buyer data);
  the SW keeps it on the job. The popup listens to `storage.session` changes for live updates.
- **Feature flags** (`src/shared/settings.ts`): stored in `chrome.storage.local`. They aren't
  form data, so they may persist. Unknown keys and non-booleans are dropped on load.
  - `autoContinue` (default off): after a step fills with no `failed`/`manual` items, wait for
    idle and click the button whose text is exactly "Continue". Continue and Finish share
    the same Pega action, so the match is by text. Never on Verify. If NICS stays on the same
    step (a validation error), the banner says so. Informational notes ("special characters
    removed": warnings with level `info`) don't block it.
  - `nicsSameTab` (default on): see "Tabs".
- **Options page** (`src/options/`, `options_ui` opened in a tab): flags with `page: "options"`,
  deliberately kept out of the popup. Reach it by right-clicking the toolbar icon → Options, or
  from chrome://extensions → Details.
  - `devMode` (default off): for testing the autofill without a real buyer. Turning it on asks
    for confirmation.
    - While on, a red "DEV MODE" strip shows on every FastBound 4473 and NICS page
      (`UI.devModeStrip`), plus a warning in the popup and on the options page.
    - **"NICS Web" never sends the 4473's data.** The payload is validated and normalized as
      usual (so a format problem still shows its error), then dropped. A modal says how the
      read went (the warnings, which hold field names only) and offers the **test buyers**;
      the one chosen becomes the Job. Folded away in the same modal is **what would have been
      sent**: every field of the normalized record (`Buyer.describe`), so the read can be
      checked against the 4473. It is shown on the 4473's own page only, and is gone with the
      modal: never sent to the SW, stored or logged.
    - **No 4473 needed.** The options page lists the test buyers while Dev Mode is on; "Fill
      into NICS" sends only the buyer's id (`TEST_START`). The SW accepts it from the
      extension's own pages, in Dev Mode only, reads the buyer from its payload and opens NICS
      with a Job that has no 4473 (`formUrl: ""`, `sourceTabId: -1`, `test: true`). This is
      the way to test: a 4473 made for testing can never be deleted from FastBound and stays
      in the A&D records. Such a Job is not tied to a form, so several can run at once.
    - **Test buyers** (`src/shared/test-buyers.ts`): made-up people, each a payload in
      FastBound's shape plus a Q20 and Q10, so they take the same path as real data. Between
      them they cover: full / initial-only / no / blank middle name; suffixes; birthplace as a
      state, a country, an unknown country, and Georgia the country for a Georgia resident;
      SSN present, absent and partial; UPIN; each ethnicity answer; one, several, all and no
      races; citizen and non-citizen with A-number or I-94; each visa exception; ID numbers
      with punctuation; one, several and no purposes. The "gaps" buyer is everything that has
      to be left to the user at once.
    - The UPIN is not filled (NICS checks UPINs against its database), and the Subject Data
      banner notes this.
    - **Submitting is blocked** (`lockFinish` / `guardFinish` in `nics.ts`). While Dev Mode is
      on, or the tab's Job is a test buyer (`job.test`, which outlives Dev Mode being turned
      off), NICS's Finish button is disabled, re-disabled whenever the page changes, and a
      click on it is stopped before the page sees it. The Verify banner says so.
    - A test buyer's Job is marked `test`: the popup tags it, and the SW refuses to write
      anything to the 4473 for it should a result ever be reported.
    - Add future test-only behavior behind this same flag.

## Manifest

- `src/manifest.json`; its paths are relative to `build/`.
- Content scripts: `fastbound.js` on `.../Form4473s/R4/Edit/*`; `nics.js` on `www.cjis.gov/nics/*` (top frame);
  `nics-sametab.js` in the MAIN world at `document_start`.
- Permissions: `storage`, `alarms`. Hosts: `cloud.fastbound.com`, `www.cjis.gov/nics`.
- No `tabs` permission. Opening, switching to and messaging tabs needs none, and the host
  permissions are enough to see the URLs of FastBound and NICS tabs, which is all that
  `tabs.get` / `tabs.query` are used for (is this tab still on NICS; which tab shows this
  4473).

## Open questions

1. **Delayed modal**: can't be produced on demand, and its real markup has never been
   captured. It is built defensively (find the address fields by label inside the modal, fill
   only when a field is identified unambiguously, otherwise show the Q10 values for
   copy/paste) and tested against made-up markup. Capture the page on the first real Delayed
   result and refine it.
2. **Not yet confirmed on a live check:** several Jobs at once (chooser, restart and
   "already submitted" prompts, popup list), the Replace/Keep modal with a real result,
   reopening a closed 4473 and delivering a held result when it loads, and everything on Check
   NTN Status (built from one capture whose only row was Researching: a retrieved row has
   never been seen).
3. Whether a new search can start in a NICS tab without a page load. Either way is handled (a
   Job is asked for whenever a new search form shows), but it has not been watched live.
4. A retrieved row on Check NTN Status has not been captured; the row markup is assumed to stay
   the same when its status changes. (FastBound's API has no NTN and returns no 4473 ID, so it
   can't supply the link between a row and a 4473.)

Decided: Q27.c's "may be transferred on" date (`#Q27C_NicsResponseDelayedDateMayBeTransferred`)
is never filled. It isn't required and Delaware's own Brady rules apply, so it is the user's to
enter.
