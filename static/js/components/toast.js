/**
 * ParkPulse — toasts
 * Transient confirmations for actions. The container is aria-live="polite"
 * and every toast is dismissible, so nothing blocks the user.
 */

import { el, icon } from "../dom.js";

const MAX_TOASTS = 3;
const DURATION = { success: 4500, error: 7000 };

/**
 * @param {string} message
 * @param {{type?: 'success'|'error', hint?: string, timeout?: number}} [options]
 */
export function toast(message, options = {}) {
  const region = document.getElementById("toasts");
  if (!region) return;

  const { type = "success", hint, timeout = DURATION[type] ?? 5000 } = options;

  while (region.children.length >= MAX_TOASTS) {
    region.firstElementChild?.remove();
  }

  const close = () => {
    if (!node.isConnected || node.dataset.leaving === "true") return;
    node.dataset.leaving = "true";
    window.setTimeout(() => node.remove(), 160);
  };

  const node = el("div", { className: `toast toast--${type}` }, [
    el("span", { className: "toast__dot", attrs: { "aria-hidden": "true" } }),
    el("div", { className: "toast__body" }, [
      el("span", { className: "toast__text", textContent: message }),
      hint ? el("span", { className: "toast__hint", textContent: hint }) : "",
    ]),
    el(
      "button",
      {
        className: "toast__close",
        attrs: { type: "button", "aria-label": "Dismiss notification" },
        on: { click: close },
      },
      [icon("M4 4l8 8M12 4l-8 8")],
    ),
  ]);

  region.append(node);

  // Pause the timer while the pointer rests on the toast.
  let timer = window.setTimeout(close, timeout);
  node.addEventListener("pointerenter", () => window.clearTimeout(timer));
  node.addEventListener("pointerleave", () => {
    timer = window.setTimeout(close, 2000);
  });
}
