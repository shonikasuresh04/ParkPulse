/**
 * ParkPulse — Overview: the live floor plan
 *
 * Left: the 2D plan for the selected zone, drawn from /api/zones/<id>/layout.
 * Right: the live gate stream. Zone tabs switch the plan without a reload.
 *
 * The map is the console's primary surface: a tap on a vacant bay parks a car,
 * a tap on an occupied bay opens release / move / plate actions. Nothing here
 * needs a camera — with zero hardware the operator drives the whole lot from
 * this screen.
 *
 * Keyboard: 1–9 inspect · N manual entry · M move · S scan · / search.
 */

import { el, clear, errorState, skeletonRows } from "../dom.js";
import { api } from "../api.js";
import { live } from "../live.js";
import { createKpiTile } from "../components/kpi-tile.js";
import { createEventFeed } from "../components/event-feed.js";
import { renderLotMap } from "../components/lot-map.js";
import { openInspector } from "../components/inspector-dialog.js";
import { openCheckInDialog } from "../components/checkin-dialog.js";
import { openOverrideDialog } from "../components/override-dialog.js";
import { openSwapDialog } from "../components/swap-dialog.js";
import { audio } from "../components/audio.js";
import { plateDisplay } from "../format.js";

const ZONE_KEY = "parkpulse.zone";

/** @type {{map: HTMLElement|null, tabs: HTMLElement|null, note: HTMLElement|null,
 *          kpis: HTMLElement|null, feed: any, search: HTMLInputElement|null}} */
const ui = { map: null, tabs: null, note: null, kpis: null, feed: null, search: null };

/** Zone rollups, lot-wide bay states, and the plan currently on screen. */
let zones = [];
/** @type {any} */
let layout = null;
/** @type {any[]} */
let bays = [];
let lot = null;
let activeZoneId = /** @type {number|null} */ (null);
let selected = /** @type {number|null} */ (null);
let loading = false;
let searchTerm = "";
let searchTimer = 0;

/** Plates the operator has dismissed this session. @type {Set<string>} */
const acknowledged = new Set();
/** Plates that have already sounded the alert tone. @type {Set<string>} */
const announced = new Set();
/** The single live banner, reused instead of appended to. @type {HTMLElement|null} */
let alertBanner = null;

/** @param {number|null|undefined} minutes */
function duration(minutes) {
  if (typeof minutes !== "number" || !Number.isFinite(minutes)) return "";
  if (minutes < 60) return `${Math.round(minutes)}m`;
  const hours = Math.floor(minutes / 60);
  const rest = Math.round(minutes % 60);
  return rest === 0 ? `${hours}h` : `${hours}h ${String(rest).padStart(2, "0")}m`;
}

function currentZone() {
  return zones.find((zone) => zone.id === activeZoneId) || zones[0] || null;
}

/* --- Zone tabs -------------------------------------------------------- */

function renderTabs() {
  if (!ui.tabs) return;
  clear(ui.tabs);

  for (const zone of zones) {
    const label = `${zone.name} (${zone.occupied}/${zone.bay_count})`;
    ui.tabs.append(
      el("button", {
        className: `zone-tab${zone.id === activeZoneId ? " is-active" : ""}`,
        attrs: {
          type: "button",
          role: "tab",
          "aria-selected": zone.id === activeZoneId ? "true" : "false",
          title: `${zone.bay_count} bays · ${zone.available} free`,
        },
        dataset: { zone: String(zone.id) },
        on: {
          click: () => {
            if (zone.id === activeZoneId) return;
            void loadZone(zone.id);
          },
        },
      }, [
        el("span", { className: "zone-tab__name", textContent: zone.name }),
        el("span", {
          className: "zone-tab__count",
          textContent: `${zone.occupied}/${zone.bay_count}`,
        }),
      ]),
    );
  }

  const setupLink = el("a", {
    className: "zone-tab zone-tab--ghost",
    attrs: { href: "/setup", title: "Add or edit zones" },
    textContent: "+ Zone",
  });
  ui.tabs.append(setupLink);
}

/* --- The plan --------------------------------------------------------- */

