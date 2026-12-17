/**
 * Checkbox list for feature flags, shared by the popup and the options page.
 * Depends on: shared/settings.js
 */
(function (root) {
  "use strict";

  const XRT = (root.XRT = root.XRT || {});

  /**
   * Render the flags that belong on `page` into `host`, each saving itself when toggled.
   *
   * @param {HTMLElement} host
   * @param {"popup"|"options"} page  which flags (see `page` in shared/settings.js)
   * @param {{confirmOn?: Record<string, string>, onSaved?: (settings: object) => void}} [opts]
   *        confirmOn: flag key → question to confirm before turning that flag ON
   * @returns {Promise<object>} the current settings
   */
  async function render(host, page, { confirmOn = {}, onSaved } = {}) {
    const { Settings } = XRT;
    const current = await Settings.load();
    host.replaceChildren(
      ...Settings.FLAGS.filter((f) => f.page === page).map((f) => {
        const label = document.createElement("label");
        label.className = "flag";

        const box = document.createElement("input");
        box.type = "checkbox";
        box.checked = !!current[f.key];
        box.addEventListener("change", async () => {
          if (box.checked && confirmOn[f.key] && !window.confirm(confirmOn[f.key])) {
            box.checked = false;
            return;
          }
          const saved = await Settings.save({ [f.key]: box.checked });
          if (onSaved) onSaved(saved);
        });

        const name = document.createElement("span");
        name.className = "name";
        name.textContent = f.label;

        const help = document.createElement("span");
        help.className = "help";
        help.textContent = f.help;

        label.append(box, name, help);
        return label;
      })
    );
    return current;
  }

  XRT.FlagList = { render };
})(typeof globalThis !== "undefined" ? globalThis : self);
