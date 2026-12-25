/**
 * ParkPulse — OverrideDialog
 *
 * Every correction an attendant makes is audited: corrected plate, a reason,
 * and the attendant's ID are all required before the request leaves the
 * browser. The dialog is a singleton, so there is never more than one open,
 * and it restores focus to whatever opened it.
 */

import { el } from "../dom.js";
import { api, ApiError } from "../api.js";
import { openDialog, closeDialog } from "./dialog.js";
import { toast } from "./toast.js";
import { plateDisplay } from "../format.js";

const ATTENDANT_KEY = "parkpulse.attendant";
const PLATE_RE = /^[A-Z]{2}\d{1,2}[A-Z]{1,3}\d{3,4}$/;

// Common OCR confusions. The resolver offers one-tap fixes for exactly these,
// because retyping eleven characters to fix one is how mistakes happen.
const CONFUSIONS = [
  ["0", "O"],
  ["1", "I"],
  ["8", "B"],
  ["5", "S"],
  ["2", "Z"],
];

const EVENT_REASONS = ["Misread", "Damaged Plate", "Foreign Format", "Manual Entry"];
const BAY_REASONS = ["Manual Entry", "Misread", "Damaged Plate", "Foreign Format", "Barrier Issue"];

/** @param {string} value */
export function normalisePlate(value) {
  return String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** @type {HTMLDialogElement|null} */
let dialog = null;
/** @type {any} */
let context = null;

function buildDialog() {
  const plateInput = el("input", {
    className: "input input--plate",
    attrs: {
      id: "ovPlate",
      name: "plate",
      type: "text",
      autocomplete: "off",
      autocapitalize: "characters",
      spellcheck: "false",
      maxlength: "14",
      "aria-describedby": "ovPlateHint ovError",
    },
    on: {
      input: () => {
        const clean = normalisePlate(plateInput.value);
        plateInput.setCustomValidity("");
        plateInput.classList.toggle(
          "is-invalid",
          clean.length > 0 && !PLATE_RE.test(clean),
        );
        renderResolver(plateInput);
      },
    },
  });

  const reasonSelect = el("select", {
    className: "input",
    attrs: { id: "ovReason", name: "reason" },
  });

  const attendant = el("input", {
    className: "input",
    attrs: {
      id: "ovAttendant",
      name: "attendant_id",
      type: "text",
      autocomplete: "off",
      maxlength: "40",
      placeholder: "e.g. ATT-07",
      "aria-describedby": "ovError",
    },
  });

  const notes = el("textarea", {
    className: "input",
    attrs: { id: "ovNotes", name: "notes", rows: "2", maxlength: "400" },
  });

  const error = el("p", {
    className: "field__error",
    attrs: { id: "ovError", role: "alert" },
  });
  error.hidden = true;

  const submit = el("button", {
    className: "btn btn--accent",
    attrs: { type: "submit" },
    textContent: "Save override",
  });

  const form = el("form", { className: "override__form", attrs: { novalidate: "" } }, [
    el("header", { className: "override__head" }, [
      el("p", { className: "eyebrow", id: "ovKicker", textContent: "Override" }),
      el("h2", { className: "override__title", id: "ovTitle", textContent: "Correct a plate" }),
      el("p", { className: "override__context", id: "ovContext" }),
    ]),
    el("div", { className: "field", dataset: { field: "plate" } }, [
      el("label", { className: "field__label", attrs: { for: "ovPlate" } }, [
        "Correct plate ",
        el("span", { textContent: "required" }),
      ]),
      plateInput,
      el("p", {
        className: "field__hint",
        id: "ovPlateHint",
        textContent: "Format KA 02 MN 1234. Spaces and dashes are fine.",
      }),
      el("div", {
        className: "resolver",
        id: "ovResolver",
        attrs: { "aria-label": "Ambiguous character fixes" },
      }),
    ]),
    el("div", { className: "field" }, [
      el("label", { className: "field__label", attrs: { for: "ovReason" } }, [
        "Reason ",
        el("span", { textContent: "required" }),
      ]),
      reasonSelect,
    ]),
    el("div", { className: "field" }, [
      el("label", { className: "field__label", attrs: { for: "ovAttendant" } }, [
        "Attendant ID ",
        el("span", { textContent: "required" }),
      ]),
      attendant,
    ]),
    el("div", { className: "field" }, [
      el("label", { className: "field__label", attrs: { for: "ovNotes" } }, [
        "Notes ",
        el("span", { textContent: "optional" }),
      ]),
      notes,
    ]),
    error,
    el("footer", { className: "override__actions" }, [
      el("button", {
        className: "btn btn--outline",
        attrs: { type: "button" },
        textContent: "Cancel",
        on: { click: () => closeDialog(dialog) },
      }),
      submit,
    ]),
  ]);

  const node = /** @type {HTMLDialogElement} */ (
    el("dialog", {
      className: "sheet override",
      attrs: { id: "overrideDialog", "aria-labelledby": "ovTitle" },
    }, [form])
  );

  node.addEventListener("close", () => {
    context = null;
    error.hidden = true;
    plateInput.classList.remove("is-invalid");
    plateInput.value = "";
    notes.value = "";
    submit.removeAttribute("aria-busy");
    submit.disabled = false;
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    save({ plateInput, reasonSelect, attendant, notes, error, submit });
  });

  // Clicking the backdrop (outside the form) closes, like the other sheets.
  node.addEventListener("click", (event) => {
    if (event.target === node) closeDialog(node);
  });

  document.body.append(node);

  return {
    node,
    plateInput,
    reasonSelect,
    attendant,
    notes,
    error,
    submit,
    title: /** @type {HTMLElement} */ (node.querySelector("#ovTitle")),
    kicker: /** @type {HTMLElement} */ (node.querySelector("#ovKicker")),
    contextLine: /** @type {HTMLElement} */ (node.querySelector("#ovContext")),
    plateField: /** @type {HTMLElement} */ (node.querySelector('[data-field="plate"]')),
  };
}

function parts() {
  if (!dialog) dialog = buildDialog().node;
  const node = dialog;
  return {
    node,
    plateInput: /** @type {HTMLInputElement} */ (node.querySelector("#ovPlate")),
    plateField: /** @type {HTMLElement} */ (node.querySelector('[data-field="plate"]')),
    reasonSelect: /** @type {HTMLSelectElement} */ (node.querySelector("#ovReason")),
    attendant: /** @type {HTMLInputElement} */ (node.querySelector("#ovAttendant")),
    notes: /** @type {HTMLTextAreaElement} */ (node.querySelector("#ovNotes")),
    error: /** @type {HTMLElement} */ (node.querySelector("#ovError")),
    submit: /** @type {HTMLButtonElement} */ (node.querySelector('button[type="submit"]')),
    title: /** @type {HTMLElement} */ (node.querySelector("#ovTitle")),
    kicker: /** @type {HTMLElement} */ (node.querySelector("#ovKicker")),
    contextLine: /** @type {HTMLElement} */ (node.querySelector("#ovContext")),
  };
}

/**
 * Swap suggestions for one ambiguous character at a time.
 * @param {HTMLInputElement} plateInput
 */
function renderResolver(plateInput) {
  const host = plateInput.closest("form")?.querySelector("#ovResolver");
  if (!host) return;

  host.replaceChildren();

  const value = normalisePlate(plateInput.value);
  if (!value) return;

  /** @type {Array<{index: number, from: string, to: string, candidate: string}>} */
  const options = [];

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    for (const [a, b] of CONFUSIONS) {
      if (char === a || char === b) {
        const replacement = char === a ? b : a;
        options.push({
          index,
          from: char,
          to: replacement,
          candidate: `${value.slice(0, index)}${replacement}${value.slice(index + 1)}`,
        });
      }
    }
  }

  if (!options.length) return;

  for (const option of options.slice(0, 6)) {
    host.append(
      el("button", {
        className: "resolver__chip",
        attrs: {
          type: "button",
          title: `Replace character ${option.index + 1}: ${option.from} → ${option.to}`,
        },
        textContent: `${option.index + 1}: ${option.from}→${option.to}`,
        on: {
          click: () => {
            plateInput.value = option.candidate;
            plateInput.dispatchEvent(new Event("input", { bubbles: true }));
            plateInput.focus();
            plateInput.setSelectionRange(option.index + 1, option.index + 1);
          },
        },
      }),
    );
  }
}

