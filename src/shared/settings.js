/**
 * User settings (feature flags).
 *
 * Settings are NOT form data: they hold no buyer information, so they are kept in
 * chrome.storage.local and survive restarts. Buyer data stays in chrome.storage.session only.
 *
 * Loaded as a classic script in content scripts and the popup, and by Node tests.
 */
(function (root) {
  "use strict";

  const XRT = (root.XRT = root.XRT || {});
  const KEY = "settings";

  /** Flag definitions. The popup renders a toggle for each, in this order. */
  const FLAGS = Object.freeze([
    {
      key: "autoContinue",
      label: "Auto-continue",
      help: "Click Continue after a step fills with no problems. Always stops at the Verify page; never clicks Finish.",
      default: false,
    },
    {
      key: "fillUpin",
      label: "Fill UPIN",
      help: "NICS checks UPINs against its database. Keep off while testing with made-up UPINs.",
      default: false,
    },
  ]);

  const DEFAULTS = Object.freeze(Object.fromEntries(FLAGS.map((f) => [f.key, f.default])));

  /** Keep only known keys with boolean values; fill the rest from defaults. */
  function clean(raw) {
    const out = { ...DEFAULTS };
    if (raw && typeof raw === "object") {
      for (const k of Object.keys(DEFAULTS)) if (typeof raw[k] === "boolean") out[k] = raw[k];
    }
    return out;
  }

  const storage = () => (root.chrome && root.chrome.storage && root.chrome.storage.local) || null;

  async function load() {
    const s = storage();
    if (!s) return { ...DEFAULTS };
    try {
      const { [KEY]: raw } = await s.get(KEY);
      return clean(raw);
    } catch {
      return { ...DEFAULTS };
    }
  }

  async function save(patch) {
    const s = storage();
    const next = clean({ ...(await load()), ...patch });
    if (s) await s.set({ [KEY]: next });
    return next;
  }

  /** Call `fn(settings)` whenever settings change (any extension context). */
  function onChange(fn) {
    const c = root.chrome;
    if (!c || !c.storage || !c.storage.onChanged) return;
    c.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes[KEY]) fn(clean(changes[KEY].newValue));
    });
  }

  XRT.Settings = Object.freeze({ FLAGS, DEFAULTS, clean, load, save, onChange });

  if (typeof module !== "undefined" && module.exports) module.exports = XRT.Settings;
})(typeof globalThis !== "undefined" ? globalThis : self);
