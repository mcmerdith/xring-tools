/**
 * On-page UI for content scripts: the notification banner, modal questions, the Dev Mode
 * strip, tab-title pinning and field highlighting.
 *
 * Shadow DOM isolates everything from page CSS; all text goes through textContent (never
 * innerHTML).
 */

export type Level = "info" | "success" | "warning" | "error";

const TOP_Z = "2147483647";
const COLORS: Record<Level, { bg: string; border: string }> = {
  info: { bg: "#1e3a5f", border: "#3b82f6" },
  success: { bg: "#14532d", border: "#22c55e" },
  warning: { bg: "#713f12", border: "#f59e0b" },
  error: { bg: "#7f1d1d", border: "#ef4444" },
};

/** Find or create a shadow host element; `init` runs once, when it is created. */
function shadowHost(id: string, hostCss: string, init: (shadow: ShadowRoot) => void): ShadowRoot {
  const existing = document.getElementById(id);
  if (existing?.shadowRoot) return existing.shadowRoot;
  const el = document.createElement("div");
  el.id = id;
  el.style.cssText = hostCss;
  const shadow = el.attachShadow({ mode: "open" });
  init(shadow);
  (document.body || document.documentElement).appendChild(el);
  return shadow;
}

function addStyle(shadow: ShadowRoot, css: string): void {
  const style = document.createElement("style");
  style.textContent = css;
  shadow.appendChild(style);
}

function div(className: string, text?: string): HTMLDivElement {
  const el = document.createElement("div");
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

// ---------------------------------------------------------------------------
// Banner (top-right toast): progress and results. One at a time.
// ---------------------------------------------------------------------------

const BANNER_HOST_ID = "xrt-banner-host";
let hideTimer: ReturnType<typeof setTimeout> | undefined;

function bannerHost(): ShadowRoot {
  return shadowHost(BANNER_HOST_ID, `position:fixed;top:12px;right:12px;z-index:${TOP_Z};`, (shadow) =>
    addStyle(
      shadow,
      `
      .box { font: 13px/1.4 system-ui, sans-serif; color: #fff; max-width: 380px;
             border-left: 4px solid; border-radius: 6px; padding: 10px 32px 10px 12px;
             box-shadow: 0 4px 16px rgba(0,0,0,.35); position: relative; }
      .title { font-weight: 600; margin-bottom: 4px; }
      ul { margin: 6px 0 0; padding-left: 18px; }
      li { margin: 2px 0; }
      details { margin-top: 8px; }
      summary { cursor: pointer; font-weight: 600; }
      .actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
      .action { font: inherit; font-weight: 600; color: #fff; background: rgba(255,255,255,.16);
                border: 1px solid rgba(255,255,255,.55); border-radius: 4px; padding: 3px 10px;
                cursor: pointer; }
      .action:hover { background: rgba(255,255,255,.28); }
      .close { position: absolute; top: 6px; right: 6px; background: none; border: 0;
               color: #fff; font-size: 16px; cursor: pointer; line-height: 1; }
    `
    )
  );
}

export interface BannerOptions {
  level?: Level;
  title: string;
  lines?: string[];
  /** Buttons under the text. Clicking one does not close the banner. */
  actions?: { label: string; onClick: () => void }[];
  /** Hide after this long; 0 (default) keeps it until dismissed or replaced. */
  timeoutMs?: number;
}

/** Show (or replace) the banner. */
export function banner({ level = "info", title, lines = [], actions = [], timeoutMs = 0 }: BannerOptions): void {
  const shadow = bannerHost();
  shadow.querySelector(".box")?.remove();
  clearTimeout(hideTimer);

  const c = COLORS[level];
  const box = div("box");
  box.setAttribute("role", level === "error" || level === "warning" ? "alert" : "status");
  box.style.background = c.bg;
  box.style.borderColor = c.border;
  box.appendChild(div("title", "X-Ring Tools: " + title));

  if (lines.length) {
    const ul = document.createElement("ul");
    for (const line of lines) {
      const li = document.createElement("li");
      li.textContent = line;
      ul.appendChild(li);
    }
    box.appendChild(ul);
  }

  if (actions.length) {
    const row = div("actions");
    for (const action of actions) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "action";
      button.textContent = action.label;
      button.addEventListener("click", action.onClick);
      row.appendChild(button);
    }
    box.appendChild(row);
  }

  const close = document.createElement("button");
  close.type = "button";
  close.className = "close";
  close.setAttribute("aria-label", "Dismiss");
  close.textContent = "×";
  close.addEventListener("click", () => box.remove());
  box.appendChild(close);

  shadow.appendChild(box);
  if (timeoutMs > 0) hideTimer = setTimeout(() => box.remove(), timeoutMs);
}

