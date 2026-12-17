/**
 * NICS (Pega) input primitives. Every primitive:
 *   - re-queries its element (Pega refreshes replace DOM nodes),
 *   - replays what a user does (focus → value → input/change bubbling → real blur),
 *   - waits for Pega to go idle,
 *   - verifies the value stuck, and returns a report entry.
 */
import * as XRT from "../shared/xrt.ts";
import * as CountryCodes from "../shared/country-codes.ts";
// The real blur matters here: NICS only carries values across fields after one.
import { setValue, focus, blur, fire, type as typeInto } from "../shared/input.ts";

/**
 * How filling one field went.
 * "manual": the user has to enter it. "failed": we tried and it didn't stick.
 * "skipped": nothing to fill. "info": a note, nothing to do.
 */
export type Status = "ok" | "unchanged" | "manual" | "failed" | "skipped" | "info";

/** Report entry. Notes must never contain buyer data (labels and reasons only). */
export interface Report {
  label: string;
  status: Status;
  note?: string;
}

export interface TextOptions {
  /** Remove a stale `data-value` first (Pega date pickers). */
  removeDataValue?: boolean;
  /**
   * The next action depends on Pega having fully processed this field's blur (e.g. Middle
   * Name before ticking Initial Only), even though the field itself is client-only.
   */
  forceWait?: boolean;
}

/** One field in a batch. */
export type Item =
  | { kind: "text"; sel: string; value: string; label: string; opts?: TextOptions }
  | { kind: "select" | "code"; sel: string; value: string; label: string }
  | { kind: "check"; sel: string; value: boolean; label: string };

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Timing knobs (ms). Tests shrink these. */
export const config = {
  idleMin: 80, // minimum wait after a server action before checking idle (lets "busy" flip on)
  idleSettle: 150, // idle must hold this long (catches chained requests)
  idleTimeout: 20000,
  autocompleteTimeout: 6000,
  appearTimeout: 4000, // dependent fields appearing after a refresh
};

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

export function $<E extends Element = HTMLElement>(sel: string, root: ParentNode = document): E | null {
  return root.querySelector<E>(sel);
}

export function $$<E extends Element = HTMLElement>(sel: string, root: ParentNode = document): E[] {
  return [...root.querySelectorAll<E>(sel)];
}

export function isVisible(el: Element | null | undefined): boolean {
  if (!el || !el.isConnected) return false;
  if (el.closest("[style*='display:none'], [style*='display: none']")) return false;
  const box = el as HTMLElement;
  return !!(box.offsetWidth || box.offsetHeight || el.getClientRects().length);
}

/** Poll until fn() returns a truthy value (returned) or the timeout passes (null). */
export async function waitFor<T>(
  fn: () => T | null | undefined | false,
  { timeout = 5000, interval = 50 }: { timeout?: number; interval?: number } = {}
): Promise<T | null> {
  const end = Date.now() + timeout;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(interval);
  }
}

// ---------------------------------------------------------------------------
// Pega idle detection
// ---------------------------------------------------------------------------

/**
 * Wait until Pega's state tracker reports idle ("none") continuously for `settle` ms.
 * Always waits at least `min` ms so a just-triggered request has time to flip to "busy".
 * @returns false if it timed out while still busy
 */
export async function waitIdle({
  min = config.idleMin,
  settle = config.idleSettle,
  timeout = config.idleTimeout,
} = {}): Promise<boolean> {
  await sleep(min);
  const findTracker = (): Element | null => document.querySelector("div.document-statetracker");
  if (!findTracker()) {
    await sleep(400); // no tracker: best-effort fixed delay
    return true;
  }
  const end = Date.now() + timeout;
  let idleSince: number | null = null;
  for (;;) {
    // Re-query every time: a Pega refresh can replace the tracker node, and a node we held
    // on to would never change again.
    const tracker = findTracker();
    const busy = !!tracker && tracker.getAttribute("data-state-busy-status") !== "none";
    if (busy) idleSince = null;
    else if (idleSince === null) idleSince = Date.now();
    else if (Date.now() - idleSince >= settle) return true;
    if (Date.now() > end) {
      XRT.warn("waitIdle timed out");
      return false;
    }
    await sleep(50);
  }
}

// ---------------------------------------------------------------------------
// Low-level event replay
// ---------------------------------------------------------------------------

