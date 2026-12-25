/**
 * ParkPulse — LotMap
 *
 * Draws one zone's floor plan from the server's geometry: two facing rows with a
 * drive lane, a perimeter ring with a turnaround, or a modular grid. Bays are
 * real buttons — an attendant with only a phone parks and releases cars here.
 *
 * Vacant  : warm slate, dashed bay outline, mono bay number, tier chip
 * Occupied: deep ink, white plate, dwell badge, tier chip
 * Reserved: amber hatch, hold countdown
 */

import { el, emptyState } from "../dom.js";
import { plateDisplay } from "../format.js";

/** @param {number} minutes */
function dwell(minutes) {
  if (typeof minutes !== "number" || !Number.isFinite(minutes)) return "";
  if (minutes < 60) return `${Math.round(minutes)}m`;
  const hours = Math.floor(minutes / 60);
  const rest = Math.round(minutes % 60);
  return rest === 0 ? `${hours}h` : `${hours}h ${String(rest).padStart(2, "0")}m`;
}

const TIER_TEXT = { large: "L", medium: "M", small: "S", ev: "EV" };

/**
 * @param {{plan: any, bays: any[], haystack?: string}} layout
 * @param {{onBay: (bay: any) => void, onEmptyAction?: () => void}} handlers
 */
export function renderLotMap(layout, handlers) {
  const plan = layout.plan || {};
  const bays = layout.bays || [];
  const grid = plan.grid || { rows: 1, cols: 1 };
  const needle = (layout.haystack || "").trim().toUpperCase().replace(/\s+/g, "");

  if (!bays.length) {
    return emptyState({
      title: "No bays in this zone",
      body: "Add bays in Zones & setup, or load the demo lot.",
      action: { label: "Open setup", onClick: () => { window.location.href = "/setup"; } },
    });
  }

  const board = el("div", {
    className: "plan__grid",
    attrs: {
      role: "group",
      "aria-label": `${bays.length} bays`,
      style: `--cols:${grid.cols || 1};--rows:${grid.rows || 1}`,
    },
  });

  const laneRows = new Map((plan.lanes || []).map((lane) => [lane.row, lane]));

  for (const [row, lane] of laneRows) {
    board.append(
      el(
        "div",
        {
          className: `plan__lane plan__lane--arrow-${lane.arrow || "right"}`,
          attrs: {
            "aria-hidden": "true",
            style: `grid-row:${row + 1};grid-column:1/-1`,
          },
        },
        [
          el("span", { className: "plan__lane-label", textContent: lane.label || "Drive lane" }),
          el("span", { className: "plan__lane-arrow", textContent: lane.arrow === "left" ? "◄" : "►" }),
        ],
      ),
    );
  }

  if (plan.turnaround && plan.turnaround.span) {
    board.append(
      el("div", {
        className: "plan__turnaround",
        attrs: {
          "aria-hidden": "true",
          style: `grid-row:${plan.turnaround.row + 1};grid-column:${plan.turnaround.col + 1} / span ${plan.turnaround.span}`,
        },
        textContent: "Turnaround",
      }),
    );
  }

  for (const bay of bays) {
    const matches =
      !needle ||
      String(bay.label).toUpperCase().includes(needle) ||
      String(bay.vehicle || "").toUpperCase().replace(/\s+/g, "").includes(needle);
    board.append(bayButton(bay, handlers, matches));
  }

  const [entry, exitGate] = plan.gates || [];
  const leftGate = entry || { label: "ENTRY" };
  const rightGate =
    exitGate && exitGate.side === "right" ? exitGate : plan.gate_type === "separate" ? { label: "EXIT" } : null;

  const planNode = el(
    "div",
    {
      className: `plan plan--${plan.layout_type || "dual_row"}`,
      dataset: { layout: plan.layout_type || "dual_row", gates: plan.gate_type || "combined" },
    },
    [
      el("div", { className: "plan__gates plan__gates--left" }, [
        el("span", {
          className: "plan__gate plan__gate--entry",
          textContent: leftGate.label || "ENTRY",
        }),
        el("span", { className: "plan__gate-arrow", textContent: "→", attrs: { "aria-hidden": "true" } }),
      ]),
      board,
      el(
        "div",
        { className: "plan__gates plan__gates--right" },
        rightGate
          ? [
              el("span", { className: "plan__gate-arrow", textContent: "→", attrs: { "aria-hidden": "true" } }),
              el("span", {
                className: "plan__gate plan__gate--exit",
                textContent: rightGate.label || "EXIT",
              }),
            ]
          : [el("span", { className: "plan__gate plan__gate--both", textContent: "↔" })],
      ),
    ],
  );

  return planNode;
}

/**
 * @param {any} bay
 * @param {{onBay: (bay: any) => void}} handlers
 * @param {boolean} matches
 */
function bayButton(bay, handlers, matches) {
  const status = bay.status || (bay.occupied ? "occupied" : bay.reserved ? "reserved" : "vacant");
  const tier = TIER_TEXT[bay.tier] || String(bay.tier || "").charAt(0).toUpperCase();

  const meta = [];
  if (status === "occupied" && typeof bay.occupied_for_minutes === "number") {
    meta.push(el("span", { className: "bay__dwell", textContent: dwell(bay.occupied_for_minutes) }));
  }
  if (status === "reserved") {
    const from = bay.reservation?.entry_time || "";
    meta.push(
      el("span", {
        className: "bay__hold",
        textContent: from ? `held ${from}` : "held",
      }),
    );
  }
  if (bay.watchlist_tag) {
    meta.push(
      el("span", {
        className: `bay__tag ${bay.watchlist_tag === "Alert" ? "bay__tag--alert" : "bay__tag--vip"}`,
        textContent: bay.watchlist_tag,
      }),
    );
  }

  const body =
    status === "occupied"
      ? el("span", { className: "bay__plate", textContent: plateDisplay(bay.vehicle) })
      : el("span", {
          className: "bay__plate bay__plate--state",
          textContent: status === "reserved" ? "Held" : "Vacant",
        });

  const label =
    status === "occupied"
      ? `Bay ${bay.label}, occupied by ${plateDisplay(bay.vehicle)}. Open actions.`
      : status === "reserved"
        ? `Bay ${bay.label}, reserved. Open actions.`
        : `Bay ${bay.label}, vacant. Park a car here.`;

  return el(
    "button",
    {
      className: [
        "bay",
        `bay--${status}`,
        `bay--tier-${bay.tier}`,
        matches ? "" : "is-dimmed",
        bay.watchlist_tag === "Alert" ? "bay--alert" : "",
      ]
        .filter(Boolean)
        .join(" "),
      dataset: { bay: String(bay.bay_id), label: bay.label, status },
      attrs: {
        type: "button",
        "aria-label": label,
        style: `grid-row:${bay.row + 1};grid-column:${bay.col + 1}`,
        title: label,
      },
      on: { click: () => handlers.onBay(bay) },
    },
    [
      el("span", { className: "bay__head" }, [
        el("span", { className: "bay__id", textContent: bay.label }),
        el("span", { className: "bay__tier", textContent: tier, attrs: { title: `${bay.tier} bay` } }),
      ]),
      body,
      el("span", { className: "bay__meta" }, meta),
    ],
  );
}

