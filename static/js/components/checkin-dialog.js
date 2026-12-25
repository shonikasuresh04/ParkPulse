/**
 * ParkPulse — CheckInDialog
 *
 * Zero-hardware manual entry: type the plate, pick the vehicle class, and take
 * the bay the console recommends (or choose another). This is the path an
 * attendant uses all day when there is no camera at the gate at all.
 *
 * Opened by: "+ Manual vehicle entry", the N hotkey, or a tap on a vacant bay
 * in the floor plan.
 */

import { el } from "../dom.js";
import { api } from "../api.js";
import { openDialog, closeDialog } from "./dialog.js";
import { toast } from "./toast.js";
import { ensureAttendant } from "./attendant-prompt.js";
import { plateDisplay } from "../format.js";

const VEHICLE_CLASSES = [
  { value: "sedan", label: "Standard", hint: "Sedan / hatchback footprint" },
  { value: "suv", label: "Large / SUV", hint: "Needs a large bay" },
  { value: "hatchback", label: "Compact", hint: "Fits a small bay" },
  { value: "ev", label: "EV", hint: "Charging bay" },
];

const PLATE_RE = /^[A-Z0-9][A-Z0-9 -]{2,19}$/;

/** @param {string} value */
function clean(value) {
  return String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 14);
}

/** @type {HTMLDialogElement|null} */
let dialog = null;
/** @type {any} */
let ui = null;
/** @type {any} */
let context = { bays: [], zoneName: "", slot: null, onDone: null };

const FREE_STATUSES = new Set(["vacant"]);

