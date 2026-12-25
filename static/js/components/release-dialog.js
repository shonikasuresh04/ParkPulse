/**
 * ParkPulse — release sheet
 * A single-field modal for releasing an immediate booking. Kept separate from
 * the bay inspector so the destructive path always asks for the plate again.
 */

import { releaseBay } from "../actions.js";
import { plate } from "../format.js";
import { closeDialog, openDialog } from "./dialog.js";
import { qs } from "../dom.js";

/** @type {HTMLFormElement|null} */
let form = null;
/** @type {HTMLInputElement|null} */
let input = null;
/** @type {HTMLElement|null} */
let error = null;
/** @type {HTMLButtonElement|null} */
let submit = null;

export function wireReleaseDialog() {
  form = /** @type {HTMLFormElement|null} */ (document.getElementById("releaseForm"));
  input = /** @type {HTMLInputElement|null} */ (document.getElementById("releaseVehicle"));
  error = document.getElementById("releaseError");
  submit = /** @type {HTMLButtonElement|null} */ (document.getElementById("releaseSubmit"));

  if (!form || !input || !submit) return;

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitRelease();
  });

  input.addEventListener("input", () => hideError());
}

/** @param {{vehicle?: string}} [options] */
export function openReleaseDialog(options = {}) {
  if (!form || !input) return;

  input.value = options.vehicle ? plate(options.vehicle) : "";
  hideError();
  openDialog(/** @type {HTMLDialogElement} */ (form.closest("dialog")), { focus: input });
}

async function submitRelease() {
  if (!input || !submit) return;

  if (!input.value.trim()) {
    showError("Enter the plate you want to release.");
    input.focus();
    return;
  }

  submit.disabled = true;
  submit.setAttribute("aria-busy", "true");
  submit.textContent = "Releasing…";

  const result = await releaseBay(input.value);

  submit.disabled = false;
  submit.removeAttribute("aria-busy");
  submit.textContent = "Release bay";

  if (result.ok) {
    input.value = "";
    closeDialog(/** @type {HTMLDialogElement} */ (form?.closest("dialog")));
  } else {
    showError(result.message);
  }
}

/** @param {string} message */
function showError(message) {
  if (!error) return;
  error.textContent = message;
  error.hidden = false;
}

function hideError() {
  if (!error) return;
  error.textContent = "";
  error.hidden = true;
}

export { qs };
