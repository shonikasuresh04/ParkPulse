/**
 * ParkPulse — Overview: the dual-pane operations hub
 *
 * Left: every bay in the lot, sourced from /api/lot and /api/slots, with the
 * actions an attendant actually needs. Right: the live gate stream. Keyboard
 * first: 1–9 inspect, M move, S scan, / searches plates.
 *
 * The bay count is whatever the database says. Nothing here hardcodes 12.
 */

import { el, clear, errorState, skeletonRows } from "../dom.js";
import { api } from "../api.js";
import { live } from "../live.js";
import { createKpiTile } from "../components/kpi-tile.js";
import { createEventFeed } from "../components/event-feed.js";
import { openInspector } from "../components/inspector-dialog.js";
import { openOverrideDialog } from "../components/override-dialog.js";
import { openSwapDialog } from "../components/swap-dialog.js";
import { audio } from "../components/audio.js";
import { plateDisplay } from "../format.js";

/** @type {{grid: HTMLElement|null, note: HTMLElement|null, kpis: HTMLElement|null, bar: HTMLElement|null, feed: any}} */
const ui = { grid: null, note: null, kpis: null, bar: null, feed: null };

/** @type {any[]} */
let bays = [];
let lot = null;
let selected = null;
let loading = false;
/** Plates the operator has dismissed this session. @type {Set<string>} */
const acknowledged = new Set();
/** Plates that have already sounded the alert tone. @type {Set<string>} */
const announced = new Set();
/** The single live banner, reused instead of appended to. @type {HTMLElement|null} */
let alertBanner = null;
/** @type {string[]} */
let tiles = [];

/** @param {number|null|undefined} minutes */
function duration(minutes) {
  if (typeof minutes !== "number" || !Number.isFinite(minutes)) return "";
  if (minutes < 60) return `${Math.round(minutes)}m`;
  const hours = Math.floor(minutes / 60);
  const rest = Math.round(minutes % 60);
  return rest === 0 ? `${hours}h` : `${hours}h ${String(rest).padStart(2, "0")}m`;
}

/** @param {string} placeholder */
function searchField(placeholder) {
  const input = el("input", {
    className: "input data-table__search",
    attrs: {
      type: "search",
      id: "baySearch",
      placeholder,
      "aria-label": "Filter bays by plate",
      autocomplete: "off",
      spellcheck: "false",
    },
    on: {
      input: () => applyFilter(input.value),
      keydown: (event) => {
        if (/** @type {KeyboardEvent} */ (event).key === "Escape") {
          input.value = "";
          applyFilter("");
          input.blur();
        }
      },
    },
  });
  return input;
}

function applyFilter(query) {
  const needle = query.trim().toUpperCase().replace(/\s+/g, "");
  const matching = bays.filter((bay) => {
    if (!needle) return true;
    const plate = String(bay.vehicle || "").toUpperCase();
    const label = String(bay.label || "").toUpperCase();
    return plate.includes(needle) || label.includes(needle);
  });

  renderGrid(matching);
  if (ui.note) {
    ui.note.textContent = needle
      ? `${matching.length} of ${bays.length} bays match “${query.trim()}”`
      : summaryLine();
  }
}

function summaryLine() {
  const occupied = bays.filter((bay) => bay.occupied).length;
  const total = bays.length;
  const tierText = lot
    ? Object.entries(lot.tier_counts || {})
        .map(([tier, count]) => `${count} ${tier}`)
        .join(" · ")
    : "";
  return `${occupied}/${total} occupied · ${tierText}`;
}

