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
 * @typedef {Object} LotBay
 * @property {number} id
 * @property {'large'|'medium'|'small'} tier
 * @property {string} label
 */

/**
 * @typedef {Object} Lot
 * @property {string} name
 * @property {number} total_slots
 * @property {string} timezone
 * @property {LotBay[]} bays
 * @property {Record<string, number>} tier_counts
 * @property {string} server_time
 */

/**
 * @typedef {Object} ScanEvent
 * @property {number} id
 * @property {string} created_at       UTC ISO (…Z)
 * @property {string} created_at_local Site-local ISO with offset
 * @property {'entry'|'exit'} phase
 * @property {string} gate
 * @property {string|null} plate_raw
 * @property {string|null} plate_normalized
 * @property {number|null} confidence
 * @property {number|null} latency_ms
 * @property {'Allocated'|'Freed'|'Failed'|'Overridden'} decision
 * @property {string|null} reason
 * @property {number|null} slot_number
 * @property {string|null} category
 * @property {string|null} actor
 * @property {string|null} override_reason
 * @property {boolean} needs_review
 * @property {'VIP'|'Staff'|'Contractor'|'Alert'|null} [watchlist_tag]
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
 * @property {string|null} vehicle_type
 * @property {string} status
 * @property {string|null} booked_at          UTC ISO
 * @property {string|null} released_at        UTC ISO
 * @property {string|null} booked_at_local    site-local ISO
 * @property {string|null} released_at_local  site-local ISO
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
   * @param {any} [payload] parsed error body, when the server sent one
   */
  constructor(message, status, payload = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.payload = payload;
  }
}

/**
 * @param {string} path
 * @param {{method?: string, body?: unknown, signal?: AbortSignal}} [options]
 * @returns {Promise<any>}
 */
const REQUEST_TIMEOUT_MS = 9000;