/** @param {string} message */
function showError(message) {
  const { error } = parts();
  error.textContent = message;
  error.hidden = false;
}

function hideError() {
  const { error } = parts();
  error.hidden = true;
  error.textContent = "";
}

async function save({ plateInput, reasonSelect, attendant, notes, submit }) {
  hideError();

  const plate = normalisePlate(plateInput.value);
  const needsPlate = context && context.mode === "event"
    ? true
    : context && context.action !== "release";

  if (needsPlate && !PLATE_RE.test(plate)) {
    showError("Enter the corrected registration number, e.g. KA 02 MN 1234.");
    plateInput.focus();
    return;
  }

  if (!context) return;

  if (!reasonSelect.value) {
    showError("Choose a reason for the override.");
    reasonSelect.focus();
    return;
  }

  const attendantId = attendant.value.trim();
  if (!attendantId) {
    showError("Attendant ID is required — the override is written to the audit log.");
    attendant.focus();
    return;
  }

  window.localStorage.setItem(ATTENDANT_KEY, attendantId);

  const payload = {
    plate: needsPlate ? plate : undefined,
    reason: reasonSelect.value,
    attendant_id: attendantId,
    notes: notes.value.trim(),
  };

  submit.disabled = true;
  submit.setAttribute("aria-busy", "true");

  try {
    let result;
    if (context.mode === "event") {
      result = await api.overrideEvent(context.event.id, payload);
    } else {
      result = await api.overrideBay(context.bay.id, {
        action: context.action,
        ...payload,
      });
    }

    toast(
      context.mode === "event"
        ? `Event #${context.event.id} corrected to ${plateDisplay(plate)}.`
        : `Bay P${String(context.bay.id).padStart(2, "0")} updated.`,
      { hint: "Audit entry written" },
    );

    const done = context.onDone;
    closeDialog(/** @type {HTMLDialogElement} */ (document.getElementById("overrideDialog")));
    if (typeof done === "function") done(result);
  } catch (error) {
    const message =
      error instanceof ApiError
        ? error.message
        : "Could not save the override. Check the connection and retry.";
    showError(message);
    submit.disabled = false;
    submit.removeAttribute("aria-busy");
  }
}

