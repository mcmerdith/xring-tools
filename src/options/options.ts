/**
 * Options page: advanced flags (page: "options" in shared/settings.ts), e.g. Dev Mode.
 * Reached via right-click on the toolbar icon → Options, or chrome://extensions → Details.
 */
import * as Settings from "../shared/settings.ts";
import * as FlagList from "../shared/flag-list.ts";
import { Msg } from "../shared/xrt.ts";
import { send } from "../shared/messaging.ts";
import { TEST_BUYERS } from "../shared/test-buyers.ts";
import type { JobStartReply } from "../shared/types.ts";

const $ = (id: string): HTMLElement => document.getElementById(id)!;

/** Extra confirmation before turning a flag ON. */
const CONFIRM_ON: FlagList.RenderOptions["confirmOn"] = {
  devMode:
    "Turn on Dev Mode?\n\nDev Mode is for testing. NICS is filled with made-up test buyers, not with the 4473's data. " +
    "Never use it for real background checks.",
};

function showDevMode(s: Settings.Settings): void {
  $("devmode").hidden = !s.devMode;
  $("tests").hidden = !s.devMode;
}

/** Dev Mode: one row per made-up buyer, with a button that starts a check with it (no 4473). */
function renderTestBuyers(): void {
  const error = $("test-error");
  const rows = TEST_BUYERS.map((t) => {
    const row = document.createElement("div");
    row.className = "test-buyer";
    const text = document.createElement("div");
    const name = document.createElement("div");
    name.className = "name";
    name.textContent = t.label;
    const covers = document.createElement("div");
    covers.className = "covers";
    covers.textContent = t.covers;
    text.append(name, covers);
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Fill into NICS";
    button.addEventListener("click", async () => {
      error.hidden = true;
      const reply = await send<JobStartReply>({ type: Msg.TEST_START, buyerId: t.id }).catch(() => null);
      if (reply?.ok) return;
      error.textContent = reply?.error || "Could not start the test. Reload this page and try again.";
      error.hidden = false;
    });
    row.append(text, button);
    return row;
  });
  $("test-buyers").replaceChildren(...rows);
}

async function render(): Promise<void> {
  showDevMode(await FlagList.render($("flags"), "options", { confirmOn: CONFIRM_ON, onSaved: showDevMode }));
}

$("version").textContent = `v${chrome.runtime.getManifest().version}`;
renderTestBuyers();
void render();
Settings.onChange(() => void render());