function mapSkeleton() {
  if (!ui.map) return;
  clear(ui.map);
  ui.map.append(el("div", { className: "plan-skeleton" }, [skeletonRows(3, "skeleton--bay")]));
}

function renderMap() {
  if (!ui.map || !layout) return;
  clear(ui.map);
  ui.map.append(
    renderLotMap(
      { plan: layout.plan, bays: layout.bays, haystack: searchTerm },
      { onBay: openBay },
    ),
  );
}

/** @param {any} bay cell from the plan */
function openBay(bay) {
  const state = bay.status || (bay.occupied ? "occupied" : bay.reserved ? "reserved" : "vacant");
  const full = bays.find((candidate) => candidate.id === bay.bay_id) || null;
  selected = bay.bay_id;

  if (state === "vacant") {
    const free = (layout?.bays || []).filter((cell) => (cell.status || "vacant") === "vacant");
    openCheckInDialog({
      bays: free,
      zoneName: currentZone()?.name || "",
      slot: bay.bay_id,
      onDone: refresh,
    });
    return;
  }

  const target = full || {
    id: bay.bay_id,
    label: bay.label,
    tier: bay.tier,
    occupied: state === "occupied",
    reserved: state === "reserved",
    vehicle: bay.vehicle,
    occupied_for_minutes: bay.occupied_for_minutes,
    reservation: bay.reservation,
    watchlist_tag: bay.watchlist_tag,
    source: state === "occupied" ? "Immediate Booking" : "Reservation hold",
    vehicle_type: bay.vehicle_type,
  };

  openInspector({ bay: target, bays, onChanged: refresh });
}

/* --- Data ------------------------------------------------------------- */

/** @param {number} zoneId */
async function loadZone(zoneId) {
  if (!zones.length) return;
  const target = zones.find((zone) => zone.id === zoneId) || zones[0];
  activeZoneId = target.id;
  try {
    window.localStorage.setItem(ZONE_KEY, String(target.id));
  } catch {
    /* private mode — tabs still work */
  }

  renderTabs();
  mapSkeleton();

  try {
    layout = await api.zoneLayout(target.id);
    renderMap();
    renderNote();
    applySearch();
  } catch (error) {
    layout = null;
    if (ui.map) {
      clear(ui.map);
      ui.map.append(
        errorState({
          title: "Floor plan unavailable",
          body: error instanceof Error ? error.message : "Unknown error",
          onRetry: () => void loadZone(activeZoneId ?? target.id),
        }),
      );
    }
  }
}

function renderNote() {
  if (!ui.note) return;
  const zone = currentZone();
  if (!zone) {
    ui.note.textContent = "No zones configured yet — open Zones & setup.";
    return;
  }
  const held = zone.reserved ? ` · ${zone.reserved} held` : "";
  ui.note.textContent = `${zone.name} · ${zone.occupied}/${zone.bay_count} occupied${held} · ${zone.available} free`;
}

/** @returns {Promise<void>} */
export async function refresh() {
  if (loading) return;
  loading = true;

  try {
    const [lotData, slotData, zoneData] = await Promise.all([
      api.lot(),
      api.slots(),
      api.zones(),
    ]);
    lot = lotData;
    bays = slotData;
    zones = zoneData.zones || [];

    const brandMeta = document.getElementById("brandMeta");
    if (brandMeta) brandMeta.textContent = `${lot.name} · ${lot.total_slots} bays`;

    const availNode = document.getElementById("navAvailCount");
    if (availNode) {
      const free = bays.filter((bay) => !bay.occupied).length;
      availNode.textContent = String(free);
    }

    renderKpis();
    checkAlerts();

    if (!zones.length) {
      if (ui.tabs) clear(ui.tabs);
      if (ui.map) {
        clear(ui.map);
        ui.map.append(
          errorState({
            title: "This lot has no zones yet",
            body: "Define zones and bays, or load the demo lot in one click.",
            onRetry: () => {
              window.location.href = "/setup";
            },
          }),
        );
      }
      return;
    }

    if (activeZoneId === null) {
      let remembered = 0;
      try {
        remembered = Number(window.localStorage.getItem(ZONE_KEY) || 0);
      } catch {
        remembered = 0;
      }
      activeZoneId = zones.some((zone) => zone.id === remembered) ? remembered : zones[0].id;
    }

    await loadZone(activeZoneId);
    closeGateLoop();
  } catch (error) {
    if (ui.map) {
      clear(ui.map);
      ui.map.append(
        errorState({
          title: "Could not load the floor plan",
          body: error instanceof Error ? error.message : "Unknown error",
          onRetry: refresh,
        }),
      );
    }
    if (ui.note) ui.note.textContent = "Offline — retrying when the service answers.";
  } finally {
    loading = false;
  }
}