// ---------------------------------------------------------------------------
// Modal questions: decisions the user must not miss.
// ---------------------------------------------------------------------------

const MODAL_HOST_ID = "xrt-modal-host";

export interface AskAction {
  label: string;
  primary?: boolean;
  onClick?: () => void;
}

/** One part of a question, with its own buttons (see `AskOptions.items`). */
export interface AskItem {
  lines: string[];
  actions: AskAction[];
}

export interface AskOptions {
  /** Asking again with the same id replaces the earlier question. */
  id: string;
  title: string;
  lines?: string[];
  /** More to read, folded away under `summary` until the user opens it. */
  more?: { summary: string; lines: string[] };
  /**
   * Parts answered one by one: a button takes its own item away, and the question goes once
   * no item is left. `actions` then answer everything that remains.
   */
  items?: AskItem[];
  actions: AskAction[];
}

/**
 * Ask the user to choose, in a modal over the page. A question stays until it is answered:
 * it can't be dismissed, banners don't replace it, and it waits for the user even if the tab
 * is in the background (window.confirm() is suppressed there). Several questions stack in the
 * same modal.
 */
export function ask({ id, title, lines = [], more, items = [], actions }: AskOptions): void {
  const shadow = shadowHost(MODAL_HOST_ID, `position:fixed;inset:0;z-index:${TOP_Z};`, (root) => {
    addStyle(
      root,
      `
      .backdrop { position: fixed; inset: 0; background: rgba(0,0,0,.55); display: flex;
                  align-items: center; justify-content: center; padding: 24px; }
      .dialog { font: 14px/1.45 system-ui, sans-serif; color: #111; background: #fff;
                border-top: 6px solid ${COLORS.warning.border}; border-radius: 8px;
                box-shadow: 0 12px 48px rgba(0,0,0,.5); width: 460px; max-width: 100%;
                max-height: 100%; overflow: auto; padding: 18px 20px; }
      .brand { font-size: 12px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase;
               color: #92400e; margin-bottom: 6px; }
      .ask + .ask { border-top: 1px solid #e5e7eb; margin-top: 16px; padding-top: 16px; }
      .title { font-size: 16px; font-weight: 600; margin-bottom: 6px; }
      .line { margin: 2px 0; overflow-wrap: anywhere; }
      .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
      .item { background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 6px;
              padding: 10px 12px; margin-top: 10px; }
      .item .actions { margin-top: 8px; }
      button { font: inherit; border-radius: 6px; padding: 7px 14px; cursor: pointer;
               border: 1px solid #9ca3af; background: #fff; color: #111; }
      button.primary { background: #b45309; border-color: #b45309; color: #fff; font-weight: 600; }
      button:focus-visible { outline: 3px solid #2563eb; outline-offset: 2px; }
    `
    );
    const backdrop = div("backdrop");
    const dialog = div("dialog");
    dialog.setAttribute("role", "alertdialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-label", "X-Ring Tools needs a decision");
    dialog.appendChild(div("brand", "X-Ring Tools"));
    backdrop.appendChild(dialog);
    root.appendChild(backdrop);
  });
  const dialog = shadow.querySelector(".dialog")!;

  const questions = (): Element[] => [...dialog.querySelectorAll(".ask")];
  questions().find((q) => q.getAttribute("data-ask") === id)?.remove();

  const box = div("ask");
  box.setAttribute("data-ask", id);
  box.appendChild(div("title", title));
  for (const line of lines) box.appendChild(div("line", line));
  if (more) {
    const fold = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = more.summary;
    fold.appendChild(summary);
    for (const line of more.lines) fold.appendChild(div("line", line));
    box.appendChild(fold);
  }

  const close = (): void => {
    box.remove();
    // Last question answered: take the modal away.
    if (!questions().length) document.getElementById(MODAL_HOST_ID)?.remove();
  };
  /** A row of buttons; `done` runs before the button's own handler. */
  const buttons = (list: AskAction[], done: () => void): HTMLDivElement => {
    const row = div("actions");
    for (const action of list) {
      const button = document.createElement("button");
      button.type = "button";
      if (action.primary) button.className = "primary";
      button.textContent = action.label;
      button.addEventListener("click", () => {
        done();
        action.onClick?.();
      });
      row.appendChild(button);
    }
    return row;
  };

  for (const item of items) {
    const part = div("item");
    for (const line of item.lines) part.appendChild(div("line", line));
    part.appendChild(
      buttons(item.actions, () => {
        part.remove();
        if (!box.querySelector(".item")) close();
      })
    );
    box.appendChild(part);
  }
  if (actions.length) box.appendChild(buttons(actions, close));
  dialog.appendChild(box);
  box.querySelector("button")?.focus();
}

