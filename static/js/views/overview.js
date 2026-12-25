/**
 * ParkPulse — view 01: overview
 * Presentational only: every value here comes from the store snapshot handed
 * to render(). The only local state is a render signature, so polling never
 * rebuilds a list whose content did not change.
 */

import { assignBay, cancelReservationById } from "../actions.js";
import { openBayDetail } from "../components/bay-dialog.js";
import { confirmAction } from "../components/dialog.js";
import { createLotMap } from "../components/lot-map.js";
import { openReserveDialog } from "../components/reserve-dialog.js";
import {
  clear,
  el,
  emptyState,
  errorState,
  skeletonRows,
  setText,
} from "../dom.js";
import {
  bayCounts,
  forecastSeries,
  loadHistory,
  loadReservations,
  loadSlots,
  state,
  upcomingReservations,
} from "../store.js";
import {
  clockOf,
  demandValue,
  durationBetween,
  plateDisplay,
  percent,
  relativeDateLabel,
  sinceLabel,
  timeLabel,
  windowLabel,
} from "../format.js";

/** @type {ReturnType<typeof createLotMap>|null} */
let lotMap = null;
/** @type {HTMLElement|null} */
let lotRoot = null;
/** @type {HTMLElement|null} */
let tickMeter = null;
/** @type {HTMLElement|null} */
let sparkRoot = null;
/** @type {HTMLInputElement|null} */
let quickInput = null;
/** @type {HTMLElement|null} */
let quickError = null;
/** @type {HTMLButtonElement|null} */
let quickSubmit = null;

let placeholderSignature = "";
let sparkSignature = "";
let activitySignature = "";
let arrivalsSignature = "";

export function mount() {
  lotRoot = document.getElementById("lotMap");
  tickMeter = document.getElementById("tickMeter");
  sparkRoot = document.getElementById("forecastSpark");
  quickInput = /** @type {HTMLInputElement|null} */ (document.getElementById("quickVehicle"));
  quickError = document.getElementById("quickError");
  quickSubmit = /** @type {HTMLButtonElement|null} */ (document.getElementById("quickSubmit"));

  if (lotRoot) {
    lotMap = createLotMap(lotRoot, {
      selectionMode: "none",
      onActivate: (bayId) => openBayDetail(bayId),
    });
  }

  document.getElementById("quickForm")?.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitQuickForm();
  });

  document.getElementById("arrivalsReserve")?.addEventListener("click", () => {
    openReserveDialog();
  });
}

export function focusQuickForm() {
  quickInput?.scrollIntoView({ block: "center", behavior: "smooth" });
  quickInput?.focus({ preventScroll: true });
}

async function submitQuickForm() {
  if (!quickInput || !quickSubmit) return;

  hideQuickError();
  const raw = quickInput.value;

  if (!raw.trim()) {
    showQuickError("Enter a registration number first.");
    quickInput.focus();
    return;
  }

  quickSubmit.disabled = true;
  quickSubmit.setAttribute("aria-busy", "true");
  quickSubmit.textContent = "Assigning…";

  const result = await assignBay(raw);

  quickSubmit.disabled = false;
  quickSubmit.removeAttribute("aria-busy");
  quickSubmit.textContent = "Assign bay";

  if (result.ok) {
    quickInput.value = "";
    quickInput.focus();
  } else {
    showQuickError(result.message);
    quickInput.focus();
  }
}

/** @param {string} message */
function showQuickError(message) {
  if (!quickError || !quickInput) return;
  quickError.textContent = message;
  quickError.hidden = false;
  quickInput.setAttribute("aria-invalid", "true");
}

function hideQuickError() {
  if (!quickError || !quickInput) return;
  quickError.textContent = "";
  quickError.hidden = true;
  quickInput.removeAttribute("aria-invalid");
}

/** @param {typeof state} s */
export function render(s) {
  const counts = bayCounts(s);
  renderBand(s, counts);
  renderTickMeter(s, counts);
  renderLot(s, counts);
  renderForecast(s);
  renderActivity(s);
  renderArrivals(s);
}

