/**
 * ParkPulse — store
 * A single mutable snapshot plus a subscribe/notify loop. Views are pure
 * functions of this state: they never fetch, they just render what is here.
 *
 * Loading is tracked per slice so one failing panel can degrade on its own
 * instead of blanking the console.
 */

import { api } from "./api.js";

/**
 * @typedef {'idle'|'loading'|'ready'|'error'} LoadStatus
 * @typedef {'all'|'available'|'occupied'|'reserved'} BayFilter
 * @typedef {'actual'|'forecast'} ChartSeries
 */

export const state = {
  /** @type {import('./api.js').Slot[]} */
  bays: [],
  totalBays: 12,
  /** @type {LoadStatus} */
  baysStatus: "idle",
  baysError: "",

  /** @type {import('./api.js').Analytics|null} */
  analytics: null,
  /** @type {LoadStatus} */
  analyticsStatus: "idle",
  analyticsError: "",

  /** @type {import('./api.js').Prediction|null} */
  prediction: null,
  /** @type {LoadStatus} */
  predictionStatus: "idle",
  predictionError: "",

  /** @type {import('./api.js').Reservation[]} */
  reservations: [],
  /** @type {LoadStatus} */
  reservationsStatus: "idle",
  reservationsError: "",

  /** @type {import('./api.js').HistoryRecord[]} */
  history: [],
  /** @type {LoadStatus} */
  historyStatus: "idle",
  historyError: "",

  /** Bays currently mid-mutation; rendered dimmed and non-interactive. */
  /** @type {Set<number>} */
  pendingBays: new Set(),

  selectedBay: 1,
  /** @type {BayFilter} */
  filter: "all",
  /** @type {ChartSeries} */
  series: "actual",

  /** @type {number|null} */
  lastSync: null,
  /** @type {'idle'|'live'|'stale'|'error'} */
  syncStatus: "idle",
};

/** @type {Set<(s: typeof state) => void>} */
const listeners = new Set();

/** @param {(s: typeof state) => void} listener */
export function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notify() {
  for (const listener of listeners) listener(state);
}

/* --- Selectors -------------------------------------------------------- */

/** @param {typeof state} [s] */
export function bayCounts(s = state) {
  const total = s.bays.length || s.totalBays;
  const occupied = s.bays.filter((bay) => bay.occupied).length;
  const reserved = s.bays.filter((bay) => bay.reservation && !bay.occupied).length;
  return { total, occupied, available: total - occupied, reserved };
}

/** Upcoming confirmed reservations, soonest first. */
export function upcomingReservations(s = state) {
  const now = new Date();
  const today = toLocalIsoDate(now);
  const minutes = now.getHours() * 60 + now.getMinutes();

  return s.reservations
    .filter((r) => String(r.status).toLowerCase() === "confirmed")
    .filter((r) => {
      if (r.reservation_date > today) return true;
      if (r.reservation_date < today) return false;
      return timeToMinutes(r.exit_time) > minutes;
    })
    .sort((a, b) => {
      const byDate = a.reservation_date.localeCompare(b.reservation_date);
      if (byDate !== 0) return byDate;
      return timeToMinutes(a.entry_time) - timeToMinutes(b.entry_time);
    });
}

/** @param {Date} date */
export function toLocalIsoDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** @param {string} hhmm */
function timeToMinutes(hhmm) {
  const [hours, minutes] = String(hhmm).split(":").map(Number);
  return (hours || 0) * 60 + (minutes || 0);
}

/** @param {number} id */
export function bayById(id) {
  return state.bays.find((bay) => bay.id === id) ?? null;
}

/**
 * Normalised per-hour series for the forecast (24 entries, always complete).
 * @param {typeof state} [s]
 */
export function forecastSeries(s = state) {
  const raw = s.prediction?.predicted_demand;
  return Array.from({ length: 24 }, (_, hour) => ({
    hour,
    value: raw && Number.isFinite(Number(raw[hour])) ? Number(raw[hour]) : 0,
  }));
}

/**
 * Normalised per-hour series of released bookings (24 entries, always complete).
 * @param {typeof state} [s]
 */
export function actualSeries(s = state) {
  const buckets = new Array(24).fill(0);
  for (const row of s.analytics?.hourly_bookings ?? []) {
    const hour = Number(row.hour);
    if (Number.isInteger(hour) && hour >= 0 && hour < 24) {
      buckets[hour] += Number(row.total) || 0;
    }
  }
  return buckets.map((value, hour) => ({ hour, value }));
}