async function request(path, options = {}) {
  const { method = "GET", body, signal } = options;

  // A gatehouse LAN can drop packets silently. Without a deadline the console
  // would sit on a promise forever and never paint — the exact failure an
  // operator reads as "the app is broken".
  const controller = new AbortController();
  const timeout = signal ? 0 : window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  /** @type {RequestInit} */
  const init = { method, signal: signal || controller.signal, headers: { Accept: "application/json" } };

  if (body !== undefined) {
    init.headers = { ...init.headers, "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }

  let response;

  try {
    response = await fetch(path, init);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      if (!signal) throw new ApiError("The lot service took too long to answer.", 0);
      throw error;
    }
    throw new ApiError("Can't reach the lot service. Check the server and retry.", 0);
  } finally {
    if (timeout) window.clearTimeout(timeout);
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
    throw new ApiError(message, response.status, payload);
  }

  return payload;
}

/**
 * Serialise a query object, dropping empty values so URLs stay readable.
 * @param {Record<string, unknown>} params
 */
function withQuery(params = {}) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

export const api = {
  /** @returns {Promise<Lot>} */
  lot: () => request("/api/lot"),

  /** @returns {Promise<{zones: any[], total_slots: number, lot_name: string}>} */
  zones: () => request("/api/zones"),

  /** @param {number} zoneId */
  zoneLayout: (zoneId) => request(`/api/zones/${zoneId}/layout`),

  setupStatus: () => request("/api/setup/status"),

  /** @param {any} payload */
  saveWizard: (payload) => request("/api/setup/wizard", { method: "POST", body: payload }),

  loadDemo: () => request("/api/setup/demo", { method: "POST", body: {} }),

  resetSite: () => request("/api/setup/reset", { method: "POST", body: {} }),

  /**
   * Manual entry: park a plate by hand, optionally into a specific bay.
   * @param {{vehicle: string, slot?: number, vehicle_type?: string,
   *          attendant_id?: string}} payload
   */
  book: (payload) => request("/api/book", { method: "POST", body: payload }),

  /** @param {string} url */
  testCamera: (url) => request("/api/hardware/test/camera", { method: "POST", body: { url } }),

  /** @param {string} url */
  testRelay: (url) => request("/api/hardware/test/relay", { method: "POST", body: { url } }),

  /**
   * @param {{limit?: number, offset?: number, sort?: string, dir?: string,
   *          decision?: string, phase?: string, max_confidence?: number,
   *          min_confidence?: number, plate?: string, review_only?: boolean}} [params]
   * @returns {Promise<{events: ScanEvent[], total?: number, has_more: boolean,
   *                    next_cursor: number|null, review_confidence: number}>}
   */
  events: (params = {}) => request(`/api/events${withQuery(params)}`),

  /**
   * @param {number} eventId
   * @param {{plate: string, reason: string, attendant_id: string, notes?: string}} payload
   */
  overrideEvent: (eventId, payload) =>
    request(`/api/events/${eventId}/override`, { method: "POST", body: payload }),

  /**
   * @param {number} slotId
   * @param {{action: 'assign'|'release'|'reassign', plate?: string,
   *          reason?: string, attendant_id: string, notes?: string}} payload
   */
  overrideBay: (slotId, payload) =>
    request(`/api/bays/${slotId}/override`, { method: "POST", body: payload }),

  /** @param {number} [limit] */
  audit: (limit = 20) => request(`/api/audit${withQuery({ limit })}`),

  /**
   * Approve the plate the camera read, no retyping.
   * @param {number} eventId
   * @param {{attendant_id: string}} payload
   */
  approveEvent: (eventId, payload) =>
    request(`/api/events/${eventId}/approve`, { method: "POST", body: payload }),

  /**
   * @param {number} slotId
   * @param {{target_slot: number, attendant_id: string}} payload
   */
  moveBay: (slotId, payload) =>
    request(`/api/bays/${slotId}/move`, { method: "POST", body: payload }),

  /** @returns {Promise<{tags: string[], entries: any[]}>} */
  watchlist: () => request("/api/watchlist"),

  /**
   * @param {{plate: string, tag: string, note?: string, attendant_id: string}} payload
   */
  tagPlate: (payload) => request("/api/watchlist", { method: "POST", body: payload }),

  /** @param {string} plate @param {string} attendantId */
  untagPlate: (plate, attendantId) =>
    request(`/api/watchlist/${encodeURIComponent(plate)}${withQuery({ attendant_id: attendantId })}`, {
      method: "DELETE",
    }),

  /** @returns {Promise<any>} */
  handover: () => request("/api/shift/handover"),

  /** @param {number} [days] */
  maintenance: (days) =>
    request(`/api/admin/maintenance${withQuery({ days })}`, { method: "POST" }),

  /** @param {'clean'|'borderline'|'failed'|'multi'} scenario */
  simulate: (scenario) =>
    request("/api/dev/simulate", { method: "POST", body: { scenario } }),

  /** @returns {Promise<Slot[]>} */
  // @ts-ignore — the API returns slot_source strings; keep it loose at the edge.
  slots: () => request("/api/slots"),

  /** @returns {Promise<Analytics>} */
  analytics: () => request("/api/analytics"),

  /** @returns {Promise<Prediction>} */
  prediction: () => request("/api/prediction"),

  /** @returns {Promise<Reservation[]>} */
  reservations: () => request("/api/reservations"),

  /**
   * @param {{limit?: number, offset?: number, q?: string, regex?: boolean,
   *          status?: string, slot?: number, sort?: string, dir?: string}} [params]
   * @returns {Promise<{records: HistoryRecord[], total: number, has_more: boolean,
   *                    next_cursor: number|null, page_size: number}>}
   */
  history: (params = {}) => request(`/api/history${withQuery(params)}`),

  /**
   * Park a vehicle. Accepts the plate alone or a full booking payload
   * ({vehicle, slot, vehicle_type, attendant_id}); the sheet needs the latter
   * so the car lands in the bay the operator actually tapped.
   * @param {string|{vehicle: string, slot?: number|null, vehicle_type?: string,
   *                 attendant_id?: string|null}} payload
   */
  book: (payload) =>
    request("/api/book", {
      method: "POST",
      body: typeof payload === "string" ? { vehicle: payload } : payload || {},
    }),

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
