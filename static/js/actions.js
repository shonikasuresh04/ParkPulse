/**
 * ParkPulse — use cases
 * Every write path in the console funnels through here: validate, call the
 * API, give feedback, reconcile state. UI code stays declarative.
 */

import { api } from "./api.js";
import { toast } from "./components/toast.js";
import { plateDisplay } from "./format.js";
import { notify, refreshLive, state } from "./store.js";

/** Strip the spaces a human types; the backend compares plates literally. */
export function normaliseVehicle(raw) {
  return String(raw ?? "")
    .toUpperCase()
    .replace(/\s+/g, "");
}

/** @param {string} vehicle */
export function vehicleLooksValid(vehicle) {
  return /^[A-Z0-9][A-Z0-9-]{3,19}$/.test(vehicle);
}

/**
 * Book an immediate bay.
 * @param {string} rawVehicle
 * @returns {Promise<{ok: boolean, message: string, bay?: number}>}
 */
export async function assignBay(rawVehicle) {
  const vehicle = normaliseVehicle(rawVehicle);

  if (!vehicleLooksValid(vehicle)) {
    return {
      ok: false,
      message: "Enter a registration: 4–20 letters or digits, no spaces.",
    };
  }

  try {
    const result = await api.book(vehicle);
    const message = typeof result?.message === "string" ? result.message : "Bay assigned.";

    toast(message, { type: "success", hint: "Live map updated" });
    await refreshLive();

    return { ok: true, message };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Booking failed.";
    toast(message, { type: "error", hint: "Nothing was changed" });
    return { ok: false, message };
  }
}

/**
 * Release (cancel) an immediate booking by plate.
 * @param {string} rawVehicle
 */
export async function releaseBay(rawVehicle) {
  const vehicle = normaliseVehicle(rawVehicle);

  if (!vehicleLooksValid(vehicle)) {
    return { ok: false, message: "Enter the full registration number." };
  }

  try {
    const result = await api.release(vehicle);
    const message =
      typeof result?.message === "string" ? result.message : "Bay released.";

    toast(`${message}`, { type: "success", hint: `${plateDisplay(vehicle)} · logged in history` });
    await refreshLive();

    return { ok: true, message };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Release failed.";
    toast(message, { type: "error", hint: "Check the plate and try again" });
    return { ok: false, message };
  }
}

/**
 * Gate camera scan. The image travels as a data URL; the API decides whether
 * this is an entry (allocate) or an exit (free + history).
 * @param {{image: string, phase: 'entry'|'exit'}} payload
 * @returns {Promise<{ok: boolean, message: string, data?: import('./api.js').ScanResult}>}
 */
export async function scanGate(payload) {
  try {
    const data = await api.scan(payload);
    const message = typeof data?.message === "string" ? data.message : "Scan complete.";

    toast(message, {
      type: "success",
      hint: data?.phase === "exit" ? "Bay freed · record logged" : "Bay allocated",
    });

    await refreshLive();
    return { ok: true, message, data };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Scan failed.";
    toast(message, { type: "error", hint: "Nothing was changed" });
    return { ok: false, message };
  }
}

/**
 * Cancel a confirmed reservation. The affected bay is dimmed while in flight.
 * @param {number} reservationId
 * @param {number|null} bayId
 * @param {string} label Plate for the confirmation copy.
 */
export async function cancelReservationById(reservationId, bayId, label) {
  if (bayId) {
    state.pendingBays.add(bayId);
    notify();
  }

  try {
    const result = await api.cancelReservation(reservationId);
    const message =
      typeof result?.message === "string" ? result.message : "Reservation cancelled.";

    toast(message, { type: "success", hint: `Bay P${String(bayId ?? "—").padStart(2, "0")} freed` });
    await refreshLive();

    return { ok: true, message };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not cancel reservation.";
    toast(`${label}: ${message}`, { type: "error" });
    return { ok: false, message };
  } finally {
    if (bayId) {
      state.pendingBays.delete(bayId);
      notify();
    }
  }
}
