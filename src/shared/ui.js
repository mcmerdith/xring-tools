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
             box-shadow: 0 4px 16px rgba(0,0,0,.35); position: relative; }
      .title { font-weight: 600; margin-bottom: 4px; }
      ul { margin: 6px 0 0; padding-left: 18px; }
      li { margin: 2px 0; }
      button { position: absolute; top: 6px; right: 6px; background: none; border: 0;
               color: #fff; font-size: 16px; cursor: pointer; line-height: 1; }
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
    const old = shadow.querySelector(".box");
    if (old) old.remove();
    clearTimeout(hideTimer);

    const c = COLORS[level] || COLORS.info;
    const box = document.createElement("div");
    box.className = "box";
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
    close.setAttribute("aria-label", "Dismiss");
    close.textContent = "×";
    close.addEventListener("click", () => box.remove());
    box.appendChild(close);

    shadow.appendChild(box);
    if (timeoutMs > 0) hideTimer = setTimeout(() => box.remove(), timeoutMs);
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