function build() {
  const plateInput = el("input", {
    className: "input input--plate",
    attrs: {
      id: "ciPlate",
      name: "plate",
      type: "text",
      inputmode: "text",
      autocomplete: "off",
      autocapitalize: "characters",
      spellcheck: "false",
      maxlength: "14",
      placeholder: "KA 05 HJ 8821",
      "aria-describedby": "ciPlateHint ciError",
      autofocus: "",
    },
    on: {
      input: () => {
        const caretAtEnd = plateInput.selectionStart === plateInput.value.length;
        const next = clean(plateInput.value);
        if (plateInput.value !== next) {
          plateInput.value = next;
          if (caretAtEnd) plateInput.setSelectionRange(next.length, next.length);
        }
        plateInput.classList.toggle("is-invalid", next.length > 0 && !PLATE_RE.test(next));
        hideError();
      },
    },
  });

  const classSelect = el("select", {
    className: "input",
    attrs: { id: "ciClass", name: "vehicle_type" },
  });
  for (const option of VEHICLE_CLASSES) {
    classSelect.append(el("option", { attrs: { value: option.value }, textContent: option.label }));
  }

  const baySelect = el("select", {
    className: "input",
    attrs: { id: "ciBay", name: "slot" },
  });

  const recommendation = el("p", { className: "field__hint", id: "ciRecommendation" });

  const error = el("p", { className: "field__error", attrs: { id: "ciError", role: "alert" } });
  error.hidden = true;

  const submit = el("button", {
    className: "btn btn--accent",
    attrs: { type: "submit" },
    textContent: "Park vehicle",
  });

  const zoneLine = el("p", { className: "checkin__context", id: "ciContext" });

  const form = el("form", { className: "checkin__form", attrs: { novalidate: "" } }, [
    el("header", { className: "checkin__head" }, [
      el("p", { className: "eyebrow", textContent: "Manual entry" }),
      el("h2", { className: "checkin__title", id: "ciTitle", textContent: "Park a vehicle by hand" }),
      zoneLine,
    ]),
    el("div", { className: "field", dataset: { field: "plate" } }, [
      el("label", { className: "field__label", attrs: { for: "ciPlate" } }, [
        "Plate number ",
        el("span", { textContent: "required" }),
      ]),
      plateInput,
      el("p", {
        className: "field__hint",
        id: "ciPlateHint",
        textContent: "Auto-capitalised. Spaces and dashes are ignored.",
      }),
    ]),
    el("div", { className: "checkin__grid" }, [
      el("div", { className: "field" }, [
        el("label", { className: "field__label", attrs: { for: "ciClass" } }, ["Vehicle class"]),
        classSelect,
      ]),
      el("div", { className: "field" }, [
        el("label", { className: "field__label", attrs: { for: "ciBay" } }, ["Bay"]),
        baySelect,
      ]),
    ]),
    recommendation,
    error,
    el("footer", { className: "checkin__actions" }, [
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
      className: "sheet checkin",
      attrs: { id: "checkinDialog", "aria-labelledby": "ciTitle" },
    }, [form])
  );

  node.addEventListener("close", () => {
    ui?.error && (ui.error.hidden = true);
    submit.removeAttribute("aria-busy");
    submit.disabled = false;
  });
  node.addEventListener("click", (event) => {
    if (event.target === node) closeDialog(node);
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void save();
  });

  document.body.append(node);

  return { node, plateInput, classSelect, baySelect, recommendation, error, submit, zoneLine };
}

function hideError() {
  if (ui?.error) ui.error.hidden = true;
}

/** @param {string} message */
function showError(message) {
  if (!ui?.error) return;
  ui.error.textContent = message;
  ui.error.hidden = false;
}

/** Fill the bay dropdown with what is free right now. */
function fillBays(preferred) {
  if (!ui) return;
  const bays = context.bays || [];
  ui.baySelect.replaceChildren();

  const free = bays.filter((bay) => FREE_STATUSES.has(bay.status || (bay.occupied ? "occupied" : "vacant")));

  if (!free.length) {
    ui.baySelect.append(el("option", { attrs: { value: "" }, textContent: "No vacant bay in this zone" }));
    ui.baySelect.disabled = true;
    ui.submit.disabled = true;
    ui.recommendation.textContent = "Every bay in this zone is taken — release one first.";
    return;
  }

  ui.baySelect.disabled = false;
  ui.submit.disabled = false;

  for (const bay of free) {
    ui.baySelect.append(
      el("option", {
        attrs: { value: String(bay.bay_id ?? bay.id) },
        textContent: `${bay.label} · ${String(bay.tier || "").toUpperCase()}`,
      }),
    );
  }

  const target = preferred ?? (free[0] && (free[0].bay_id ?? free[0].id));
  if (target !== undefined && target !== null) ui.baySelect.value = String(target);

  ui.recommendation.textContent = `Recommended: ${free[0].label} — lowest vacant bay in ${context.zoneName || "this zone"}.`;
}

async function save() {
  if (!ui) return;
  hideError();

  const plate = clean(ui.plateInput.value);
  if (!plate || !PLATE_RE.test(plate)) {
    showError("Enter the plate as it is printed on the car.");
    ui.plateInput.focus();
    return;
  }

  const slot = Number(ui.baySelect.value);
  if (!slot) {
    showError("Pick the bay the car is standing in.");
    return;
  }

  ui.submit.setAttribute("aria-busy", "true");
  ui.submit.disabled = true;

  try {
    const attendant = await ensureAttendant();
    if (!attendant) {
      ui.submit.removeAttribute("aria-busy");
      ui.submit.disabled = false;
      return;
    }

    const result = await api.book({
      vehicle: plate,
      slot,
      vehicle_type: ui.classSelect.value,
      attendant_id: attendant,
    });

    toast(`${plateDisplay(plate)} parked in ${result.label || slot}.`, { hint: "Audited" });
    closeDialog(dialog);
    if (typeof context.onDone === "function") context.onDone();
  } catch (error) {
    showError(error instanceof Error ? error.message : "Could not park that vehicle.");
    ui.submit.removeAttribute("aria-busy");
    ui.submit.disabled = false;
  }
}

/**
 * @param {{bays?: any[], zoneName?: string, slot?: number|null,
 *          onDone?: () => void}} [options]
 */
export function openCheckInDialog(options = {}) {
  if (!dialog) ui = build();
  dialog = ui.node;

  context = {
    bays: options.bays || [],
    zoneName: options.zoneName || "",
    onDone: options.onDone || null,
  };

  ui.plateInput.value = "";
  ui.plateInput.classList.remove("is-invalid");
  ui.classSelect.value = "sedan";
  ui.zoneLine.textContent = context.zoneName
    ? `Zone: ${context.zoneName}. Bay defaults to the lowest vacant one.`
    : "Choose a bay on the floor plan or accept the recommendation.";

  fillBays(options.slot ?? null);
  openDialog(dialog, { focus: ui.plateInput });
}
