/**
 * Replaying what a user does to a form control, so the page's own handlers (Pega on NICS,
 * jQuery on FastBound) see the change: real focus, the native value setter, bubbling
 * input/change, and a real blur.
 */
(function (root) {
  "use strict";

  const XRT = (root.XRT = root.XRT || {});
  const Input = (XRT.Input = {});

  /** Set `.value` through the element's native setter (frameworks that wrap it still notice). */
  Input.setValue = function (el, value) {
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : el instanceof HTMLSelectElement
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
  };

  /**
   * Focus for real. If the tab isn't focused the events don't fire, so dispatch them.
   * @returns {boolean} whether the element really took focus (pass it to `blur`)
   */
  Input.focus = function (el) {
    el.focus();
    if (document.activeElement === el) return true;
    el.dispatchEvent(new FocusEvent("focus"));
    el.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    return false;
  };

  /** Blur for real; dispatch the events only if the real blur could not have fired them. */
  Input.blur = function (el, wasReallyFocused) {
    el.blur();
    if (!wasReallyFocused || document.activeElement === el) {
      el.dispatchEvent(new FocusEvent("blur"));
      el.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    }
  };

  /** Dispatch a bubbling event (delegated listeners only see bubbling ones). */
  Input.fire = function (el, type) {
    el.dispatchEvent(new Event(type, { bubbles: true }));
  };

  /** The whole sequence for a text input, textarea or select: focus → value → input → change → blur. */
  Input.type = function (el, value) {
    const real = Input.focus(el);
    Input.setValue(el, value);
    Input.fire(el, "input");
    Input.fire(el, "change");
    Input.blur(el, real);
  };
})(typeof globalThis !== "undefined" ? globalThis : self);
