/**
 * ParkPulse — reservation flow
 * Three steps inside one sheet: describe the window → check which bays are
 * actually free for it → confirm one. Availability is always re-checked
 * server-side on confirm, so a stale answer can't double-book a bay.
 */

import { api } from "../api.js";
import { normaliseVehicle, vehicleLooksValid } from "../actions.js";
import { closeDialog, isOpen, openDialog } from "./dialog.js";
import { clear, el } from "../dom.js";
import { plateDisplay, timeLabel } from "../format.js";
import { refreshLive, state, toLocalIsoDate } from "../store.js";
import { toast } from "./toast.js";

/** @type {{
 *   dialog: HTMLDialogElement|null,
 *   form: HTMLFormElement|null,
 *   vehicle: HTMLInputElement|null,
 *   date: HTMLInputElement|null,
 *   entry: HTMLInputElement|null,
 *   exit: HTMLInputElement|null,
 *   check: HTMLButtonElement|null,
 *   status: HTMLElement|null,
 *   slots: HTMLElement|null,
 *   error: HTMLElement|null,
 *   confirm: HTMLButtonElement|null,
 *   footNote: HTMLElement|null
 * }} */
const refs = {
  dialog: null,
  form: null,
  vehicle: null,
  date: null,
  entry: null,
  exit: null,
  check: null,
  status: null,
  slots: null,
  error: null,
  confirm: null,
  footNote: null,
};

/** @type {number[]} */
let availableSlots = [];
/** @type {number|null} */
let selectedSlot = null;
let requestToken = 0;

export function wireReserveDialog() {
  refs.dialog = /** @type {HTMLDialogElement|null} */ (document.getElementById("reserveDialog"));
  refs.form = /** @type {HTMLFormElement|null} */ (document.getElementById("reserveForm"));
  refs.vehicle = /** @type {HTMLInputElement|null} */ (document.getElementById("reserveVehicle"));
  refs.date = /** @type {HTMLInputElement|null} */ (document.getElementById("reserveDate"));
  refs.entry = /** @type {HTMLInputElement|null} */ (document.getElementById("reserveEntry"));
  refs.exit = /** @type {HTMLInputElement|null} */ (document.getElementById("reserveExit"));
  refs.check = /** @type {HTMLButtonElement|null} */ (document.getElementById("checkAvailabilityBtn"));
  refs.status = document.getElementById("reserveStatus");
  refs.slots = document.getElementById("reserveSlots");
  refs.error = document.getElementById("reserveError");
  refs.confirm = /** @type {HTMLButtonElement|null} */ (document.getElementById("confirmReserveBtn"));
  refs.footNote = document.getElementById("reserveFootNote");

  if (!refs.form || !refs.dialog) return;

  refs.form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitReservation();
  });

  refs.check?.addEventListener("click", () => {
    void checkAvailability();
  });

  for (const input of [refs.vehicle, refs.date, refs.entry, refs.exit]) {
    input?.addEventListener("input", () => resetAvailability());
  }

  refs.dialog.addEventListener("close", () => resetForm());
}

export function openReserveDialog() {
  if (!refs.dialog) return;

  hydrateDefaults();
  hideError();
  setStatus("Pick a window to begin.");
  setConfirmEnabled(false);
  openDialog(refs.dialog, { focus: refs.vehicle });
}

/** Sensible defaults: today, next half hour, a three-hour stay. */
function hydrateDefaults() {
  if (refs.date && !refs.date.value) {
    const min = toLocalIsoDate(new Date());
    refs.date.min = min;
    refs.date.value = min;
  }

  if (refs.entry && !refs.entry.value && refs.exit && !refs.exit.value) {
    const now = new Date();
    const start = new Date(now);
    start.setMinutes(now.getMinutes() > 30 ? 60 : 30, 0, 0);
    if (start.getHours() >= 22) {
      start.setDate(start.getDate() + 1);
      start.setHours(9, 0, 0, 0);
      if (refs.date) refs.date.value = toLocalIsoDate(start);
    }

    const end = new Date(start.getTime() + 3 * 60 * 60 * 1000);

    refs.entry.value = toTimeInput(start);
    refs.exit.value = toTimeInput(end);
  }
}

