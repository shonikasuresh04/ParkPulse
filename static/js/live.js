/**
 * ParkPulse — live transport
 *
 * One connection to the gate. Server-sent events first; if the stream cannot
 * open or drops, fall back to 5-second polling and keep the operator informed
 * with a visible "Live (Push)" / "Live (Polling)" state. Nothing here touches
 * the DOM: subscribers get events and status changes.
 *
 *   live.start();
 *   const off = live.subscribe((message) => { … });
 *   live.state;      // 'connecting' | 'push' | 'polling' | 'offline'
 */

import { api } from "./api.js";

const POLL_MS = 5000;
const RECONNECT_MS = 15000;
const MAX_BACKLOG = 30;

/** @typedef {'connecting'|'push'|'polling'|'offline'} LiveState */
/** @typedef {{type: 'event', event: any}
 *          | {type: 'status', state: LiveState, detail?: string}
 *          | {type: 'invalidate', reason: string}} LiveMessage */

/** @type {Set<(message: LiveMessage) => void>} */
const subscribers = new Set();

/** @type {EventSource|null} */
let source = null;
/** @type {number|null} */
let pollTimer = null;
/** @type {number|null} */
let retryTimer = null;
let started = false;
let lastEventId = 0;

/** @type {LiveState} */
let state = "offline";
let lastEventAt = 0;

function emit(message) {
  for (const subscriber of subscribers) {
    try {
      subscriber(message);
    } catch (error) {
      console.error("live subscriber failed", error);
    }
  }
}

function setState(next, detail = "") {
  if (state === next && !detail) return;
  state = next;
  emit({ type: "status", state: next, detail });
}

/** Feed an event through, keeping ids monotonic so polling can't duplicate. */
function deliver(event) {
  if (!event || typeof event.id !== "number") return;
  if (event.id <= lastEventId) return;
  lastEventId = event.id;
  lastEventAt = Date.now();
  emit({ type: "event", event });
}

function stopPolling() {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function pollOnce() {
  try {
    const payload = await api.events({ limit: MAX_BACKLOG });
    const batch = Array.isArray(payload.events) ? payload.events : [];
    // Oldest first so a backlog lands in chronological order.
    for (const event of [...batch].reverse()) deliver(event);
    if (state !== "polling") setState("polling");
  } catch {
    setState("offline", "Gate service is not responding");
  }
}

function startPolling(detail = "Stream unavailable") {
  if (pollTimer !== null) return;
  setState("polling", detail);
  pollOnce();
  pollTimer = window.setInterval(pollOnce, POLL_MS);
}

function scheduleRetry() {
  if (retryTimer !== null) return;
  retryTimer = window.setTimeout(() => {
    retryTimer = null;
    connect();
  }, RECONNECT_MS);
}

function connect() {
  closeSource();

  if (typeof window.EventSource !== "function") {
    startPolling("This browser cannot hold a stream open");
    return;
  }

  setState("connecting");

  try {
    source = new EventSource("/api/events/stream");
  } catch {
    startPolling("Could not open the stream");
    scheduleRetry();
    return;
  }

  source.addEventListener("open", () => {
    stopPolling();
    setState("push");
  });

  source.addEventListener("hello", () => {
    stopPolling();
    setState("push");
  });

  source.addEventListener("scan", (message) => {
    try {
      const payload = JSON.parse(/** @type {MessageEvent} */ (message).data);

      if (payload && payload.type === "bay_update") {
        // Someone moved a vehicle: no scan event, but occupancy changed.
        emit({ type: "invalidate", reason: "bay_update" });
        setState("push");
        return;
      }

      deliver(payload && payload.event ? payload.event : payload);
      setState("push");
    } catch (error) {
      console.warn("Malformed live frame", error);
    }
  });

  source.addEventListener("error", () => {
    // EventSource retries by itself, but a hard-closed stream (server restart,
    // proxy timeout) needs the polling fallback so the console stays current.
    if (source && source.readyState === EventSource.CLOSED) {
      closeSource();
      startPolling("Stream closed — polling every 5 s");
      scheduleRetry();
    } else {
      setState("polling", "Reconnecting to the stream");
    }
  });
}

function closeSource() {
  if (source) {
    source.close();
    source = null;
  }
}

export const live = {
  get state() {
    return state;
  },

  get lastEventId() {
    return lastEventId;
  },

  get lastEventAt() {
    return lastEventAt;
  },

  /** Idempotent. */
  start() {
    if (started) return;
    started = true;
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && state === "offline") {
          startPolling("Resuming");
          connect();
        }
      });
    }
    connect();
  },

  stop() {
    started = false;
    closeSource();
    stopPolling();
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    setState("offline");
  },

  /** @param {(message: LiveMessage) => void} subscriber */
  subscribe(subscriber) {
    subscribers.add(subscriber);
    subscriber({ type: "status", state });
    return () => subscribers.delete(subscriber);
  },

  /** Human label for the header indicator. */
  label() {
    if (state === "push") return "Live (Push)";
    if (state === "polling") return "Live (Polling)";
    if (state === "connecting") return "Connecting";
    return "Offline";
  },
};