function renderKpis() {
  if (!ui.kpis) return;

  const total = bays.length || (lot ? lot.total_slots : 0);
  const occupied = bays.filter((bay) => bay.occupied).length;
  const reserved = bays.filter((bay) => bay.reserved && !bay.occupied).length;
  const longest = bays.reduce(
    (max, bay) => Math.max(max, bay.occupied_for_minutes || 0),
    0,
  );
  const alerts = bays.filter((bay) => bay.watchlist_tag === "Alert").length;

  const cards = [
    {
      label: "Occupancy",
      value: total ? Math.round((occupied / total) * 100) : 0,
      unit: "%",
      detail: `${occupied} of ${total} bays`,
      tone: "accent",
    },
    {
      label: "Available",
      value: Math.max(0, total - occupied - reserved),
      detail: reserved ? `${reserved} held by reservations` : "no holds",
    },
    { label: "Longest dwell", value: longest ? duration(longest) : "—", detail: "across occupied bays" },
    {
      label: "Alerts",
      value: alerts,
      detail: alerts ? "plates tagged Alert in the lot" : "none in the lot",
      tone: alerts ? "accent" : "default",
    },
  ];

  clear(ui.kpis);
  for (const card of cards) {
    ui.kpis.append(
      createKpiTile({
        label: card.label,
        value: card.value,
        unit: card.unit || "",
        detail: card.detail,
        tone: card.tone || "default",
      }).element,
    );
  }
}

/* --- Alerts ----------------------------------------------------------- */

/** Alerts pulse and need one explicit acknowledgement per plate per session. */
function dismissAlerts() {
  for (const bay of bays) {
    if (bay.watchlist_tag === "Alert" && bay.vehicle) acknowledged.add(bay.vehicle);
  }
  if (alertBanner) {
    alertBanner.remove();
    alertBanner = null;
  }
}

/**
 * One banner, one tone per newly-seen Alert plate. Refreshes happen on every
 * gate event and every 30 s, so this must be idempotent.
 */
function checkAlerts() {
  const alerts = bays.filter(
    (bay) => bay.watchlist_tag === "Alert" && bay.vehicle && !acknowledged.has(bay.vehicle),
  );

  if (!alerts.length) {
    if (alertBanner) {
      alertBanner.remove();
      alertBanner = null;
    }
    return;
  }

  const fresh = alerts.filter((bay) => !announced.has(bay.vehicle));
  if (fresh.length) {
    for (const bay of fresh) announced.add(bay.vehicle);
    audio.alert();
  }

  const plates = alerts.map((bay) => plateDisplay(bay.vehicle)).join(", ");
  const label = `${alerts.length} Alert ${alerts.length === 1 ? "plate" : "plates"} on site: ${plates}`;

  if (!alertBanner) {
    alertBanner = el("div", { className: "alert-banner", attrs: { role: "alert" } }, [
      el("span"),
      el("button", {
        className: "btn btn--accent btn--sm",
        attrs: { type: "button" },
        textContent: "Dismiss",
        on: { click: dismissAlerts },
      }),
    ]);
  }

  const text = alertBanner.querySelector("span");
  if (text && text.textContent !== label) text.textContent = label;

  // The banner must sit outside .hub: that element is a two-column grid, and a
  // third child would shift the floor plan into the stream's column.
  const host = document.querySelector(".hub");
  if (!alertBanner.isConnected && host) host.before(alertBanner);
}

/* --- Gate stream ------------------------------------------------------ */

