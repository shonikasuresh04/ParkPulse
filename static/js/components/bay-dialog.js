/**
 * ParkPulse — bay inspector dialog
 * Opened from the overview floor plan. Reads the bay straight out of the store
 * so a background refresh updates the open sheet instead of closing it.
 */

import { cancelReservationById } from "../actions.js";
import {
  closeDialog,
  confirmAction,
  isOpen,
  openDialog,
} from "./dialog.js";
import { openReleaseDialog } from "./release-dialog.js";
import {
  EM_DASH,
  plateDisplay,
  relativeDateLabel,
  timeLabel,
  windowLabel,
} from "../format.js";
import { bayById, selectBay, state } from "../store.js";

/** @type {number|null} */
let currentBayId = null;

const node = (id) => document.getElementById(id);

export function wireBayDialog() {
  const dialog = /** @type {HTMLDialogElement|null} */ (node("bayDialog"));
  if (!dialog) return;

  node("bayDialogRelease")?.addEventListener("click", () => {
    const bay = currentBayId ? bayById(currentBayId) : null;
    closeDialog(dialog);
    openReleaseDialog({ vehicle: bay?.vehicle ?? "" });
  });

  node("bayDialogCancel")?.addEventListener("click", () => {
    void cancelCurrentReservation();
  });
}

/** @param {number} bayId */
export function openBayDetail(bayId) {
  const dialog = /** @type {HTMLDialogElement|null} */ (node("bayDialog"));
  if (!dialog) return;

  currentBayId = bayId;
  selectBay(bayId);
  paint();
  openDialog(dialog);
}

/** Keep the sheet in sync when the store changes underneath it. */
export function refreshBayDialog() {
  const dialog = /** @type {HTMLDialogElement|null} */ (node("bayDialog"));
  if (dialog && isOpen(dialog)) paint();
}

function paint() {
  const bay = currentBayId ? bayById(currentBayId) : null;
  if (!bay) return;

  const id = `P${String(bay.id).padStart(2, "0")}`;
  const reservation = bay.reservation;

  set("bayDialogTitle", `Bay ${id}`);
  set("bayDialogState", stateText(bay));
  set("bayDialogVehicle", bay.occupied ? plateDisplay(bay.vehicle) : EM_DASH);
  set("bayDialogSource", bay.occupied ? bay.source : EM_DASH);
  set(
    "bayDialogHold",
    reservation
      ? `${relativeDateLabel(reservation.reservation_date)} · ${windowLabel(
          reservation.entry_time,
          reservation.exit_time,
        )}`
      : EM_DASH,
  );

  set("bayDialogNote", noteText(bay));

  toggle("bayDialogRelease", bay.occupied);
  toggle("bayDialogCancel", Boolean(reservation));
}

async function cancelCurrentReservation() {
  const bay = currentBayId ? bayById(currentBayId) : null;
  const reservation = bay?.reservation;
  if (!bay || !reservation) return;

  const confirmed = await confirmAction({
    kicker: "Reservation",
    title: `Cancel the hold on P${String(bay.id).padStart(2, "0")}?`,
    body: `${plateDisplay(reservation.vehicle_number)} is holding this bay on ${relativeDateLabel(
      reservation.reservation_date,
    )} from ${timeLabel(reservation.entry_time)} to ${timeLabel(reservation.exit_time)}. Cancelling frees the window for someone else.`,
    confirmLabel: "Cancel reservation",
    cancelLabel: "Keep the hold",
  });

  if (!confirmed) return;

  closeDialog(/** @type {HTMLDialogElement|null} */ (node("bayDialog")));
  await cancelReservationById(reservation.id, bay.id, plateDisplay(reservation.vehicle_number));
}

/** @param {import('../api.js').Slot} bay */
function stateText(bay) {
  if (state.pendingBays.has(bay.id)) return "Working…";
  if (bay.occupied) return `Occupied · ${bay.source}`;
  if (bay.reservation) return "Open · reserved ahead";
  return "Open · no holds";
}

/** @param {import('../api.js').Slot} bay */
function noteText(bay) {
  if (bay.occupied) {
    return "Release this bay when the vehicle leaves. The booking is written to history as cancelled, which feeds the demand model.";
  }
  if (bay.reservation) {
    return "This bay is free right now but held for a later window. An immediate booking can still take it today — the API checks that conflict before confirming.";
  }
  return "Nothing is holding this bay. It is the first one an immediate booking will take.";
}

/** @param {string} id @param {string} text */
function set(id, text) {
  const element = node(id);
  if (element) element.textContent = text;
}

/** @param {string} id @param {boolean} visible */
function toggle(id, visible) {
  const element = node(id);
  if (element) element.hidden = !visible;
}
