/**
 * On-page notification banner for content scripts.
 * Shadow DOM isolates it from page CSS; all text goes through textContent (never innerHTML).
 */
(function (root) {
  "use strict";

  const XRT = (root.XRT = root.XRT || {});
  const UI = (XRT.UI = {});

  const HOST_ID = "xrt-banner-host";
  const COLORS = {
    info: { bg: "#1e3a5f", border: "#3b82f6" },
    success: { bg: "#14532d", border: "#22c55e" },
    warning: { bg: "#713f12", border: "#f59e0b" },
    error: { bg: "#7f1d1d", border: "#ef4444" },
  };

  let hideTimer = null;

  function host() {
    let el = document.getElementById(HOST_ID);
    if (el && el.shadowRoot) return el.shadowRoot;
    el = document.createElement("div");
    el.id = HOST_ID;
    el.style.cssText = "position:fixed;top:12px;right:12px;z-index:2147483647;";
    const shadow = el.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
      .box { font: 13px/1.4 system-ui, sans-serif; color: #fff; max-width: 380px;
             border-left: 4px solid; border-radius: 6px; padding: 10px 32px 10px 12px;
             box-shadow: 0 4px 16px rgba(0,0,0,.35); position: relative; margin-bottom: 8px; }
      .title { font-weight: 600; margin-bottom: 4px; }
      ul { margin: 6px 0 0; padding-left: 18px; }
      li { margin: 2px 0; }
      .close { position: absolute; top: 6px; right: 6px; background: none; border: 0;
               color: #fff; font-size: 16px; cursor: pointer; line-height: 1; }
      .ask { padding-right: 12px; }
      .actions { display: flex; gap: 8px; margin-top: 8px; }
      .actions button { font: inherit; color: #fff; background: rgba(255,255,255,.12);
                        border: 1px solid rgba(255,255,255,.5); border-radius: 4px;
                        padding: 4px 10px; cursor: pointer; }
      .actions button.primary { background: #fff; color: #111; font-weight: 600; }
    `;
    shadow.appendChild(style);
    (document.body || document.documentElement).appendChild(el);
    return shadow;
  }

  /**
   * Show (or replace) the banner.
   * @param {{level?: "info"|"success"|"warning"|"error", title: string, lines?: string[], timeoutMs?: number}} opts
   */
  UI.banner = function ({ level = "info", title, lines = [], timeoutMs = 0 }) {
    const shadow = host();
    const old = shadow.querySelector(".box.banner");
    if (old) old.remove();
    clearTimeout(hideTimer);

    const c = COLORS[level] || COLORS.info;
    const box = document.createElement("div");
    box.className = "box banner";
    box.setAttribute("role", level === "error" || level === "warning" ? "alert" : "status");
    box.style.background = c.bg;
    box.style.borderColor = c.border;

    const t = document.createElement("div");
    t.className = "title";
    t.textContent = "X-Ring Tools: " + title;
    box.appendChild(t);

    if (lines.length) {
      const ul = document.createElement("ul");
      for (const line of lines) {
        const li = document.createElement("li");
        li.textContent = line;
        ul.appendChild(li);
      }
      box.appendChild(ul);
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
  };

  /**
   * Ask the user to choose. Unlike the banner, a question stays until it is answered: later
   * banners don't replace it, and it waits for the user even if the tab is in the background
   * (window.confirm() is suppressed there). Asking again with the same id replaces the question.
   *
   * @param {{id: string, title: string, lines?: string[],
   *          actions: {label: string, primary?: boolean, onClick?: () => void}[]}} opts
   */
  UI.ask = function ({ id, title, lines = [], actions }) {
    const shadow = host();
    for (const old of shadow.querySelectorAll(".box.ask")) {
      if (old.getAttribute("data-ask") === id) old.remove();
    }

    const box = document.createElement("div");
    box.className = "box ask";
    box.setAttribute("data-ask", id);
    box.setAttribute("role", "alertdialog");
    box.style.background = COLORS.warning.bg;
    box.style.borderColor = COLORS.warning.border;

    const t = document.createElement("div");
    t.className = "title";
    t.textContent = "X-Ring Tools: " + title;
    box.appendChild(t);

    for (const line of lines) {
      const d = document.createElement("div");
      d.textContent = line;
      box.appendChild(d);
    }

    const row = document.createElement("div");
    row.className = "actions";
    for (const a of actions) {
      const b = document.createElement("button");
      b.type = "button";
      if (a.primary) b.className = "primary";
      b.textContent = a.label;
      b.addEventListener("click", () => {
        box.remove();
        if (a.onClick) a.onClick();
      });
      row.appendChild(b);
    }
    box.appendChild(row);
    shadow.appendChild(box);
  };

  const DEV_HOST_ID = "xrt-devmode-host";

  /** Persistent Dev Mode warning (bottom-left), separate from the banner. */
  UI.devModeStrip = function (on) {
    const existing = document.getElementById(DEV_HOST_ID);
    if (!on) {
      if (existing) existing.remove();
      return;
    }
    if (existing) return;
    const el = document.createElement("div");
    el.id = DEV_HOST_ID;
    el.style.cssText = "position:fixed;bottom:12px;left:12px;z-index:2147483647;";
    const shadow = el.attachShadow({ mode: "open" });
    const box = document.createElement("div");
    box.setAttribute("role", "alert");
    box.style.cssText =
      "font:600 13px/1.4 system-ui,sans-serif;color:#fff;background:#b91c1c;border:2px solid #fecaca;" +
      "border-radius:6px;padding:8px 12px;box-shadow:0 4px 16px rgba(0,0,0,.35);max-width:360px;";
    box.textContent = "X-Ring Tools is in DEV MODE. Do not use it for real background checks.";
    shadow.appendChild(box);
    (document.body || document.documentElement).appendChild(el);
  };

  let titleWanted = null;
  let titleObserver = null;

  /**
   * Set the tab title and keep it: the page may rewrite document.title later (Pega does on
   * every harness change), so re-apply whenever <title> changes. Pass null to stop.
   */
  UI.pinTitle = function (text) {
    titleWanted = text || null;
    if (!titleWanted) {
      if (titleObserver) titleObserver.disconnect();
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
  };

  /** Outline an element the extension filled, so the user can review it. */
  UI.highlight = function (el) {
    if (!el) return;
    el.style.outline = "3px solid #f59e0b";
    el.style.outlineOffset = "2px";
    const clear = () => {
      el.style.outline = "";
      el.style.outlineOffset = "";
    };
    el.addEventListener("focus", clear, { once: true });
  };
})(typeof globalThis !== "undefined" ? globalThis : self);
