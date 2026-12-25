/**
 * ParkPulse — lot map
 * The floor plan is the product: one physical bay, one button. Rows are split
 * by the driving lane, and nodes are keyed by bay id so a refresh never steals
 * focus or replays the entrance animation.
 */

import { clear, el, icon } from "../dom.js";
import { plate, relativeDateLabel, timeLabel, windowLabel } from "../format.js";

const PER_ROW = 6;

/**
 * @param {HTMLElement|null} root
 * @param {{
 *   onActivate: (id: number) => void,
 *   selectionMode?: 'radio'|'none',
 *   groupLabel?: string
 * }} options
 */
export function createLotMap(root, options) {
  const { onActivate, selectionMode = "radio" } = options;

  /** @type {Map<number, {node: HTMLButtonElement, signature: string}>} */
  const nodes = new Map();
  let structureKey = "";

  /** @param {import('../api.js').Slot[]} bays */
  function ensureStructure(bays) {
    if (!root) return;

    // Skeleton / error placeholders live inside the grid; rebuilding after
    // they are cleared has to be forced, so treat an empty grid as unbuilt.
    if (!root.firstElementChild) structureKey = "";

    const key = `${bays.length}:${bays.map((bay) => bay.id).join(",")}`;
    if (structureKey === key) return;

    clear(root);
    nodes.clear();

    const rows = [];
    for (let index = 0; index < bays.length; index += PER_ROW) {
      rows.push(bays.slice(index, index + PER_ROW));
    }

    rows.forEach((row, index) => {
      if (index > 0) root.append(buildLane());
      const rowNode = el("div", { className: "lot__row" });
      for (const bay of row) {
        const node = buildBay(bay.id);
        nodes.set(bay.id, { node, signature: "" });
        rowNode.append(node);
      }
      root.append(rowNode);
    });

    structureKey = key;
  }

  function buildLane() {
    return el("div", { className: "lot__lane", attrs: { "aria-hidden": "true" } }, [
      el("span", { className: "lot__gate" }, [
        icon("M1.5 8h10M8.5 4.5 12 8l-3.5 3.5"),
        "In",
      ]),
      el("span", { className: "lot__lane-line" }),
      el("span", { className: "lot__gate" }, [
        "Out",
        icon("M14.5 8h-10M7.5 4.5 4 8l3.5 3.5"),
      ]),
    ]);
  }

  /** @param {number} id */
  function buildBay(id) {
    return el(
      "button",
      {
        className: "bay",
        attrs: {
          type: "button",
          "data-bay": id,
          ...(selectionMode === "radio"
            ? { "aria-pressed": "false" }
            : { "aria-haspopup": "dialog" }),
        },
        on: { click: () => onActivate(id) },
      },
      [
        el("span", { className: "bay__id" }),
        el("span", { className: "bay__state" }),
        el("span", { className: "bay__plate" }),
        el("span", { className: "bay__meta" }),
      ],
    );
  }

  /**
   * @param {import('../api.js').Slot[]} bays
   * @param {{selectedBay: number, pendingBays: Set<number>, filter: string}} view
   */
  function update(bays, view) {
    if (!root) return;
    ensureStructure(bays);

    const { selectedBay, pendingBays, filter } = view;

    for (const bay of bays) {
      const entry = nodes.get(bay.id);
      if (!entry) continue;

      const isPending = pendingBays.has(bay.id);
      const visualState = isPending
        ? "pending"
        : bay.occupied
          ? "occupied"
          : bay.reservation
            ? "reserved"
            : "available";

      const dimmed = filter !== "all" && filter !== visualState;
      const signature = [
        visualState,
        bay.vehicle,
        bay.source,
        bay.reservation?.entry_time ?? "",
        bay.reservation?.exit_time ?? "",
        bay.reservation?.reservation_date ?? "",
        selectedBay === bay.id ? "sel" : "",
        dimmed ? "dim" : "",
      ].join("|");

      if (entry.signature === signature) continue;
      entry.signature = signature;

      const node = entry.node;
      node.className = `bay bay--${visualState}${dimmed ? " bay--dimmed" : ""}`;

      if (selectionMode === "radio") {
        node.setAttribute("aria-pressed", selectedBay === bay.id ? "true" : "false");
      }

      const label = `P${String(bay.id).padStart(2, "0")}`;
      const stateText = stateLabel(visualState);

      node.querySelector(".bay__id").textContent = label;
      node.querySelector(".bay__state").textContent = stateText;
      node.querySelector(".bay__plate").textContent = bay.occupied
        ? plate(bay.vehicle)
        : "";
      node.querySelector(".bay__meta").textContent = metaLine(bay, visualState);

      node.setAttribute("aria-label", ariaLabel(bay, stateText));
    }
  }

  return { update };
}

/** @param {string} state */
function stateLabel(state) {
  switch (state) {
    case "occupied":
      return "Occupied";
    case "reserved":
      return "Reserved";
    case "pending":
      return "Working…";
    default:
      return "Open";
  }
}

/**
 * @param {import('../api.js').Slot} bay
 * @param {string} state
 */
function metaLine(bay, state) {
  const reservation = bay.reservation;

  if (state === "occupied") {
    const source = bay.source.startsWith("Active") ? "Held" : "Booked";
    const hold = reservation
      ? windowLabel(reservation.entry_time, reservation.exit_time)
      : "";
    return hold ? `${source} · ${hold}` : source;
  }

  if (state === "reserved" && reservation) {
    const day = relativeDateLabel(reservation.reservation_date);
    const window = `${timeLabel(reservation.entry_time)}–${timeLabel(reservation.exit_time)}`;
    return `${day.toLowerCase()} · ${window}`;
  }

  return "Ready";
}

/**
 * @param {import('../api.js').Slot} bay
 * @param {string} stateText
 */
function ariaLabel(bay, stateText) {
  const label = `Bay P${String(bay.id).padStart(2, "0")}`;
  if (bay.occupied) return `${label}, ${stateText}, vehicle ${plate(bay.vehicle)}`;
  if (bay.reservation) {
    const { reservation_date: date, entry_time: entry, exit_time: exit } = bay.reservation;
    return `${label}, open, reserved ${relativeDateLabel(date)} from ${timeLabel(entry)} to ${timeLabel(exit)}`;
  }
  return `${label}, ${stateText}`;
}