/* --- Loaders ---------------------------------------------------------- */

let slotsToken = 0;
let analyticsToken = 0;
let predictionToken = 0;
let reservationsToken = 0;
let historyToken = 0;

/**
 * @param {{silent?: boolean}} [options]
 */
export async function loadSlots(options = {}) {
  const { silent = false } = options;
  const token = ++slotsToken;

  if (!silent) state.baysStatus = state.bays.length ? "ready" : "loading";
  notify();

  try {
    const bays = await api.slots();
    if (token !== slotsToken) return;

    state.bays = bays;
    state.totalBays = bays.length || 12;
    state.baysStatus = "ready";
    state.baysError = "";
    state.lastSync = Date.now();
    state.syncStatus = "live";
    if (state.selectedBay > state.totalBays) state.selectedBay = 1;
  } catch (error) {
    if (token !== slotsToken) return;
    state.baysStatus = "error";
    state.baysError = messageOf(error);
    state.syncStatus = "error";
  } finally {
    notify();
  }
}

export async function loadAnalytics() {
  const token = ++analyticsToken;
  if (state.analyticsStatus !== "ready") state.analyticsStatus = "loading";
  notify();

  try {
    const data = await api.analytics();
    if (token !== analyticsToken) return;
    state.analytics = data;
    state.analyticsStatus = "ready";
    state.analyticsError = "";
  } catch (error) {
    if (token !== analyticsToken) return;
    state.analyticsStatus = "error";
    state.analyticsError = messageOf(error);
  } finally {
    notify();
  }
}

export async function loadPrediction() {
  const token = ++predictionToken;
  if (state.predictionStatus !== "ready") state.predictionStatus = "loading";
  notify();

  try {
    const data = await api.prediction();
    if (token !== predictionToken) return;
    state.prediction = data;
    state.predictionStatus = "ready";
    state.predictionError = "";
  } catch (error) {
    if (token !== predictionToken) return;
    state.predictionStatus = "error";
    state.predictionError = messageOf(error);
  } finally {
    notify();
  }
}

export async function loadReservations() {
  const token = ++reservationsToken;
  if (state.reservationsStatus !== "ready") state.reservationsStatus = "loading";
  notify();

  try {
    const data = await api.reservations();
    if (token !== reservationsToken) return;
    state.reservations = data;
    state.reservationsStatus = "ready";
    state.reservationsError = "";
  } catch (error) {
    if (token !== reservationsToken) return;
    state.reservationsStatus = "error";
    state.reservationsError = messageOf(error);
  } finally {
    notify();
  }
}

export async function loadHistory() {
  const token = ++historyToken;
  if (state.historyStatus !== "ready") state.historyStatus = "loading";
  notify();

  try {
    const data = await api.history();
    if (token !== historyToken) return;
    state.history = data;
    state.historyStatus = "ready";
    state.historyError = "";
  } catch (error) {
    if (token !== historyToken) return;
    state.historyStatus = "error";
    state.historyError = messageOf(error);
  } finally {
    notify();
  }
}

/** Live slices used by every view. Reservation + forecast data refresh too. */
export async function refreshLive() {
  await Promise.all([
    loadSlots({ silent: true }),
    loadAnalytics(),
    loadReservations(),
    loadHistory(),
    loadPrediction(),
  ]);
}

/** First paint: everything, in parallel. */
export async function bootstrap() {
  await Promise.all([
    loadSlots(),
    loadAnalytics(),
    loadReservations(),
    loadHistory(),
    loadPrediction(),
  ]);
}

/* --- UI state setters ------------------------------------------------- */

/** @param {number} id */
export function selectBay(id) {
  if (state.selectedBay === id) return;
  state.selectedBay = id;
  notify();
}

/** @param {BayFilter} filter */
export function setFilter(filter) {
  if (state.filter === filter) return;
  state.filter = filter;
  notify();
}

/** @param {ChartSeries} series */
export function setSeries(series) {
  if (state.series === series) return;
  state.series = series;
  notify();
}

/** @param {Error|unknown} error */
function messageOf(error) {
  return error instanceof Error && error.message
    ? error.message
    : "Something went wrong.";
}
