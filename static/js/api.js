/**
 * ParkPulse — API client
 * Thin, strongly-typed (JSDoc) wrapper around the Flask JSON endpoints.
 * Every failure is normalised to an ApiError with a human-readable message,
 * so views never have to inspect status codes themselves.
 */

/**
 * @typedef {Object} Reservation
 * @property {number} id
 * @property {string} vehicle_number
 * @property {number} slot_number
 * @property {string} reservation_date  ISO date (YYYY-MM-DD)
 * @property {string} entry_time        HH:MM
 * @property {string} exit_time         HH:MM
 * @property {'Confirmed'|'Cancelled'} status
 * @property {string} created_at        SQLite UTC timestamp
 */

/**
 * @typedef {Object} Slot
 * @property {number} id
 * @property {boolean} occupied
 * @property {string} vehicle
 * @property {string} source
 * @property {Reservation|null} reservation
 * @property {boolean} reserved
 */

/**
 * @typedef {Object} Analytics
 * @property {number} total_slots
 * @property {number} occupied_slots
 * @property {number} available_slots
 * @property {number} total_completed_records
 * @property {number} cancelled_bookings
 * @property {Array<{hour: string, total: number}>} hourly_bookings
 */

/**
 * @typedef {Object} HistoryRecord
 * @property {number} id
 * @property {string} vehicle_number
 * @property {number} slot_number
 * @property {string} booking_time  SQLite UTC timestamp
 * @property {string} exit_time     SQLite UTC timestamp
 * @property {string} status
 */

/**
 * @typedef {Object} Prediction
 * @property {boolean} success
 * @property {string} [message]
 * @property {Record<string, number>} [predicted_demand]
 * @property {number} [peak_hour]
 * @property {number} [peak_demand]
 * @property {string} [peak_hour_formatted]
 * @property {string} [demand_level]
 * @property {number} [quietest_hour]
 * @property {string} [quietest_hour_formatted]
 * @property {string} [recommendation]
 */

/**
 * @typedef {Object} ScanResult
 * @property {string} message
 * @property {'entry'|'exit'} phase
 * @property {string} [plate]
 * @property {string} [category]
 * @property {number} [slot]
 * @property {number} [plate_confidence]
 * @property {Record<string, number>} [dims]
 * @property {Record<string, number>} [timing_ms]
 */

export class ApiError extends Error {
  /**
   * @param {string} message
   * @param {number} status HTTP status, or 0 for a transport failure
   */
  constructor(message, status) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/**
 * @param {string} path
 * @param {{method?: string, body?: unknown, signal?: AbortSignal}} [options]
 * @returns {Promise<any>}
 */
async function request(path, options = {}) {
  const { method = "GET", body, signal } = options;

  /** @type {RequestInit} */
  const init = { method, signal, headers: { Accept: "application/json" } };

  if (body !== undefined) {
    init.headers = { ...init.headers, "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }

  let response;

  try {
    response = await fetch(path, init);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError("Can't reach the lot service. Check the server and retry.", 0);
  }

  let payload = null;

  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const message =
      (payload && typeof payload.message === "string" && payload.message) ||
      `Request failed (${response.status}).`;
    throw new ApiError(message, response.status);
  }

  return payload;
}

export const api = {
  /** @returns {Promise<Slot[]>} */
  // @ts-ignore — the API returns slot_source strings; keep it loose at the edge.
  slots: () => request("/api/slots"),

  /** @returns {Promise<Analytics>} */
  analytics: () => request("/api/analytics"),

  /** @returns {Promise<Prediction>} */
  prediction: () => request("/api/prediction"),

  /** @returns {Promise<Reservation[]>} */
  reservations: () => request("/api/reservations"),

  /** @returns {Promise<HistoryRecord[]>} */
  history: () => request("/api/history"),

  /** @param {string} vehicle */
  book: (vehicle) => request("/api/book", { method: "POST", body: { vehicle } }),

  /** @param {string} vehicle */
  release: (vehicle) => request("/api/cancel", { method: "POST", body: { vehicle } }),

  /**
   * Gate camera scan: plate + vehicle class, then allocate or free a bay.
   * @param {{image: string, phase: 'entry'|'exit'}} payload
   */
  scan: (payload) => request("/api/scan", { method: "POST", body: payload }),

  /**
   * @param {{date: string, entry_time: string, exit_time: string}} window
   * @returns {Promise<{available_slots: number[], message: string}>}
   */
  checkAvailability: (window) =>
    request("/api/reservations/availability", { method: "POST", body: window }),

  /**
   * @param {{vehicle: string, date: string, entry_time: string, exit_time: string, slot_number: number}} payload
   */
  createReservation: (payload) =>
    request("/api/reservations/book", { method: "POST", body: payload }),

  /** @param {number} reservationId */
  cancelReservation: (reservationId) =>
    request("/api/reservations/cancel", {
      method: "POST",
      body: { reservation_id: reservationId },
    }),
};