/** @param {typeof state} s @param {ReturnType<typeof bayCounts>} counts */
function renderBand(s, counts) {
  const ready = s.baysStatus === "ready";

  setText("kpiOccupied", ready ? pad(counts.occupied) : "–");
  setText("kpiTotal", `/${s.totalBays}`);
  setText(
    "kpiOccupiedNote",
    ready ? `${percent(counts.occupied, counts.total)}% of capacity` : syncNote(s),
  );

  setText("kpiAvailable", ready ? pad(counts.available) : "–");
  setText(
    "kpiAvailableNote",
    ready
      ? counts.available === 0
        ? "Lot is full"
        : `${percent(counts.available, counts.total)}% free right now`
      : "—",
  );

  const upcoming = upcomingReservations(s).length;
  setText("kpiReserved", s.reservationsStatus === "ready" ? pad(upcoming) : "–");
  setText(
    "kpiReservedNote",
    s.reservationsStatus === "ready"
      ? upcoming === 1
        ? "1 window scheduled ahead"
        : `${upcoming} windows scheduled ahead`
      : "—",
  );

  const prediction = s.prediction;
  const hasModel = Boolean(prediction?.success);
  setText("kpiPeak", hasModel ? prediction?.peak_hour_formatted ?? "—" : "—");
  setText(
    "kpiPeakNote",
    hasModel
      ? `${demandValue(prediction?.peak_demand ?? 0)} bookings · ${String(
          prediction?.demand_level ?? "",
        ).toLowerCase()} demand`
      : s.predictionStatus === "loading"
        ? "Reading history…"
        : "Not enough records yet",
  );
}

/** @param {typeof state} s @param {ReturnType<typeof bayCounts>} counts */
function renderTickMeter(s, counts) {
  if (!tickMeter) return;

  if (tickMeter.children.length !== counts.total) {
    clear(tickMeter);
    tickMeter.style.setProperty("--bays", String(counts.total));
    for (let i = 0; i < counts.total; i += 1) {
      tickMeter.append(el("span", { className: "tick" }));
    }
  }

  s.bays.forEach((bay, index) => {
    const tick = tickMeter?.children[index];
    if (!(tick instanceof HTMLElement)) return;
    const next = s.pendingBays.has(bay.id)
      ? "pending"
      : bay.occupied
        ? "occupied"
        : bay.reservation
          ? "reserved"
          : "available";
    if (tick.dataset.state !== next) tick.dataset.state = next;
  });
}

