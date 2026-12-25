/**
 * ParkPulse — bay inspector
 *
 * One bay, its facts, and every action an attendant can legally take on it.
 * Watchlist tagging lives here too: the tag changes how the plate is treated
 * at the gate, so it is an audited write, never a local flag.
 */

import { el, clear } from "../dom.js";
import { api, ApiError } from "../api.js";
import { openDialog, closeDialog } from "./dialog.js";
import { ensureAttendant } from "./attendant-prompt.js";
import { openOverrideDialog } from "./override-dialog.js";
import { openSwapDialog } from "./swap-dialog.js";
import { toast } from "./toast.js";
import { plateDisplay, stampLabel } from "../format.js";
import { audio } from "./audio.js";

const TAGS = ["VIP", "Staff", "Contractor", "Alert"];

/** @type {HTMLDialogElement|null} */
let dialog = null;

/** @param {number|null|undefined} minutes */
function duration(minutes) {
  if (typeof minutes !== "number" || !Number.isFinite(minutes)) return "—";
  if (minutes < 60) return `${Math.round(minutes)}m`;
  const hours = Math.floor(minutes / 60);
  const rest = Math.round(minutes % 60);
  return rest === 0 ? `${hours}h` : `${hours}h ${String(rest).padStart(2, "0")}m`;
}

function build() {
  const facts = el("dl", { className: "bay-facts", id: "inspectorFacts" });
  const actions = el("div", { className: "sheet-actions", id: "inspectorActions" });
  const watch = el("div", { className: "watch-tags", id: "inspectorWatch" });
  const error = el("p", { className: "field__error", attrs: { role: "alert" } });
  error.hidden = true;

  const sheet = el("div", { className: "override__form" }, [
    el("header", { className: "override__head" }, [
      el("p", { className: "eyebrow", id: "inspectorKicker", textContent: "Bay" }),
      el("h2", { className: "override__title", id: "inspectorTitle", textContent: "Bay P01" }),
      el("p", { className: "override__context", id: "inspectorContext" }),
    ]),
    facts,
    el("div", { className: "field" }, [
      el("span", { className: "field__label", textContent: "Actions" }),
      actions,
    ]),
    el("div", { className: "field" }, [
      el("span", { className: "field__label" }, ["Watchlist ", el("span", { textContent: "audited" })]),
      watch,
    ]),
    error,
    el("footer", { className: "override__actions" }, [
      el("button", {
        className: "btn btn--outline",
        attrs: { type: "button" },
        textContent: "Close",
        on: { click: () => closeDialog(dialog) },
      }),
    ]),
  ]);

  const node = /** @type {HTMLDialogElement} */ (
    el("dialog", { className: "sheet", attrs: { id: "inspectorDialog", "aria-labelledby": "inspectorTitle" } }, [sheet])
  );

  node.addEventListener("click", (event) => {
    if (event.target === node) closeDialog(node);
  });

  document.body.append(node);
  return node;
}

/** @param {string} message */
function showError(message) {
  if (!dialog) return;
  const error = /** @type {HTMLElement} */ (dialog.querySelector(".field__error"));
  error.textContent = message;
  error.hidden = false;
  audio.alert();
}

/**
 * @param {{
 *   bay: any,
 *   bays: any[],
 *   onChanged?: () => void
 * }} options
 */