function tileFor(bay) {
  const label = bay.label || `P${String(bay.id).padStart(2, "0")}`;
  const tag = bay.watchlist_tag;

  const tile = el("article", {
    className: [
      "bay",
      bay.occupied ? "bay--occupied" : "",
      bay.reserved && !bay.occupied ? "bay--reserved" : "",
      `bay--${bay.tier}`,
      tag === "Alert" ? "bay--alert" : "",
      selected === bay.id ? "is-selected" : "",
    ].filter(Boolean).join(" "),
    dataset: { bay: String(bay.id) },
    attrs: {
      role: "button",
      tabindex: "0",
      draggable: bay.occupied ? "true" : "false",
      "aria-label": `${label}, ${bay.tier} bay, ${bay.occupied ? `occupied by ${plateDisplay(bay.vehicle)}` : bay.reserved ? "reserved" : "vacant"}`,
    },
    on: {
      click: (event) => {
        const target = /** @type {HTMLElement} */ (event.target);
        if (target.closest(".bay__actions")) return;
        select(bay);
      },
      keydown: (event) => {
        const keyboard = /** @type {KeyboardEvent} */ (event);
        if (keyboard.key === "Enter" || keyboard.key === " ") {
          keyboard.preventDefault();
          select(bay);
        }
      },
      dragstart: (event) => {
        if (!bay.occupied) return;
        /** @type {DragEvent} */ (event).dataTransfer?.setData("text/plain", String(bay.id));
        select(bay);
      },
      dragover: (event) => {
        if (!bay.occupied) {
          event.preventDefault();
          tile.classList.add("is-drop-target");
        }
      },
      dragleave: () => tile.classList.remove("is-drop-target"),
      drop: (event) => {
        event.preventDefault();
        tile.classList.remove("is-drop-target");
        const sourceId = Number(event.dataTransfer?.getData("text/plain"));
        if (!sourceId || sourceId === bay.id) return;
        const source = bays.find((candidate) => candidate.id === sourceId);
        if (source) openSwapDialog({ bay: source, bays, onDone: refresh });
      },
    },
  });

  tile.append(
    el("div", { className: "bay__head" }, [
      el("span", { className: "bay__id", textContent: label }),
      el("span", { className: "bay__tier", textContent: bay.tier.charAt(0).toUpperCase(), attrs: { title: `${bay.tier} bay` } }),
    ]),
    el("span", {
      className: bay.occupied ? "bay__plate" : "bay__plate bay__plate--vacant",
      textContent: bay.occupied ? plateDisplay(bay.vehicle) : "Vacant",
    }),
    el("div", { className: "bay__meta" }, [
      bay.occupied && bay.occupied_for_minutes !== null
        ? el("span", { className: "bay__duration", textContent: duration(bay.occupied_for_minutes) })
        : "",
      bay.reserved && !bay.occupied
        ? el("span", { className: "bay__duration", textContent: "reserved" })
        : "",
      tag
        ? el("span", {
            className: `bay__tag ${tag === "Alert" ? "bay__tag--alert" : "bay__tag--vip"}`,
            textContent: tag,
          })
        : "",
    ]),
    el("div", { className: "bay__actions" }, [
      bay.occupied
        ? el("button", {
            className: "bay__action",
            attrs: { type: "button", "aria-label": `Move vehicle from ${label}` },
            textContent: "Move",
            on: {
              click: (event) => {
                event.stopPropagation();
                openSwapDialog({ bay, bays, onDone: refresh });
              },
            },
          })
        : el("button", {
            className: "bay__action",
            attrs: { type: "button", "aria-label": `Assign a plate to ${label}` },
            textContent: "Assign",
            on: {
              click: (event) => {
                event.stopPropagation();
                openOverrideDialog({ mode: "bay", bay, action: "assign", onDone: refresh });
              },
            },
          }),
      bay.occupied
        ? el("button", {
            className: "bay__action",
            attrs: { type: "button", "aria-label": `Release ${label}` },
            textContent: "Release",
            on: {
              click: async (event) => {
                event.stopPropagation();
                const { ensureAttendant } = await import("../components/attendant-prompt.js");
                const attendant = await ensureAttendant();
                if (!attendant) return;
                try {
                  await api.overrideBay(bay.id, {
                    action: "release",
                    attendant_id: attendant,
                    reason: "Manual Entry",
                    notes: "Released from the bay grid",
                  });
                  const { toast } = await import("../components/toast.js");
                  toast(`Bay ${label} released.`, { hint: "Audited" });
                  void refresh();
                } catch (error) {
                  const { toast } = await import("../components/toast.js");
                  toast(error instanceof Error ? error.message : "Could not release.", {
                    type: "error",
                  });
                }
              },
            },
          })
        : "",
      el("button", {
        className: "bay__action",
        attrs: { type: "button", "aria-label": `Inspect ${label}` },
        textContent: "Inspect",
        on: {
          click: (event) => {
            event.stopPropagation();
            openInspector({ bay, bays, onChanged: refresh });
          },
        },
      }),
      el("button", {
        className: "bay__action",
        attrs: { type: "button", "aria-label": `Override plate in ${label}` },
        textContent: "Plate",
        on: {
          click: (event) => {
            event.stopPropagation();
            openOverrideDialog({
              mode: "bay",
              bay,
              action: bay.occupied ? "reassign" : "assign",
              onDone: refresh,
            });
          },
        },
      }),
    ]),
  );

  return tile;
}