/** @param {typeof state} s @param {ReturnType<typeof bayCounts>} counts */
function renderLot(s, counts) {
  if (!lotRoot) return;

  setText("lotCount", `${counts.total} bays`);
  setText("lotOccupancyBadge", `${pad(counts.occupied)} / ${s.totalBays} occupied`);

  const pulse = document.getElementById("lotPulse");
  if (pulse) {
    pulse.dataset.state = s.syncStatus === "error" ? "error" : s.baysStatus === "ready" ? "live" : "idle";
    setText("lotPulseText", s.syncStatus === "error" ? "Sync failed" : `Synced ${sinceLabel(s.lastSync)}`);
  }

  if (s.baysStatus === "error" && !s.bays.length) {
    const signature = `error:${s.baysError}`;
    if (placeholderSignature === signature) return;
    placeholderSignature = signature;
    clear(lotRoot);
    lotRoot.append(
      errorState({
        title: "The floor plan didn't load",
        body: s.baysError || "The lot service did not answer.",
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
    const row = el("div", { className: "lot__row" });
    for (let i = 0; i < 6; i += 1) {
      row.append(el("div", { className: "skeleton skeleton--bay" }));
    }
    lotRoot.append(row);
    return;
  }

  placeholderSignature = "";
  lotMap?.update(s.bays, {
    selectedBay: s.selectedBay,
    pendingBays: s.pendingBays,
    filter: "all",
  });
}

/** @param {typeof state} s */
function renderForecast(s) {
  const prediction = s.prediction;
  const hasModel = Boolean(prediction?.success);
  const series = forecastSeries(s);

  setText("modelDemandBadge", hasModel ? String(prediction?.demand_level ?? "—") : "No model");
  setText("factPeak", hasModel ? prediction?.peak_hour_formatted ?? "—" : "—");
  setText(
    "factPeakValue",
    hasModel ? `${demandValue(prediction?.peak_demand ?? 0)} bookings` : "—",
  );
  setText("factQuiet", hasModel ? prediction?.quietest_hour_formatted ?? "—" : "—");
  setText("factLevel", hasModel ? String(prediction?.demand_level ?? "—") : "—");

  if (sparkRoot) {
    const max = Math.max(...series.map((point) => point.value), 1);
    const peakHour = hasModel ? Number(prediction?.peak_hour) : -1;
    const nowHour = new Date().getHours();
    const signature = `${series.map((point) => point.value).join(",")}|${peakHour}|${nowHour}`;

    if (signature !== sparkSignature) {
      sparkSignature = signature;
      clear(sparkRoot);

      for (const point of series) {
        const height = Math.max((point.value / max) * 100, 2);
        const className =
          point.hour === peakHour
            ? "spark__bar spark__bar--peak"
            : point.hour === nowHour && hasModel
              ? "spark__bar spark__bar--now"
              : "spark__bar";
        sparkRoot.append(
          el("span", {
            className,
            style: { height: `${height}%` },
            attrs: {
              title: `${timeLabel(`${String(point.hour).padStart(2, "0")}:00`)} — ${demandValue(
                point.value,
              )} predicted`,
            },
          }),
        );
      }
    }
  }

  const note = document.getElementById("factRecommendation");
  if (!note) return;

  if (s.predictionStatus === "error") {
    note.textContent = s.predictionError || "The demand model is unavailable right now.";
    note.className = "note state--error";
    return;
  }

  note.className = "note note--quiet";

  if (s.predictionStatus === "loading" && !hasModel) {
    note.textContent = "Reading booking history…";
    return;
  }

  note.textContent = hasModel
    ? prediction?.recommendation ?? "Forecast ready."
    : prediction?.message || "Not enough booking records to model the day yet.";
}

/** @param {typeof state} s */
function renderActivity(s) {
  const container = document.getElementById("activityRows");
  if (!container) return;

  const rows = s.history.slice(0, 6);
  const signature = `${s.historyStatus}|${rows.map((row) => `${row.id}:${row.status}`).join(",")}`;
  if (signature === activitySignature) return;
  activitySignature = signature;

  clear(container);

  if (s.historyStatus === "error") {
    container.append(
      errorState({
        title: "History didn't load",
        body: s.historyError,
        onRetry: () => {
          activitySignature = "";
          void loadHistory();
        },
      }),
    );
    return;
  }

  if (s.historyStatus !== "ready" && rows.length === 0) {
    container.append(skeletonRows(3));
    return;
  }

  if (rows.length === 0) {
    container.append(
      emptyState({
        title: "No records on the ledger",
        body: "Releasing a bay writes the first entry — it also feeds the demand model.",
        action: { label: "Assign a bay", onClick: focusQuickForm },
      }),
    );
    return;
  }

  setText("activityCount", `${s.history.length} total`);

  for (const record of rows) {
    const isCancelled = String(record.status).toLowerCase() === "cancelled";

    container.append(
      el("div", { className: "row" }, [
        el("span", { className: "row__lead", textContent: clockOf(record.exit_time) }),
        el("div", { className: "row__main" }, [
          el("span", { className: "row__title", textContent: plateDisplay(record.vehicle_number) }),
          el("span", {
            className: "row__meta",
            textContent: `P${String(record.slot_number).padStart(2, "0")} · ${durationBetween(
              record.booking_time,
              record.exit_time,
            )} parked`,
          }),
        ]),
        el("div", { className: "row__action" }, [
          el("span", {
            className: isCancelled ? "badge badge--accent" : "badge badge--outline",
            textContent: record.status,
          }),
        ]),
      ]),
    );
  }
}

/** @param {typeof state} s */
function renderArrivals(s) {
  const container = document.getElementById("arrivalRows");
  if (!container) return;

  const upcoming = upcomingReservations(s);
  const rows = upcoming.slice(0, 4);
  const signature = `${s.reservationsStatus}|${rows
    .map((row) => `${row.id}:${row.reservation_date}:${row.entry_time}`)
    .join(",")}`;

  if (signature !== arrivalsSignature) {
    arrivalsSignature = signature;
    clear(container);

    if (s.reservationsStatus === "error") {
      container.append(
        errorState({
          title: "Reservations didn't load",
          body: s.reservationsError,
          onRetry: () => {
            arrivalsSignature = "";
            void loadReservations();
          },
        }),
      );
    } else if (s.reservationsStatus !== "ready" && rows.length === 0) {
      container.append(skeletonRows(2));
    } else if (rows.length === 0) {
      container.append(
        emptyState({
          title: "No windows reserved",
          body: "A reservation holds one bay for a fixed window without blocking immediate bookings.",
          action: { label: "Reserve a window", onClick: openReserveDialog },
        }),
      );
    } else {
      for (const reservation of rows) {
        container.append(
          el("div", { className: "row" }, [
            el("span", { className: "row__lead", textContent: timeLabel(reservation.entry_time) }),
            el("div", { className: "row__main" }, [
              el("span", {
                className: "row__title",
                textContent: plateDisplay(reservation.vehicle_number),
              }),
              el("span", {
                className: "row__meta",
                textContent: `${relativeDateLabel(reservation.reservation_date)} · P${String(
                  reservation.slot_number,
                ).padStart(2, "0")} · ${windowLabel(reservation.entry_time, reservation.exit_time)}`,
              }),
            ]),
            el("div", { className: "row__action" }, [
              el("button", {
                className: "btn btn--quiet-danger btn--sm",
                textContent: "Cancel",
                attrs: {
                  type: "button",
                  "aria-label": `Cancel reservation for ${plateDisplay(
                    reservation.vehicle_number,
                  )} on ${relativeDateLabel(reservation.reservation_date)}`,
                },
                on: {
                  click: () => {
                    void cancelFromRow(reservation);
                  },
                },
              }),
            ]),
          ]),
        );
      }
    }
  }

  setText(
    "arrivalsHint",
    s.reservationsStatus === "ready"
      ? upcoming.length === 0
        ? "No confirmed windows"
        : `${upcoming.length} confirmed window${upcoming.length === 1 ? "" : "s"}`
      : "Local time, 24-hour clock",
  );
}

/** @param {import('../api.js').Reservation} reservation */
async function cancelFromRow(reservation) {
  const confirmed = await confirmAction({
    kicker: "Reservation",
    title: `Cancel the hold on P${String(reservation.slot_number).padStart(2, "0")}?`,
    body: `${plateDisplay(reservation.vehicle_number)} holds this bay on ${relativeDateLabel(
      reservation.reservation_date,
    )} from ${timeLabel(reservation.entry_time)} to ${timeLabel(reservation.exit_time)}. The window reopens immediately.`,
    confirmLabel: "Cancel reservation",
    cancelLabel: "Keep the hold",
  });

  if (!confirmed) return;

  arrivalsSignature = "";
  await cancelReservationById(
    reservation.id,
    reservation.slot_number,
    plateDisplay(reservation.vehicle_number),
  );
}

/** @param {number} value */
function pad(value) {
  return String(value).padStart(2, "0");
}

/** @param {typeof state} s */
function syncNote(s) {
  if (s.baysStatus === "error") return "Sync failed · retry";
  return "Awaiting first sync";
}
