/**
 * Options page: advanced flags (page: "options" in shared/settings.js), e.g. Dev Mode.
 * Reached via right-click on the toolbar icon → Options, or chrome://extensions → Details.
 */
(function () {
  "use strict";

  const { Settings, FlagList } = XRT;
  const $ = (id) => document.getElementById(id);

  /** Extra confirmation before turning a flag ON. */
  const CONFIRM_ON = {
    devMode:
      "Turn on Dev Mode?\n\nDev Mode is for testing with made-up 4473s. It alters what is filled in NICS. " +
      "Never use it for real background checks.",
  };

  function showDevMode(s) {
    $("devmode").hidden = !s.devMode;
  }

  async function render() {
    showDevMode(await FlagList.render($("flags"), "options", { confirmOn: CONFIRM_ON, onSaved: showDevMode }));
  }

  $("version").textContent = `v${chrome.runtime.getManifest().version}`;
  render();
  Settings.onChange(() => render());
})();