export function openInspector(options) {
  const { bay, bays, onChanged } = options;
  if (!dialog) dialog = build();
  if (!dialog) return;

  const facts = /** @type {HTMLElement} */ (dialog.querySelector("#inspectorFacts"));
  const actions = /** @type {HTMLElement} */ (dialog.querySelector("#inspectorActions"));
  const watch = /** @type {HTMLElement} */ (dialog.querySelector("#inspectorWatch"));
  const error = /** @type {HTMLElement} */ (dialog.querySelector(".field__error"));
  const kicker = /** @type {HTMLElement} */ (dialog.querySelector("#inspectorKicker"));
  const title = /** @type {HTMLElement} */ (dialog.querySelector("#inspectorTitle"));
  const contextLine = /** @type {HTMLElement} */ (dialog.querySelector("#inspectorContext"));

  error.hidden = true;
  kicker.textContent = `${bay.tier} bay`;
  title.textContent = `Bay ${bay.label || `P${String(bay.id).padStart(2, "0")}`}`;
  contextLine.textContent = bay.occupied
    ? `${plateDisplay(bay.vehicle)} · ${bay.source || "occupied"}`
    : bay.reserved
      ? "Held by a reservation"
      : "Vacant";

  clear(facts);
  facts.append(
    el("div", {}, [el("dt", { textContent: "State" }), el("dd", { textContent: bay.occupied ? "Occupied" : bay.reserved ? "Reserved" : "Vacant" })]),
    el("div", {}, [el("dt", { textContent: "Tier" }), el("dd", { textContent: bay.tier })]),
    el("div", {}, [el("dt", { textContent: "Plate" }), el("dd", { textContent: bay.vehicle ? plateDisplay(bay.vehicle) : "—" })]),
    el("div", {}, [el("dt", { textContent: "Class" }), el("dd", { textContent: bay.vehicle_type || "—" })]),
    el("div", {}, [el("dt", { textContent: "Dwell" }), el("dd", { textContent: duration(bay.occupied_for_minutes) })]),
    el("div", {}, [el("dt", { textContent: "Since" }), el("dd", { textContent: bay.booking_time ? stampLabel(bay.booking_time) : "—" })]),
    el("div", {}, [el("dt", { textContent: "Watchlist" }), el("dd", { textContent: bay.watchlist_tag || "—" })]),
  );

  clear(actions);

  const act = async (fn) => {
    try {
      await fn();
      closeDialog(dialog);
      if (onChanged) onChanged();
    } catch (failure) {
      showError(failure instanceof ApiError ? failure.message : "That action failed.");
    }
  };

  if (bay.occupied) {
    actions.append(
      el("button", {
        className: "btn btn--outline btn--sm",
        attrs: { type: "button" },
        textContent: "Release bay",
        on: {
          click: async () => {
            const attendant = await ensureAttendant();
            if (!attendant) return;
            await act(() =>
              api.overrideBay(bay.id, {
                action: "release",
                attendant_id: attendant,
                reason: "Manual Entry",
                notes: "Released from inspector",
              }),
            );
            toast(`Bay P${String(bay.id).padStart(2, "0")} released.`, { hint: "Audited" });
          },
        },
      }),
      el("button", {
        className: "btn btn--outline btn--sm",
        attrs: { type: "button" },
        textContent: "Override plate",
        on: {
          click: () => {
            closeDialog(dialog);
            openOverrideDialog({
              mode: "bay",
              bay,
              action: "reassign",
              onDone: onChanged,
            });
          },
        },
      }),
      el("button", {
        className: "btn btn--accent btn--sm",
        attrs: { type: "button" },
        textContent: "Move bay",
        on: {
          click: () => {
            closeDialog(dialog);
            openSwapDialog({ bay, bays: bays || [], onDone: onChanged });
          },
        },
      }),
    );
  } else {
    actions.append(
      el("button", {
        className: "btn btn--accent btn--sm",
        attrs: { type: "button" },
        textContent: "Assign plate",
        on: {
          click: () => {
            closeDialog(dialog);
            openOverrideDialog({ mode: "bay", bay, action: "assign", onDone: onChanged });
          },
        },
      }),
      el("button", {
        className: "btn btn--outline btn--sm",
        attrs: { type: "button" },
        textContent: "Override plate",
        on: {
          click: () => {
            closeDialog(dialog);
            openOverrideDialog({ mode: "bay", bay, action: "assign", onDone: onChanged });
          },
        },
      }),
    );
  }

  clear(watch);

  if (!bay.vehicle) {
    watch.append(el("p", { className: "field__hint", textContent: "No plate to tag in this bay." }));
  } else {
    for (const tag of TAGS) {
      watch.append(
        el("button", {
          className: `btn btn--ghost btn--sm${bay.watchlist_tag === tag ? " is-active" : ""}`,
          attrs: { type: "button", "aria-pressed": bay.watchlist_tag === tag ? "true" : "false" },
          textContent: tag,
          on: {
            click: async () => {
              const attendant = await ensureAttendant();
              if (!attendant) return;
              await act(() =>
                api.tagPlate({
                  plate: bay.vehicle,
                  tag,
                  attendant_id: attendant,
                  note: `Tagged from bay inspector`,
                }),
              );
              if (tag === "Alert") audio.alert();
              toast(`${plateDisplay(bay.vehicle)} tagged ${tag}.`, { hint: "Watchlist" });
            },
          },
        }),
      );
    }

    if (bay.watchlist_tag) {
      watch.append(
        el("button", {
          className: "btn btn--quiet-danger btn--sm",
          attrs: { type: "button" },
          textContent: "Clear tag",
          on: {
            click: async () => {
              const attendant = await ensureAttendant();
              if (!attendant) return;
              await act(() => api.untagPlate(bay.vehicle, attendant));
              toast(`${plateDisplay(bay.vehicle)} removed from the watchlist.`);
            },
          },
        }),
      );
    }
  }

  openDialog(dialog, { focus: /** @type {HTMLElement} */ (actions.firstElementChild) });
}