function key(el: Element, type: string, k: string): void {
  el.dispatchEvent(new KeyboardEvent(type, { key: k, bubbles: true, cancelable: true }));
}

function mouse(el: Element, type: string): void {
  el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window, button: 0 }));
}

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

/**
 * Does changing this element make Pega talk to the server (postValue / refresh / transform)?
 * - `data-change` on the element; a value of only dots ("." / "...") delegates that many
 *   levels up to the element holding the real action (checkbox span, RadioGroup).
 * - inside a refresh-when container (`rw` attribute, e.g. the Race list).
 * - autocomplete inputs always do.
 * Fields without any of these are client-only and can be filled back to back.
 */
export function needsServer(el: Element | null): boolean {
  if (!el) return true;
  if (el.closest("[rw]")) return true;
  if (/AutoComplete/.test(el.getAttribute("data-ctl") || "")) return true;
  let node: Element | null = el;
  for (let guard = 0; node && guard < 8; guard++) {
    const dc: string = node.getAttribute("data-change") || "";
    if (!dc.trim()) return false;
    const dots = /^\s*(\.+)\s*$/.exec(dc);
    if (!dots) return true; // a real action
    for (let i = 0; i < dots[1]!.length && node; i++) node = node.parentElement;
  }
  return true; // unresolvable delegation: be safe
}

/** Autocomplete hidden twin: an <input type=hidden> with the same name, if any. */
function hiddenTwin(el: Element): HTMLInputElement | null {
  const name = el.getAttribute("name");
  if (!name) return null;
  return $$<HTMLInputElement>("input[type=hidden]").find((h) => h.getAttribute("name") === name) || null;
}

/**
 * Shared core for text/select/code/check.
 * prepare(): validation and no-op detection → the element to change, or a finished report
 * apply():   synchronous user-like change (no waiting)
 * verify():  did it stick? Returns the problem, or null.
 */
interface Kind<E extends HTMLElement, V> {
  prepare(sel: string, value: V, label: string): { el: E; value: V } | { result: Report };
  apply(el: E, value: V, opts?: TextOptions): void;
  verify(sel: string, value: V): string | null;
}

const NO_VALUE = "no value on the 4473";
const done = (label: string, status: Status, note?: string): { result: Report } => ({
  result: note ? { label, status, note } : { label, status },
});

const textKind: Kind<HTMLInputElement, string> = {
  prepare(sel, value, label) {
    value = String(value ?? "");
    if (!value) return done(label, "skipped", NO_VALUE);
    const el = $<HTMLInputElement>(sel);
    if (!el) return done(label, "failed", "field not found");
    if (el.disabled) return done(label, "failed", "field is disabled");
    if (el.value === value) return done(label, "unchanged");
    return { el, value };
  },
  apply(el, value, opts = {}) {
    if (opts.removeDataValue) el.removeAttribute("data-value");
    typeInto(el, value);
  },
  verify(sel, value) {
    const el = $<HTMLInputElement>(sel);
    return !el ? "field disappeared after refresh" : el.value !== value ? "value did not stick" : null;
  },
};

const selectKind: Kind<HTMLSelectElement, string> = {
  prepare(sel, value, label) {
    value = String(value ?? "");
    if (!value) return done(label, "skipped", NO_VALUE);
    const el = $<HTMLSelectElement>(sel);
    if (!el) return done(label, "failed", "field not found");
    if (el.disabled) return done(label, "failed", "field is disabled");
    if (![...el.options].some((o) => o.value === value)) return done(label, "manual", "NICS has no matching option");
    if (el.value === value) return done(label, "unchanged");
    return { el, value };
  },
  apply(el, value) {
    typeInto(el, value);
  },
  verify(sel, value) {
    const el = $<HTMLSelectElement>(sel);
    return !el || el.value !== value ? "value did not stick" : null;
  },
};

/**
 * Code-valued autocomplete (State, POB, Country) set directly, without the search popup.
 * The autocomplete only stores the 2-letter code, so we write the code into the visible
 * input and its hidden twin (same name) when one exists, then fire the usual events.
 */