/**
 * Open the correction sheet.
 *
 * @param {{
 *   mode: 'event'|'bay',
 *   event?: any,
 *   bay?: {id: number, tier?: string, occupied?: boolean, plate?: string},
 *   action?: 'assign'|'release'|'reassign',
 *   onDone?: (result: any) => void
 * }} options
 */
export function openOverrideDialog(options) {
  const view = parts();
  const { mode, event, bay, action = "assign", onDone } = options;

  const needsPlate = mode === "event" ? true : action !== "release";

  view.plateField.hidden = !needsPlate;

  if (mode === "event") {
    view.kicker.textContent = `Gate event #${event.id}`;
    view.title.textContent = "Correct this read";
    view.contextLine.textContent = [
      event.decision,
      event.confidence === null || event.confidence === undefined
        ? "no confidence"
        : `${Math.round(event.confidence * 100)}% confidence`,
      event.slot_number ? `bay P${String(event.slot_number).padStart(2, "0")}` : "",
    ].filter(Boolean).join(" · ");
  } else {
    view.kicker.textContent = `Bay P${String(bay.id).padStart(2, "0")}`;
    view.title.textContent = action === "release" ? "Release this bay" : "Assign a plate";
    view.contextLine.textContent = [
      bay.tier ? `${bay.tier} bay` : "",
      bay.plate ? `currently ${plateDisplay(bay.plate)}` : "",
    ].filter(Boolean).join(" · ");
  }

  const reasons = mode === "event" ? EVENT_REASONS : BAY_REASONS;
  view.reasonSelect.replaceChildren(
    el("option", { textContent: "Choose a reason", attrs: { value: "" } }),
    ...reasons.map((reason) =>
      el("option", { textContent: reason, attrs: { value: reason } }),
    ),
  );
  view.reasonSelect.value = mode === "bay" && action === "assign" ? "Manual Entry" : "";

  // Seed with what the camera read: correcting one character beats retyping.
  view.plateInput.value =
    mode === "event"
      ? event.plate_normalized || event.plate_raw || ""
      : bay.plate || "";
  const resolver = view.node.querySelector("#ovResolver");
  if (resolver) resolver.replaceChildren();
  // Offer fixes straight away for a pre-filled plate, before any typing.
  if (needsPlate) renderResolver(view.plateInput);
  view.notes.value = "";
  view.attendant.value = window.localStorage.getItem(ATTENDANT_KEY) || "";
  view.submit.disabled = false;
  view.submit.removeAttribute("aria-busy");
  hideError();

  context = { mode, event, bay, action, onDone };

  dialog = view.node;
  openDialog(view.node, { focus: needsPlate ? view.plateInput : view.reasonSelect });

  if (needsPlate) {
    // Preselect the existing text so typing replaces it outright.
    requestAnimationFrame(() => {
      view.plateInput.focus();
      view.plateInput.select();
    });
  }
}