/** @param {Date} date */
function toTimeInput(date) {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

async function checkAvailability() {
  const vehicle = normaliseVehicle(refs.vehicle?.value ?? "");
  const date = refs.date?.value ?? "";
  const entry = refs.entry?.value ?? "";
  const exit = refs.exit?.value ?? "";

  if (!vehicleLooksValid(vehicle)) {
    showError("Enter the registration that will use the bay.");
    refs.vehicle?.focus();
    return;
  }

  if (!date || !entry || !exit) {
    showError("Fill in the date, entry and exit times.");
    return;
  }

  if (entry >= exit) {
    showError("Exit must be later than entry.");
    return;
  }

  if (date === toLocalIsoDate(new Date())) {
    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const [h, m] = entry.split(":").map(Number);
    if (h * 60 + m < nowMinutes) {
      showError("Entry can't be in the past. Pick a later slot.");
      return;
    }
  }

  hideError();
  resetAvailability();
  const token = ++requestToken;

  if (refs.check) {
    refs.check.disabled = true;
    refs.check.setAttribute("aria-busy", "true");
  }
  setStatus("Checking availability…");
  renderSkeletonSlots();

  try {
    const result = await api.checkAvailability({ date, entry_time: entry, exit_time: exit });
    if (token !== requestToken) return;

    availableSlots = (result.available_slots ?? []).map(Number);

    if (availableSlots.length === 0) {
      setStatus(result.message ?? "No bays are free for that window.");
      renderNoSlots("No bays free", "Narrow the window or try another day.");
      setConfirmEnabled(false);
      return;
    }

    setStatus(
      `${availableSlots.length} of ${state.totalBays} bays are free · ${timeLabel(entry)}–${timeLabel(exit)}`,
    );
    renderSlots();
  } catch (error) {
    if (token !== requestToken) return;
    const message = error instanceof Error ? error.message : "Could not check availability.";
    setStatus("Availability check failed.");
    renderNoSlots("Couldn't check availability", message);
    showError(message);
  } finally {
    if (token === requestToken && refs.check) {
      refs.check.disabled = false;
      refs.check.removeAttribute("aria-busy");
    }
  }
}

function renderSlots() {
  if (!refs.slots) return;
  clear(refs.slots);

  for (const bay of availableSlots) {
    const button = el("button", {
      className: "chip chip--bay",
      textContent: `P${String(bay).padStart(2, "0")}`,
      attrs: { type: "button", "aria-pressed": selectedSlot === bay ? "true" : "false" },
      on: {
        click: () => {
          selectedSlot = bay;
          for (const chip of refs.slots?.children ?? []) {
            const isSelected = chip.textContent === `P${String(bay).padStart(2, "0")}`;
            chip.setAttribute("aria-pressed", isSelected ? "true" : "false");
          }
          setConfirmEnabled(true);
          setStatus(`Bay P${String(bay).padStart(2, "0")} selected. Confirm to hold it.`);
        },
      },
    });

    refs.slots.append(button);
  }
}

function renderSkeletonSlots() {
  if (!refs.slots) return;
  clear(refs.slots);

  for (let i = 0; i < 4; i += 1) {
    refs.slots.append(
      el("span", { className: "skeleton skeleton--line", style: { width: "3.2rem" } }),
    );
  }
}

/** @param {string} title @param {string} body */
function renderNoSlots(title, body) {
  if (!refs.slots) return;
  clear(refs.slots);
  refs.slots.append(
    el("div", { className: "state", style: { padding: "0" } }, [
      el("p", { className: "state__title", textContent: title }),
      el("p", { className: "state__body", textContent: body }),
    ]),
  );
}

async function submitReservation() {
  const vehicle = normaliseVehicle(refs.vehicle?.value ?? "");
  const date = refs.date?.value ?? "";
  const entry = refs.entry?.value ?? "";
  const exit = refs.exit?.value ?? "";

  if (selectedSlot === null) {
    showError("Select one of the free bays first.");
    return;
  }

  if (refs.confirm) {
    refs.confirm.disabled = true;
    refs.confirm.setAttribute("aria-busy", "true");
    refs.confirm.textContent = "Holding…";
  }

  try {
    const result = await api.createReservation({
      vehicle,
      date,
      entry_time: entry,
      exit_time: exit,
      slot_number: selectedSlot,
    });

    toast(typeof result?.message === "string" ? result.message : "Reservation confirmed.", {
      type: "success",
      hint: `${plateDisplay(vehicle)} · ${timeLabel(entry)}–${timeLabel(exit)}`,
    });

    closeDialog(refs.dialog);
    await refreshLive();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not create the reservation.";
    showError(message);
    toast(message, { type: "error", hint: "Bay not held" });
  } finally {
    if (refs.confirm) {
      refs.confirm.removeAttribute("aria-busy");
      refs.confirm.textContent = "Confirm reservation";
      setConfirmEnabled(selectedSlot !== null);
    }
  }
}

function resetAvailability() {
  requestToken += 1;
  availableSlots = [];
  selectedSlot = null;
  if (refs.slots) clear(refs.slots);
  setConfirmEnabled(false);
}

function resetForm() {
  resetAvailability();
  hideError();
  setStatus("Pick a window to begin.");
  if (refs.vehicle) refs.vehicle.value = "";
  if (refs.date) refs.date.value = "";
  if (refs.entry) refs.entry.value = "";
  if (refs.exit) refs.exit.value = "";
  if (refs.footNote) refs.footNote.textContent = "Nothing is held until you confirm.";
}

/** @param {boolean} enabled */
function setConfirmEnabled(enabled) {
  if (refs.confirm) refs.confirm.disabled = !enabled;
}

/** @param {string} text */
function setStatus(text) {
  if (refs.status) refs.status.textContent = text;
}

/** @param {string} message */
function showError(message) {
  if (!refs.error) return;
  refs.error.textContent = message;
  refs.error.hidden = false;
}

function hideError() {
  if (!refs.error) return;
  refs.error.textContent = "";
  refs.error.hidden = true;
}

/** Called by the router so an open sheet reflects the latest bay count. */
export function refreshReserveDialog() {
  if (refs.dialog && isOpen(refs.dialog) && selectedSlot !== null && !availableSlots.includes(selectedSlot)) {
    resetAvailability();
    setStatus("The floor changed — check availability again.");
  }
}
