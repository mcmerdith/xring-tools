/**
 * Checkbox list for feature flags, shared by the popup and the options page.
 */
import * as Settings from "./settings.ts";

export interface RenderOptions {
  /** Flag key → question to confirm before turning that flag ON. */
  confirmOn?: Partial<Record<keyof Settings.Settings, string>>;
  onSaved?: (settings: Settings.Settings) => void;
}

/**
 * Render the flags that belong on `page` into `host`, each saving itself when toggled.
 * @returns the current settings
 */
export async function render(
  host: HTMLElement,
  page: Settings.Flag["page"],
  { confirmOn = {}, onSaved }: RenderOptions = {}
): Promise<Settings.Settings> {
  const current = await Settings.load();
  host.replaceChildren(
    ...Settings.FLAGS.filter((f) => f.page === page).map((f) => {
      const label = document.createElement("label");
      label.className = "flag";

      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = current[f.key];
      box.addEventListener("change", async () => {
        const question = confirmOn[f.key];
        if (box.checked && question && !window.confirm(question)) {
          box.checked = false;
          return;
        }
        const saved = await Settings.save({ [f.key]: box.checked });
        onSaved?.(saved);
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
