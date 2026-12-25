/**
 * ParkPulse — view 02: lot monitor
 * A bigger floor plan plus an inspector for the selected bay. Filtering dims
 * rather than hides, so the geometry of the lot stays readable at all times.
 */

import { cancelReservationById } from "../actions.js";
import { confirmAction } from "../components/dialog.js";
import { createLotMap } from "../components/lot-map.js";
import { openReleaseDialog } from "../components/release-dialog.js";
import { clear, el, errorState, setText } from "../dom.js";
import {
  bayById,
  bayCounts,
  loadSlots,
  refreshLive,
  selectBay,
  setFilter,
  state,
} from "../store.js";
import {
  EM_DASH,
  plateDisplay,
  relativeDateLabel,
  sinceLabel,
  timeLabel,
  windowLabel,
} from "../format.js";

/** @type {ReturnType<typeof createLotMap>|null} */
let lotMap = null;
/** @type {HTMLElement|null} */
let pickerRoot = null;
let pickerSignature = "";
let placeholderSignature = "";

export function mount() {
  const lotRoot = document.getElementById("lotMapFull");
  pickerRoot = document.getElementById("bayPicker");

  if (lotRoot) {
    lotMap = createLotMap(lotRoot, {
      selectionMode: "radio",
      onActivate: (bayId) => selectBay(bayId),
    });
  }

  document.querySelectorAll("[data-filter]").forEach((chip) => {
    chip.addEventListener("click", () => {
      const filter = chip.getAttribute("data-filter");
      if (filter) setFilter(/** @type {any} */ (filter));
    });
  });

  document.getElementById("monitorRefresh")?.addEventListener("click", () => {
    void refreshLive();
  });

  document.getElementById("detailRelease")?.addEventListener("click", () => {
    const bay = bayById(state.selectedBay);
    if (bay) openReleaseDialog({ vehicle: bay.vehicle });
  });

  document.getElementById("detailCancelRes")?.addEventListener("click", () => {
    void cancelSelectedReservation();
  });
}

/** @param {typeof state} s */
export function render(s) {
  const counts = bayCounts(s);
  const bay = bayById(s.selectedBay) ?? s.bays[0] ?? null;

  renderMap(s, counts);
  renderFilters(s, counts);
  renderInspector(s, bay);
  renderPicker(s);
}

/** @param {typeof state} s @param {ReturnType<typeof bayCounts>} counts */
function renderMap(s, counts) {
  const lotRoot = document.getElementById("lotMapFull");
  if (!lotRoot) return;

  setText(
    "monitorCount",
    s.bays.length ? `${pad(counts.occupied)} of ${counts.total} occupied` : "—",
  );

  const pulse = document.getElementById("monitorPulse");
  if (pulse) {
    pulse.dataset.state = s.syncStatus === "error" ? "error" : s.baysStatus === "ready" ? "live" : "idle";
    setText(
      "monitorPulseText",
      s.syncStatus === "error" ? "Sync failed" : `Synced ${sinceLabel(s.lastSync)}`,
    );
  }

  setText(
    "monitorHint",
    s.filter === "all" ? "Select a bay to inspect it" : `Filtered: ${s.filter} · select a bay`,
  );

  if (s.baysStatus === "error" && !s.bays.length) {
    const signature = `error:${s.baysError}`;
    if (placeholderSignature === signature) return;
    placeholderSignature = signature;
    clear(lotRoot);
    lotRoot.append(
      errorState({
        title: "The floor plan didn't load",
        body: s.baysError,
        onRetry: () => {
          placeholderSignature = "";
          void loadSlots();
        },
      }),
    );
    return;
  }

  if (!s.bays.length) {
    if (placeholderSignature === "skeleton") return;
    placeholderSignature = "skeleton";
    clear(lotRoot);
    for (let i = 0; i < 2; i += 1) {
      const row = el("div", { className: "lot__row" });
      for (let j = 0; j < 6; j += 1) {
        row.append(el("div", { className: "skeleton skeleton--bay" }));
      }
      lotRoot.append(row);
    }
    return;
  }

  placeholderSignature = "";
  lotMap?.update(s.bays, {
    selectedBay: s.selectedBay,
    pendingBays: s.pendingBays,
    filter: s.filter,
  });
}