/** Take back a question that no longer applies (see `ask`). */
export function unask(id: string): void {
  const host = document.getElementById(MODAL_HOST_ID);
  const dialog = host?.shadowRoot?.querySelector(".dialog");
  if (!host || !dialog) return;
  [...dialog.querySelectorAll(".ask")].find((q) => q.getAttribute("data-ask") === id)?.remove();
  if (!dialog.querySelector(".ask")) host.remove();
}

// ---------------------------------------------------------------------------
// Dev Mode strip
// ---------------------------------------------------------------------------

const DEV_HOST_ID = "xrt-devmode-host";

/** Persistent Dev Mode warning (bottom-left), separate from the banner. */
export function devModeStrip(on: boolean): void {
  if (!on) {
    document.getElementById(DEV_HOST_ID)?.remove();
    return;
  }
  shadowHost(DEV_HOST_ID, `position:fixed;bottom:12px;left:12px;z-index:${TOP_Z};`, (shadow) => {
    const box = div("", "X-Ring Tools is in DEV MODE. Do not use it for real background checks.");
    box.setAttribute("role", "alert");
    box.style.cssText =
      "font:600 13px/1.4 system-ui,sans-serif;color:#fff;background:#b91c1c;border:2px solid #fecaca;" +
      "border-radius:6px;padding:8px 12px;box-shadow:0 4px 16px rgba(0,0,0,.35);max-width:360px;";
    shadow.appendChild(box);
  });
}

// ---------------------------------------------------------------------------
// Tab title and highlighting
// ---------------------------------------------------------------------------

let titleWanted: string | null = null;
let titleObserver: MutationObserver | null = null;

/**
 * Set the tab title and keep it: the page may rewrite document.title later (Pega does on
 * every harness change), so re-apply whenever <title> changes. Pass null to stop.
 */
export function pinTitle(text: string | null): void {
  titleWanted = text || null;
  if (!titleWanted) {
    titleObserver?.disconnect();
    titleObserver = null;
    return;
  }
  if (document.title !== titleWanted) document.title = titleWanted;
  if (!titleObserver) {
    titleObserver = new MutationObserver(() => {
      if (titleWanted && document.title !== titleWanted) document.title = titleWanted;
    });
    titleObserver.observe(document.head || document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }
}

/** Outline an element the extension filled, so the user can review it. */
export function highlight(el: HTMLElement | null): void {
  if (!el) return;
  el.style.outline = "3px solid #f59e0b";
  el.style.outlineOffset = "2px";
  el.addEventListener(
    "focus",
    () => {
      el.style.outline = "";
      el.style.outlineOffset = "";
    },
    { once: true }
  );
}
