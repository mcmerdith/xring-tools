/**
 * Options page: advanced flags (page: "options" in shared/settings.ts), e.g. Dev Mode.
 * Reached via right-click on the toolbar icon → Options, or chrome://extensions → Details.
 */
import * as Settings from "../shared/settings.ts";
import * as FlagList from "../shared/flag-list.ts";

const $ = (id: string): HTMLElement => document.getElementById(id)!;

/** Extra confirmation before turning a flag ON. */
const CONFIRM_ON: FlagList.RenderOptions["confirmOn"] = {
  devMode:
    "Turn on Dev Mode?\n\nDev Mode is for testing. NICS is filled with made-up test buyers, not with the 4473's data. " +
    "Never use it for real background checks.",
};

function showDevMode(s: Settings.Settings): void {
  $("devmode").hidden = !s.devMode;
}

async function render(): Promise<void> {
  showDevMode(await FlagList.render($("flags"), "options", { confirmOn: CONFIRM_ON, onSaved: showDevMode }));
}

$("version").textContent = `v${chrome.runtime.getManifest().version}`;
void render();
Settings.onChange(() => void render());