const codeKind: Kind<HTMLInputElement, string> = {
  prepare(sel, code, label) {
    code = String(code ?? "").toUpperCase();
    if (!code) return done(label, "skipped", NO_VALUE);
    const el = $<HTMLInputElement>(sel);
    if (!el) return done(label, "failed", "field not found");
    if (el.disabled) return done(label, "failed", "field is disabled");
    const twin = hiddenTwin(el);
    if (el.value.toUpperCase() === code && (!twin || twin.value.toUpperCase() === code)) {
      return done(label, "unchanged");
    }
    return { el, value: code };
  },
  apply(el, code) {
    const twin = hiddenTwin(el);
    const real = focus(el);
    setValue(el, code);
    fire(el, "input");
    if (twin) {
      setValue(twin, code);
      fire(twin, "change");
    }
    fire(el, "change");
    blur(el, real);
  },
  verify(sel, code) {
    const el = $<HTMLInputElement>(sel);
    if (!el) return "field disappeared after refresh";
    const twin = hiddenTwin(el);
    if (twin && twin.value.toUpperCase() === code) return null;
    const shown = el.value.trim().toUpperCase();
    const name = CountryCodes.nameFor(code);
    const showsName = !!name && CountryCodes.norm(shown) === CountryCodes.norm(name);
    return shown === code || showsName ? null : "value did not stick";
  },
};

const checkKind: Kind<HTMLInputElement, boolean> = {
  prepare(sel, want, label) {
    const el = $<HTMLInputElement>(sel);
    if (!el) return done(label, "failed", "field not found");
    if (el.checked === want) return done(label, "unchanged");
    if (el.disabled) return done(label, "failed", "field is disabled");
    return { el, value: want };
  },
  apply(el) {
    el.click(); // real click keeps Pega's checkbox/radio state in sync
  },
  verify(sel, want) {
    const el = $<HTMLInputElement>(sel);
    return !el || el.checked !== want ? "did not stay checked" : null;
  },
};

/**
 * The handler for an item. Each `Item` variant pairs a kind with the value type that kind
 * takes, so treating the handler as taking "the item's value" is safe; the compiler can't
 * follow that pairing through the lookup, hence the one cast.
 */
function kindOf(kind: Item["kind"]): Kind<HTMLElement, string | boolean> {
  const kinds = { text: textKind, select: selectKind, code: codeKind, check: checkKind };
  return kinds[kind] as unknown as Kind<HTMLElement, string | boolean>;
}

const optsOf = (item: Item): TextOptions | undefined => (item.kind === "text" ? item.opts : undefined);

/** Fill one field; waits for Pega only if the field triggers a server action. */
async function one(item: Item): Promise<Report> {
  const { sel, label } = item;
  const k = kindOf(item.kind);
  const p = k.prepare(sel, item.value, label);
  if ("result" in p) return p.result;
  const opts = optsOf(item);
  const server = needsServer(p.el);
  k.apply(p.el, p.value, opts);
  if (server || opts?.forceWait) await waitIdle();
  const problem = k.verify(sel, p.value);
  return problem ? { label, status: "failed", note: problem } : { label, status: "ok" };
}

/** Text input (also dates). Leaves the field alone if it already holds the value. */
export const text = (sel: string, value: string, label: string, opts?: TextOptions): Promise<Report> =>
  one({ kind: "text", sel, value, label, opts });
/** <select> by option value. */
export const select = (sel: string, value: string, label: string): Promise<Report> =>
  one({ kind: "select", sel, value, label });
/** Checkbox or radio: click only if the state differs. */
export const check = (sel: string, want: boolean, label: string): Promise<Report> =>
  one({ kind: "check", sel, value: want, label });
/** Code-valued autocomplete set directly (no popup). */
export const code = (sel: string, value: string, label: string): Promise<Report> =>
  one({ kind: "code", sel, value, label });

/**
 * Fill many fields at once ("stacked"):
 *   1. apply every item back to back, in the given (dependency) order, with no waits.
 *      Server actions are queued by Pega's own action sequencer and run in order;
 *      every request serializes values from the DOM, and all our values are already in
 *      the DOM before the first one goes out, so re-renders come back with our values.
 *   2. one idle wait;
 *   3. verify everything; anything that didn't stick is retried one at a time (slow path).
 *
 * Don't stack actions whose *input* depends on a previous server round trip (e.g. a field
 * that only appears or enables after another field's refresh). Do those in a later batch.
 *
 * @returns report entries in item order
 */
