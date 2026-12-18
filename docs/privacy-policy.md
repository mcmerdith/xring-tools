# X-Ring Tools Privacy Policy

_Last updated: December 18, 2026_

X-Ring Tools is a Chrome extension for licensed firearms dealers. It copies background-check
information from an ATF Form 4473 in FastBound into the FBI NICS E-Check form, and copies the
NICS result back onto the 4473.

## What information the extension handles

When a user starts a background check from a 4473, the extension receives that buyer's
background-check information from the FastBound page: name, date and place of birth, height,
weight, sex, ethnicity and race, citizenship, Social Security number (if provided),
identification and alien/admission numbers, residence address, and transaction purpose.

On the NICS result page, it reads the NICS Transaction Number (NTN), the check status, and
the buyer's name as NICS shows it (to confirm the result belongs to that 4473). On the NICS
"Check NTN Status" page, it reads the same from a row once that row shows a final response,
along with the date the check was created.

It also keeps the web address of the 4473 the check was started from, so the result can be
written to the right form.

## How it is used

The information is used only to:

- fill the NICS E-Check form in the user's own browser session;
- write the date submitted, the NTN and the NICS response into question 27 of the same 4473,
  or of the 4473 the user confirms it belongs to;
- fill the residence address when NICS asks for it on a delayed check;
- show the user which checks are in progress and which results are waiting for their 4473
  (the buyer's name and the check's progress, in the extension's popup and in the titles of
  the 4473 and NICS tabs).

The user reviews the NICS form and submits it themselves. The extension does not submit checks
and does not save the 4473.

## Storage and retention

- Buyer information is held only in the browser's memory (`chrome.storage.session`). It is
  never written to disk by the extension.
- It is deleted when the check is complete, when the user cancels the check, 60 minutes after
  the check was started or submitted, or when the browser closes, whichever comes first.
- If a result arrives while its 4473 is not open, only what question 27 needs is kept (the
  buyer's name, the NTN, the response, the dates and the 4473's web address), still in memory
  only, until it is written to the 4473, the user discards it, or the browser closes.
- A few checks may be in progress at the same time; each is held and deleted separately.
- The extension stores a few on/off settings (such as auto-continue) in Chrome's local
  extension storage. These contain no personal information.

## Sharing

Buyer information is not sent to the developer or to any third party. It moves only between
the user's own FastBound and NICS pages, inside their browser. Information entered into NICS is
submitted to the FBI by the user, as part of the background check they are required to perform.

The extension contains no analytics, advertising or tracking, and loads no remote code.

## Contact

Questions about this policy: [infotech@x-ringsupply.com](mailto:infotech@x-ringsupply.com).