function closeGateLoop() {
  if (ui.feed) return;
  if (!document.getElementById("overviewFeed")) return;

  ui.feed = createEventFeed({
    title: "Gate stream",
    limit: 40,
    onOverride: (event) => openOverrideDialog({ mode: "event", event, onDone: refresh }),
  });

  const host = document.getElementById("overviewFeed");
  if (host) host.append(ui.feed.element);
}

/* --- Search ----------------------------------------------------------- */

function applySearch() {
  if (!layout) return;
  renderMap();
  if (!ui.note) return;

  const needle = searchTerm.trim();
  if (!needle) {
    renderNote();
    return;
  }

  const hits = (layout.bays || []).filter(
    (bay) =>
      String(bay.label).toUpperCase().includes(needle.toUpperCase().replace(/\s+/g, "")) ||
      String(bay.vehicle || "").toUpperCase().replace(/\s+/g, "").includes(needle.toUpperCase().replace(/\s+/g, "")),
  );
  ui.note.textContent = `${hits.length} of ${(layout.bays || []).length} bays match “${needle}”`;
}

/* --- Mount ------------------------------------------------------------ */

/** @param {any} _ctx */
export function mount(_ctx) {
  ui.map = document.getElementById("lotMap");
  ui.tabs = document.getElementById("zoneTabs");
  ui.note = document.getElementById("bayNote");
  ui.kpis = document.getElementById("overviewKpis");
  ui.search = /** @type {HTMLInputElement|null} */ (document.getElementById("baySearch"));

  mapSkeleton();

  const legend = document.getElementById("tierLegend");
  if (legend) {
    legend.replaceChildren(
      ...[
        ["occupied", "occupied"],
        ["vacant", "vacant"],
        ["reserved", "held"],
        ["ev", "EV"],
        ["large", "large"],
        ["small", "small"],
      ].map(([tier, label]) =>
        el("span", { className: "legend__item" }, [
          el("span", { className: `legend__swatch legend__swatch--${tier}` }),
          label,
        ]),
      ),
    );
  }

  if (ui.search) {
    ui.search.addEventListener("input", () => {
      searchTerm = ui.search?.value || "";
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(applySearch, 120);
    });
    ui.search.addEventListener("keydown", (event) => {
      if (/** @type {KeyboardEvent} */ (event).key === "Escape") {
        if (!ui.search) return;
        ui.search.value = "";
        searchTerm = "";
        applySearch();
        ui.search.blur();
      }
    });
  }

  document.getElementById("manualEntryBtn")?.addEventListener("click", () => openManualEntry());

  live.subscribe((message) => {
    if (message.type === "status") return;
    window.clearTimeout(refreshTimer);
    refreshTimer = window.setTimeout(() => void refresh(), 400);
  });

  closeGateLoop();
  void refresh();
}

/** @type {number} */
let refreshTimer = 0;

/** Focus the plate filter (bound to "/"). */
export function focusSearch() {
  const input = ui.search ?? /** @type {HTMLInputElement|null} */ (document.getElementById("baySearch"));
  if (input) {
    input.focus();
    input.select();
    return true;
  }
  return false;
}

/** Inspect the Nth bay of the current zone (bound to 1–9). @param {number} index */
export function inspectBay(index) {
  const cells = layout?.bays || [];
  const cell = cells[index - 1];
  if (!cell) return false;
  openBay(cell);
  return true;
}

/** 'M' on the selected bay. */
export function moveSelected() {
  const bay = bays.find((candidate) => candidate.id === selected);
  if (!bay || !bay.occupied) {
    if (ui.note) {
      ui.note.textContent = "Select an occupied bay first — tap a bay on the plan or press 1–9.";
    }
    return false;
  }
  openSwapDialog({ bay, bays, onDone: refresh });
  return true;
}

/** "N" / "+ Manual vehicle entry". */
export function openManualEntry() {
  const zone = currentZone();
  const free = (layout?.bays || []).filter((cell) => (cell.status || "vacant") === "vacant");
  openCheckInDialog({
    bays: free,
    zoneName: zone?.name || "",
    slot: free[0]?.bay_id ?? null,
    onDone: refresh,
  });
  return true;
}

/** Called by the shell whenever the view is shown. */
export function activate() {
  return refresh();
}

export function currentBays() {
  return bays;
}
