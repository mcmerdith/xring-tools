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
 * (nics.ts) sets <html data-xrt-same-tab="on|off">. Anything but "on" means off.
 *
 * No extension APIs, no imports and no buyer data here: this world is shared with the page.
 */
declare global {
  interface Window {
    __xrtSameTab?: boolean;
  }
}

const MODIFIER_WINDOW_MS = 1500;

function install(): void {
  if (window.__xrtSameTab) return;
  window.__xrtSameTab = true;

  let lastNewTabIntentAt = 0;

  // Remember modifier clicks (capture phase, before Pega's own handlers run).
  const note = (e: MouseEvent): void => {
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.button === 1) lastNewTabIntentAt = Date.now();
  };
  window.addEventListener("click", note, true);
  window.addEventListener("auxclick", note, true);
  window.addEventListener(
    "keydown",
    (e) => {
      if ((e.key === "Enter" || e.key === " ") && (e.ctrlKey || e.metaKey || e.shiftKey)) lastNewTabIntentAt = Date.now();
    },
    true
  );

  const originalOpen = window.open;

  const isNicsCreateWork = (url: unknown): boolean => {
    try {
      const u = new URL(String(url), window.location.href);
      return u.origin === window.location.origin && u.searchParams.get("actionName") === "nicsCreateWork";
    } catch {
      return false;
    }
  };

  window.open = function (this: Window, ...args: Parameters<typeof window.open>): Window | null {
    const [url, target] = args;
    // Only when told "on": until nics.ts has read the setting, behave like plain NICS.
    const enabled = document.documentElement.getAttribute("data-xrt-same-tab") === "on";
    const wantsNewTab = Date.now() - lastNewTabIntentAt < MODIFIER_WINDOW_MS;
    const newTabTarget = target === undefined || target === "" || target === "_blank";
    if (enabled && !wantsNewTab && newTabTarget && url !== undefined && isNicsCreateWork(url)) {
      window.location.assign(url);
      return window;
    }
    return originalOpen.apply(this, args);
  };
}

install();

export {};
