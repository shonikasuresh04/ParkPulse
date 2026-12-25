/**
 * ParkPulse — attendant identity prompt
 *
 * Every audited action needs an attendant ID. Rather than scattering prompts
 * through the UI, this is the single place that asks, remembers the answer in
 * localStorage, and resolves to null when the operator backs out.
 */

import { el } from "../dom.js";
import { openDialog, closeDialog } from "./dialog.js";

const KEY = "parkpulse.attendant";

/** @type {HTMLDialogElement|null} */
let dialog = null;
/** @type {((value: string|null) => void)|null} */
let resolvePending = null;

export function storedAttendant() {
  try {
    return window.localStorage.getItem(KEY) || "";
  } catch {
    return "";
  }
}

export function rememberAttendant(value) {
  try {
    window.localStorage.setItem(KEY, value);
  } catch {
    /* private mode */
  }
}

function build() {
  const input = el("input", {
    className: "input",
    attrs: {
      id: "attendantInput",
      type: "text",
      placeholder: "e.g. ATT-07",
      autocomplete: "off",
      maxlength: "40",
      "aria-describedby": "attendantHint",
    },
  });

  const error = el("p", { className: "field__error", attrs: { role: "alert" } });
  error.hidden = true;

  const form = el("form", { className: "override__form", attrs: { novalidate: "" } }, [
    el("div", { className: "override__head" }, [
      el("p", { className: "eyebrow", textContent: "Audit trail" }),
      el("h2", { className: "override__title", textContent: "Who is on shift?" }),
      el("p", {
        className: "field__hint",
        id: "attendantHint",
        textContent: "Stored on this device so you only answer once per shift.",
      }),
    ]),
    el("div", { className: "field" }, [
      el("label", { className: "field__label", attrs: { for: "attendantInput" } }, [
        "Attendant ID ",
        el("span", { textContent: "required" }),
      ]),
      input,
    ]),
    error,
    el("footer", { className: "override__actions" }, [
      el("button", {
        className: "btn btn--outline",
        attrs: { type: "button" },
        textContent: "Cancel",
        on: {
          click: () => {
            closeDialog(/** @type {HTMLDialogElement} */ (dialog));
            settle(null);
          },
        },
      }),
      el("button", { className: "btn btn--accent", attrs: { type: "submit" }, textContent: "Continue" }),
    ]),
  ]);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const value = input.value.trim();
    if (!value) {
      error.textContent = "Enter your attendant ID.";
      error.hidden = false;
      input.focus();
      return;
    }
    rememberAttendant(value);
    closeDialog(/** @type {HTMLDialogElement} */ (dialog));
    settle(value);
  });

  const node = /** @type {HTMLDialogElement} */ (
    el("dialog", {
      className: "sheet",
      attrs: { id: "attendantDialog", "aria-labelledby": "attendantTitle" },
    }, [form])
  );

  node.addEventListener("close", () => settle(null));
  document.body.append(node);
  return node;
}

/** @param {string|null} value */
function settle(value) {
  const resolve = resolvePending;
  resolvePending = null;
  if (resolve) resolve(value);
}

/** @returns {Promise<string|null>} */
export function ensureAttendant() {
  const known = storedAttendant();
  if (known) return Promise.resolve(known);

  if (!dialog) dialog = build();
  if (!dialog) return Promise.resolve(null);

  const input = /** @type {HTMLInputElement} */ (dialog.querySelector("#attendantInput"));
  input.value = "";

  return new Promise((resolve) => {
    resolvePending = resolve;
    openDialog(dialog, { focus: input });
  });
}