function select(bay) {
  selected = bay.id;
  document.querySelectorAll(".bay").forEach((node) => node.classList.remove("is-selected"));
  const node = document.querySelector(`.bay[data-bay="${bay.id}"]`);
  if (node) node.classList.add("is-selected");
  openInspector({ bay, bays, onChanged: refresh });
}

function renderGrid(list = bays) {
  if (!ui.grid) return;
  clear(ui.grid);
  tiles = list.map((bay) => String(bay.id));

  for (const bay of list) ui.grid.append(tileFor(bay));

  if (!list.length) {
    ui.grid.append(
      el("p", { className: "state__body", textContent: "No bays match that search." }),
    );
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
    { label: "Occupancy", value: total ? Math.round((occupied / total) * 100) : 0, unit: "%", detail: `${occupied} of ${total} bays`, tone: "accent" },
    { label: "Available", value: Math.max(0, total - occupied - reserved), detail: reserved ? `${reserved} held by reservations` : "no holds" },
    { label: "Longest dwell", value: longest ? duration(longest) : "—", detail: "across occupied bays" },
    { label: "Alerts", value: alerts, detail: alerts ? "plates tagged Alert in the lot" : "none in the lot", tone: alerts ? "accent" : "default" },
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

/** @returns {Promise<void>} */
export async function refresh() {
  if (loading) return;
  loading = true;

  try {
    const [lotData, slotData] = await Promise.all([api.lot(), api.slots()]);
    lot = lotData;
    bays = slotData;

    const brandMeta = document.getElementById("brandMeta");
    if (brandMeta) brandMeta.textContent = `${lot.name} · ${lot.total_slots} bays`;

    const availNode = document.getElementById("navAvailCount");
    if (availNode) {
      const free = bays.filter((bay) => !bay.occupied).length;
      availNode.textContent = String(free);
    }

    renderGrid();
    renderKpis();
    if (ui.note) ui.note.textContent = summaryLine();

    checkAlerts();
    closeGateLoop();
  } catch (error) {
    if (ui.grid) {
      clear(ui.grid);
      ui.grid.append(
        errorState({
          title: "Bay telemetry unavailable",
          body: error instanceof Error ? error.message : "Unknown error",
          onRetry: refresh,
        }),
      );
    }
  } finally {
    loading = false;
  }
}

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
 * gate event and every 30 s, so this must be idempotent: without dedupe the
 * panel stacks banners and replays the siren indefinitely.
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

  if (!alertBanner.isConnected && ui.grid) ui.grid.before(alertBanner);
}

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

/** @param {any} _ctx */
export function mount(_ctx) {
  ui.grid = document.getElementById("bayGrid");
  ui.note = document.getElementById("bayNote");
  ui.kpis = document.getElementById("overviewKpis");
  ui.bar = document.querySelector(".hub__bar");

  if (ui.grid) {
    clear(ui.grid);
    ui.grid.append(skeletonRows(6));
  }

  if (ui.bar && !document.getElementById("baySearch")) {
    ui.bar.append(searchField("Filter bays by plate or number"));
  }

  const legend = document.getElementById("tierLegend");
  if (legend) {
    legend.replaceChildren(
      ...["large", "medium", "small"].map((tier) =>
        el("span", { className: "legend__item" }, [
          el("span", { className: `legend__swatch legend__swatch--${tier}` }),
          tier,
        ]),
      ),
    );
  }

  live.subscribe((message) => {
    if (message.type === "status") return;
    // Any gate event can change occupancy; a bay move changes two tiles.
    window.clearTimeout(refreshTimer);
    refreshTimer = window.setTimeout(() => void refresh(), 120);
  });

  closeGateLoop();
  void refresh();
}

/** @type {number} */
let refreshTimer = 0;

/** Focus the plate filter (bound to "/"). */
export function focusSearch() {
  const input = /** @type {HTMLInputElement|null} */ (document.getElementById("baySearch"));
  if (input) {
    input.focus();
    input.select();
    return true;
  }
  return false;
}

/** Inspect bay number N (bound to 1–9). @param {number} index */
export function inspectBay(index) {
  const bay = bays.find((candidate) => candidate.id === index);
  if (bay) select(bay);
  return Boolean(bay);
}

/** 'M' on the selected bay. */
export function moveSelected() {
  const bay = bays.find((candidate) => candidate.id === selected);
  if (!bay || !bay.occupied) {
    if (ui.note) ui.note.textContent = "Select an occupied bay first (click a tile or press 1–9).";
    return false;
  }
  openSwapDialog({ bay, bays, onDone: refresh });
  return true;
}

/** Called by the shell whenever the view is shown. */
export function activate() {
  return refresh();
}

export function currentBays() {
  return bays;
}
