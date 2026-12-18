# X-Ring Tools

A Chrome extension for NICS E-Check background checks started from a FastBound ATF Form 4473.

1. On an open 4473 in FastBound, click the NICS background check button as usual.
2. X-Ring Tools opens NICS and fills each step of the E-Check from the 4473. You review each
   step, and you click Finish.
3. When NICS returns a transaction number and a status, they are written back to question 27
   of that 4473 (27.a date and 27.b NTN as soon as there is an NTN, 27.c response once you
   retrieve it). You review and click Save.
4. A response retrieved later on NICS's Check NTN Status page goes to the buyer's 4473 too
   (27.c, or 27.d after a Delayed). If the 4473 isn't open, the result is held in memory and
   written when you next open that 4473.

Several checks can be in progress at once; the toolbar popup lists them. Buyer information is
kept in the browser's memory only, for the duration of a check.

Not affiliated with or endorsed by FastBound, the FBI, or the ATF.

## Setup

Needs [Node](https://nodejs.org) 22.18 or later and [pnpm](https://pnpm.io).

```
pnpm install
pnpm build
```

Then in Chrome: `chrome://extensions` → turn on **Developer mode** → **Load unpacked** → choose
the `build/` folder (not the project folder).

After changing any code: `pnpm build` again, then press the reload button on the extension's
card in `chrome://extensions`, and reload any open FastBound and NICS tabs.

## Commands

| Command | What it does |
|---|---|
| `pnpm build` | Bundles `src/` into `build/`, the loadable extension |
| `pnpm test` | Builds, then runs the tests |
| `pnpm typecheck` | Type-checks `src/` |
| `pnpm lint` | ESLint |
| `pnpm check` | Type-check, lint and tests |
| `pnpm run package` | Runs `check`, then writes `dist/xring-tools-<version>.zip` for the Chrome Web Store |

Some tests run against saved copies of the FastBound and NICS pages in `reference/`. That
folder is not in the repository (the pages may contain buyer information); without it those
tests are skipped.

## Layout

| Path | Contents |
|---|---|
| `src/manifest.json` | The extension manifest (paths are relative to `build/`) |
| `src/background/` | Service worker: owns the active checks and decides what is written back |
| `src/content/fastbound.ts` | Runs on the 4473: receives the buyer data, writes question 27 |
| `src/content/nics.ts`, `nics-fill.ts` | Run on NICS: detect the page, fill each step, read the result |
| `src/content/nics-sametab.ts` | Opens NICS menu actions in the same tab |
| `src/popup/`, `src/options/` | Toolbar popup (status and everyday settings) and options page (Dev Mode) |
| `src/shared/` | Types, buyer-record parsing, country codes, settings, on-page banner and dialogs |
| `tests/` | Tests (`node --test`) |
| `tools/` | Build, packaging and country-code table scripts |
| `docs/` | Design and submission documents (below) |

## Documents

- [docs/design.md](docs/design.md): how it works and why, in detail.
- [docs/fastbound-handshake.md](docs/fastbound-handshake.md): the interface the FastBound page
  expects from an autofill extension.
- [docs/privacy-policy.md](docs/privacy-policy.md): the published privacy policy.
- [docs/webstore-listing.md](docs/webstore-listing.md): answers for the Chrome Web Store
  submission form.

## Rules this project keeps

- **Buyer information is never stored permanently.** It lives in `chrome.storage.session`
  (memory) or in variables, and is never logged. Only on/off settings are kept on disk.
- **The user submits.** The extension never clicks Finish on NICS, never clicks Retrieve
  Status, and never saves the 4473.
- **No FastBound code.** This is an independent implementation of the interface the 4473 page
  offers to extensions; nothing is copied from FastBound's own extension.
- `reference/` is never committed.