export async function batch(items: readonly Item[]): Promise<Report[]> {
  const results = new Map<Item, Report>();
  const pending: { item: Item; value: string | boolean }[] = [];

  for (const item of items) {
    const k = kindOf(item.kind);
    const p = k.prepare(item.sel, item.value, item.label);
    if ("result" in p) {
      results.set(item, p.result);
      continue;
    }
    k.apply(p.el, p.value, optsOf(item));
    pending.push({ item, value: p.value });
  }

  if (pending.length) {
    await waitIdle();
    for (const { item, value } of pending) {
      if (!kindOf(item.kind).verify(item.sel, value)) {
        results.set(item, { label: item.label, status: "ok" });
      } else {
        XRT.log("Batch retry:", item.label);
        results.set(item, await one(item));
      }
    }
  }
  return items.map((item) => results.get(item)!);
}

/** What to type into an autocomplete and which result rows are acceptable. */
export interface AutocompleteWant {
  type: string;
  /** Acceptable row codes (case-insensitive). */
  codes?: string[];
  /** Acceptable row descriptions (case/space-insensitive). */
  names?: string[];
}

/** The code a Pega result row stands for (`data-gargs='["AA"]'`), or null. */
function rowCode(row: Element): string | null {
  try {
    const args: unknown = JSON.parse(row.getAttribute("data-gargs") || "");
    return Array.isArray(args) && args[0] ? String(args[0]).toUpperCase() : null;
  } catch {
    return null;
  }
}

/**
 * Pega AutoCompleteAG: type, wait for the results grid, click the matching row.
 * A row matches when its code equals one of `codes` or its description equals one of `names`.
 * @param sel visible text input selector
 */
export async function autocomplete(sel: string, want: AutocompleteWant, label: string): Promise<Report> {
  const norm = CountryCodes.norm;
  const codes = (want.codes || []).map((c) => String(c).toUpperCase());
  const names = (want.names || []).map(norm);
  const rowDescription = (row: Element): string => {
    const cell = row.querySelectorAll("td")[1];
    return cell ? norm(cell.textContent) : "";
  };

  let el = $<HTMLInputElement>(sel);
  if (!el) return { label, status: "failed", note: "field not found" };
  if (el.disabled) return { label, status: "failed", note: "field is disabled" };
  if (!want.type) return { label, status: "skipped", note: NO_VALUE };

  // Mark existing result rows so we only accept fresh ones.
  for (const r of $$("tr[data-gargs]")) r.setAttribute("data-xrt-stale", "1");

  const real = focus(el);
  setValue(el, "");
  fire(el, "input");
  // Type character by character; Pega searches on keyup.
  let typed = "";
  for (const ch of want.type) {
    typed += ch;
    key(el, "keydown", ch);
    key(el, "keypress", ch);
    setValue(el, typed);
    fire(el, "input");
    key(el, "keyup", ch);
    await sleep(30);
  }

  const rows = await waitFor(
    () => {
      const fresh = $$("tr[data-gargs]:not([data-xrt-stale])").filter(isVisible);
      return fresh.length ? fresh : null;
    },
    { timeout: config.autocompleteTimeout }
  );

  const match = rows?.find((r) => {
    const c = rowCode(r);
    const desc = rowDescription(r);
    return (!!c && codes.includes(c)) || (!!desc && names.includes(desc));
  });
  const picked = match ? rowCode(match) : null;
  if (!match || !picked) {
    key(el, "keydown", "Escape");
    key(el, "keyup", "Escape");
    blur(el, real);
    await waitIdle();
    return {
      label,
      status: "manual",
      note: rows ? "no matching entry in the NICS list" : "NICS list did not appear",
    };
  }

  const target = match.querySelector("td") || match;
  mouse(target, "mousedown");
  mouse(target, "mouseup");
  mouse(target, "click");
  await waitIdle();

  // Verify: a hidden twin (same name) holds the code when present; otherwise the visible input
  // shows the code or the description.
  el = $<HTMLInputElement>(sel);
  const twin = el ? hiddenTwin(el) : null;
  const shown = el ? norm(el.value) : "";
  const description = rowDescription(match);
  const ok =
    (!!twin && twin.value.toUpperCase() === picked) ||
    shown === picked ||
    names.includes(shown) ||
    (!!description && shown === description);
  return ok ? { label, status: "ok" } : { label, status: "failed", note: "selection did not stick" };
}

/** Click a link/button and wait for idle. */
export async function click(sel: string, label: string): Promise<Report> {
  const el = $(sel);
  if (!el) return { label, status: "failed", note: "control not found" };
  el.click();
  await waitIdle();
  return { label, status: "ok" };
}
