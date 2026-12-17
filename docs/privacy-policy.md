# X-Ring Tools Privacy Policy

_Last updated: December 17, 2026_

X-Ring Tools is a Chrome extension for licensed firearms dealers. It copies background-check
information from an ATF Form 4473 in FastBound into the FBI NICS E-Check form, and copies the
NICS result back onto the 4473.

## What information the extension handles

When a user starts a background check from a 4473, the extension receives that buyer's
background-check information from the FastBound page: name, date and place of birth, height,
weight, sex, ethnicity and race, citizenship, Social Security number (if provided),
identification and alien/admission numbers, residence address, and transaction purpose.

On the NICS result page, it reads the NICS Transaction Number (NTN) and the check status.

## How it is used

The information is used only to:

- fill the NICS E-Check form in the user's own browser session;
- write the date submitted, the NTN and the NICS response into question 27 of the same 4473;
- fill the residence address when NICS asks for it on a Delayed result.

The user reviews the NICS form and submits it themselves. The extension does not submit checks
and does not save the 4473.

## Storage and retention

- Buyer information is held only in the browser's memory (`chrome.storage.session`). It is
  never written to disk by the extension.
- It is deleted when the check is complete, when the user cancels the check, when the 4473 tab
  is closed before the search has been submitted to NICS, 60 minutes after the check was
  started or submitted, or when the browser closes, whichever comes first.
- The extension stores a few on/off settings (such as auto-continue) in Chrome's local
  extension storage. These contain no personal information.

## Sharing

Buyer information is not sent to the developer or to any third party. It moves only between
the user's open FastBound and NICS pages. Information entered into NICS is submitted to the FBI
by the user, as part of the background check they are required to perform.

The extension contains no analytics, advertising or tracking, and loads no remote code.

## Contact

Questions about this policy: [infotech@x-ringsupply.com](mailto:infotech@x-ringsupply.com).