/** @param {typeof state} s @param {ReturnType<typeof bayCounts>} counts */
function renderFilters(s, counts) {
  setText("filterAllCount", pad(counts.total));
  setText("filterAvailableCount", pad(counts.available));
  setText("filterOccupiedCount", pad(counts.occupied));
  setText("filterReservedCount", pad(counts.reserved));

  document.querySelectorAll("[data-filter]").forEach((chip) => {
    chip.setAttribute(
      "aria-pressed",
      chip.getAttribute("data-filter") === s.filter ? "true" : "false",
    );
  });
}

/**
 * @param {typeof state} s
 * @param {import('../api.js').Slot|null} bay
 */
function renderInspector(s, bay) {
  const status = bay ? stateLabel(s, bay) : "—";

  setText("detailTitle", bay ? `Bay P${pad(bay.id)}` : "No bay selected");
  setText("detailId", bay ? `P${pad(bay.id)}` : EM_DASH);
  setText("detailState", status);
  setText("detailBadge", bay ? (bay.occupied ? "In use" : bay.reservation ? "Held ahead" : "Free") : "—");
  setText("detailVehicle", bay?.occupied ? plateDisplay(bay.vehicle) : EM_DASH);
  setText("detailSource", bay?.occupied ? bay.source : EM_DASH);
  setText(
    "detailHold",
    bay?.reservation
      ? `${relativeDateLabel(bay.reservation.reservation_date)} · ${windowLabel(
          bay.reservation.entry_time,
          bay.reservation.exit_time,
        )}`
      : EM_DASH,
  );

  const releaseBtn = document.getElementById("detailRelease");
  const cancelBtn = document.getElementById("detailCancelRes");
  if (releaseBtn) releaseBtn.hidden = !bay?.occupied;
  if (cancelBtn) cancelBtn.hidden = !bay?.reservation;

  const badge = document.getElementById("detailState");
  if (badge) {
    badge.className =
      status === "Occupied" ? "badge badge--ink" : status === "Reserved" ? "badge badge--accent" : "badge badge--outline";
  }
}

/** @param {typeof state} s */
function renderPicker(s) {
  if (!pickerRoot) return;

  const signature = s.bays.map((bay) => `${bay.id}:${bay.occupied}:${bay.reservation ? 1 : 0}`).join("|");
  const selected = s.selectedBay;

  if (pickerSignature === signature) {
    // Only the pressed state can change without the data changing.
    Array.from(pickerRoot.children).forEach((cell, index) => {
      const id = index + 1;
      cell.setAttribute("aria-pressed", id === selected ? "true" : "false");
    });
    return;
  }

  pickerSignature = signature;
  clear(pickerRoot);

  for (const bay of s.bays) {
    const cellState = s.pendingBays.has(bay.id)
      ? "pending"
      : bay.occupied
        ? "occupied"
        : bay.reservation
          ? "reserved"
          : "available";

    pickerRoot.append(
      el("button", {
        className: "bay-picker__cell",
        textContent: `P${pad(bay.id)}`,
        dataset: { state: cellState },
        attrs: {
          type: "button",
          "aria-pressed": bay.id === selected ? "true" : "false",
          "aria-label": `Select bay P${pad(bay.id)}`,
        },
        on: { click: () => selectBay(bay.id) },
      }),
    );
  }
}

async function cancelSelectedReservation() {
  const bay = bayById(state.selectedBay);
  const reservation = bay?.reservation;
  if (!bay || !reservation) return;

  const confirmed = await confirmAction({
    kicker: "Reservation",
    title: `Cancel the hold on P${pad(bay.id)}?`,
    body: `${plateDisplay(reservation.vehicle_number)} holds this bay on ${relativeDateLabel(
      reservation.reservation_date,
    )} from ${timeLabel(reservation.entry_time)} to ${timeLabel(reservation.exit_time)}.`,
    confirmLabel: "Cancel reservation",
    cancelLabel: "Keep the hold",
  });

  if (!confirmed) return;

  await cancelReservationById(
    reservation.id,
    bay.id,
    plateDisplay(reservation.vehicle_number),
  );
}

/**
 * @param {typeof state} s
 * @param {import('../api.js').Slot} bay
 */
function stateLabel(s, bay) {
  if (s.pendingBays.has(bay.id)) return "Working…";
  if (bay.occupied) return "Occupied";
  if (bay.reservation) return "Reserved";
  return "Open";
}

/** @param {number} value */
function pad(value) {
  return String(value).padStart(2, "0");
}
