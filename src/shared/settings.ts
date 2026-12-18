/**
 * User settings (feature flags).
 *
 * Settings are NOT form data: they hold no buyer information, so they are kept in
 * chrome.storage.local and survive restarts. Buyer data stays in chrome.storage.session only.
 */

export interface Settings {
  autoContinue: boolean;
  nicsSameTab: boolean;
  devMode: boolean;
}

export interface Flag {
  key: keyof Settings;
  /**
   * Where the toggle lives:
   *   "popup"   everyday settings in the toolbar popup;
   *   "options" the options page (right-click the icon → Options). Deliberately out of the way.
   */
  page: "popup" | "options";
  label: string;
  help: string;
  default: boolean;
}

const KEY = "settings";

/** Flag definitions, in display order. */
export const FLAGS: readonly Flag[] = Object.freeze([
  {
    key: "autoContinue",
    page: "popup",
    label: "Auto-continue",
    help: "Click Continue after a step fills with no problems. Always stops at the Verify page; never clicks Finish.",
    default: false,
  },
  {
    key: "nicsSameTab",
    page: "popup",
    label: "Open NICS actions in the same tab",
    help: "Submit a Search, Check NTN Status, etc. replace the current NICS tab instead of opening a new one. Ctrl+click still opens a new tab.",
    default: true,
  },
  {
    // For testing. The 4473's own data is read (to check that it parses) and discarded; a
    // made-up buyer from shared/test-buyers.ts is filled into NICS instead. The UPIN is not
    // filled (NICS checks UPINs against its database). Every page shows a warning while on.
    key: "devMode",
    page: "options",
    label: "Dev Mode",
    help: "For testing only. \"NICS Web\" reads the 4473's data, discards it, and offers made-up test buyers to fill into NICS instead. The Finish button on NICS is blocked, so a test buyer cannot be submitted, and the UPIN is skipped (NICS checks UPINs against its database). Never use it for real background checks.",
    default: false,
  },
]);

export const DEFAULTS: Readonly<Settings> = Object.freeze(
  Object.fromEntries(FLAGS.map((f) => [f.key, f.default])) as unknown as Settings
);

/** Keep only known keys with boolean values; fill the rest from defaults. */
export function clean(raw: unknown): Settings {
  const out: Settings = { ...DEFAULTS };
  if (raw && typeof raw === "object") {
    const given = raw as Record<string, unknown>;
    for (const { key } of FLAGS) {
      const v = given[key];
      if (typeof v === "boolean") out[key] = v;
    }
  }
  return out;
}

/** chrome.storage.local, or null where there is no extension API (unit tests). */
const storage = (): chrome.storage.StorageArea | null => globalThis.chrome?.storage?.local ?? null;

export async function load(): Promise<Settings> {
  const s = storage();
  if (!s) return { ...DEFAULTS };
  try {
    const { [KEY]: raw } = await s.get(KEY);
    return clean(raw);
  } catch {
    return { ...DEFAULTS };
  }
}

export async function save(patch: Partial<Settings>): Promise<Settings> {
  const s = storage();
  const next = clean({ ...(await load()), ...patch });
  if (s) await s.set({ [KEY]: next });
  return next;
}

/** Call `fn(settings)` whenever settings change (any extension context). */
export function onChange(fn: (settings: Settings) => void): void {
  const onChanged = globalThis.chrome?.storage?.onChanged;
  if (!onChanged) return;
  onChanged.addListener((changes, area) => {
    const change = changes[KEY];
    if (area === "local" && change) fn(clean(change.newValue));
  });
}
