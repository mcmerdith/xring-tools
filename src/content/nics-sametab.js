/**
 * NICS: open "Submit a Search", "Check NTN Status", etc. in the SAME tab.
 *
 * Runs in the page's MAIN world (manifest "world": "MAIN"), because it has to replace the page's
 * own window.open. NICS's menu actions all call
 *   pega.desktop.infinity.nicsCreateWorkInNewTab(class, flow)
 *     → window.open(<new-tab URL> + "&actionName=nicsCreateWork&...")
 * We only touch window.open calls whose URL carries actionName=nicsCreateWork; everything else
 * (reports, printing, help) is passed through unchanged.
 *
 * Ctrl / Shift / Cmd + click keeps the original new-tab behavior.
 * Controlled by the "Open NICS actions in the same tab" setting: the isolated-world script
 * (nics.js) sets <html data-xrt-same-tab="on|off">. Anything but "on" means off.
 *
 * No extension APIs and no buyer data here: this world is shared with the page.
 */
(function () {
  "use strict";

  if (window.__xrtSameTab) return;
  window.__xrtSameTab = true;

  const MODIFIER_WINDOW_MS = 1500;
  let lastNewTabIntentAt = 0;

  // Remember modifier clicks (capture phase, before Pega's own handlers run).
  const note = (e) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.button === 1) lastNewTabIntentAt = Date.now();
  };
  window.addEventListener("click", note, true);
  window.addEventListener("auxclick", note, true);
  window.addEventListener("keydown", (e) => {
    if ((e.key === "Enter" || e.key === " ") && (e.ctrlKey || e.metaKey || e.shiftKey)) lastNewTabIntentAt = Date.now();
  }, true);

  const originalOpen = window.open;

  function isNicsCreateWork(url) {
    try {
      const u = new URL(String(url), window.location.href);
      return u.origin === window.location.origin && u.searchParams.get("actionName") === "nicsCreateWork";
    } catch {
      return false;
    }
  }

  window.open = function (url, target) {
    // Only when told "on": until nics.js has read the setting, behave like plain NICS.
    const enabled = document.documentElement.getAttribute("data-xrt-same-tab") === "on";
    const wantsNewTab = Date.now() - lastNewTabIntentAt < MODIFIER_WINDOW_MS;
    if (enabled && !wantsNewTab && isNicsCreateWork(url) && (target === undefined || target === "" || target === "_blank")) {
      window.location.assign(url);
      return window;
    }
    return originalOpen.apply(this, arguments);
  };
})();
