/**
 * Replaying what a user does to a form control, so the page's own handlers (Pega on NICS,
 * jQuery on FastBound) see the change: real focus, the native value setter, bubbling
 * input/change, and a real blur.
 */

export type ValueElement = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

/** Set `.value` through the element's native setter (frameworks that wrap it still notice). */
export function setValue(el: ValueElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
}

/**
 * Focus for real. If the tab isn't focused the events don't fire, so dispatch them.
 * @returns whether the element really took focus (pass it to `blur`)
 */
export function focus(el: HTMLElement): boolean {
  el.focus();
  if (document.activeElement === el) return true;
  el.dispatchEvent(new FocusEvent("focus"));
  el.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  return false;
}

/** Blur for real; dispatch the events only if the real blur could not have fired them. */
export function blur(el: HTMLElement, wasReallyFocused: boolean): void {
  el.blur();
  if (!wasReallyFocused || document.activeElement === el) {
    el.dispatchEvent(new FocusEvent("blur"));
    el.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  }
}

/** Dispatch a bubbling event (delegated listeners only see bubbling ones). */
export function fire(el: Element, type: string): void {
  el.dispatchEvent(new Event(type, { bubbles: true }));
}

/** The whole sequence for a text input, textarea or select: focus → value → input → change → blur. */
export function type(el: ValueElement, value: string): void {
  const real = focus(el);
  setValue(el, value);
  fire(el, "input");
  fire(el, "change");
  blur(el, real);
}
