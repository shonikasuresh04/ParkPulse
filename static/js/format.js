/**
 * ParkPulse — formatting helpers
 * One place for every human-readable string that comes out of raw data.
 * Everything is defensive: a bad value returns an em dash, never "Invalid Date".
 */

const EM_DASH = "—";

/** @param {unknown} value */
export function plate(value) {
  if (typeof value !== "string") return EM_DASH;
  const cleaned = value.trim().toUpperCase().replace(/\s+/g, " ");
  return cleaned || EM_DASH;
}

/**
 * Turn "KA02MN1234" into "KA 02 MN 1234" for display only.
 * @param {string} value
 */
export function plateDisplay(value) {
  const raw = plate(value);
  if (raw === EM_DASH) return raw;

  const compact = raw.replace(/\s/g, "");
  const match = /^([A-Z]{2})(\d{1,2})([A-Z]{1,3})(\d{3,4})$/.exec(compact);

  return match ? `${match[1]} ${match[2]} ${match[3]} ${match[4]}` : raw;
}

/** "09:30" stays 24-hour: the whole console is 24-hour. @param {string} hhmm */
export function timeLabel(hhmm) {
  if (typeof hhmm !== "string") return EM_DASH;
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) return hhmm;
  return `${match[1].padStart(2, "0")}:${match[2]}`;
}

/** @param {number} hour 0–23 */
export function hourLabel(hour) {
  const n = Number(hour);
  if (!Number.isFinite(n)) return EM_DASH;
  return `${String(n).padStart(2, "0")}:00`;
}

/** @param {number} hour 0–23 */
export function hourTick(hour) {
  const n = Number(hour);
  if (!Number.isFinite(n)) return "";
  return String(n).padStart(2, "0");
}

/** "2026-12-25" → "25 Dec". @param {string} iso */
export function dateLabel(iso, { withYear = false } = {}) {
  if (typeof iso !== "string") return EM_DASH;
  const parts = iso.split("-");
  if (parts.length !== 3) return iso;

  const date = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  if (Number.isNaN(date.getTime())) return iso;

  return date.toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
    ...(withYear ? { year: "numeric" } : {}),
  });
}

/** Today / tomorrow / a date label. @param {string} iso */
export function relativeDateLabel(iso) {
  if (typeof iso !== "string") return EM_DASH;

  const today = new Date();
  const target = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(target.getTime())) return iso;

  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const days = Math.round((target.getTime() - startOfToday.getTime()) / 86_400_000);

  if (days === 0) return "Today";
  if (days === 1) return "Tomorrow";
  return dateLabel(iso);
}

/**
 * SQLite stores UTC without a zone suffix; make that explicit before parsing.
 * @param {string} timestamp
 */
function parseSqliteUtc(timestamp) {
  if (typeof timestamp !== "string" || !timestamp.trim()) return null;
  const normalised = timestamp.trim().replace(" ", "T");
  const withZone = /[Zz]|[+-]\d{2}:?\d{2}$/.test(normalised)
    ? normalised
    : `${normalised}Z`;
  const date = new Date(withZone);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Full local stamp: "25 Dec · 14:02". @param {string} timestamp */
export function stampLabel(timestamp) {
  const date = parseSqliteUtc(timestamp);
  if (!date) return EM_DASH;

  const day = date.toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
  const time = date.toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return `${day} · ${time}`;
}

/** Local clock only: "14:02". @param {string} timestamp */
export function clockOf(timestamp) {
  const date = parseSqliteUtc(timestamp);
  if (!date) return EM_DASH;
  return date.toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/** @param {string} a @param {string} b */
export function durationBetween(a, b) {
  const start = parseSqliteUtc(a);
  const end = parseSqliteUtc(b);
  if (!start || !end) return EM_DASH;

  const minutes = Math.max(0, Math.round((end.getTime() - start.getTime()) / 60_000));
  if (minutes < 60) return `${minutes}m`;

  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${String(rest).padStart(2, "0")}m`;
}

/** @param {string} entry @param {string} exit */
export function windowLabel(entry, exit) {
  if (!entry || !exit) return EM_DASH;
  return `${timeLabel(entry)}–${timeLabel(exit)}`;
}

/** @param {number} part @param {number} whole */
export function percent(part, whole) {
  if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0) return 0;
  return Math.round((part / whole) * 100);
}

/** Two-significant-digit demand value: 3.25 → "3.3". @param {number} value */
export function demandValue(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return EM_DASH;
  return (Math.round(n * 10) / 10).toFixed(1);
}

/** "just now" / "12s ago" / "3m ago". @param {number|null} timestampMs */
export function sinceLabel(timestampMs) {
  if (!timestampMs) return "not yet synced";
  const seconds = Math.max(0, Math.round((Date.now() - timestampMs) / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.floor(minutes / 60)}h ago`;
}

export { EM_DASH };
