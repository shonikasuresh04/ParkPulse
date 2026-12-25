/**
 * ParkPulse — Quick-action bay swap
 *
 * Moves a parked vehicle from one bay to another without cancelling and
 * re-booking it. The server is the authority on tier compatibility; this sheet
 * only previews which bays are plausible and disables the rest.
 */

import { el, clear } from "../dom.js";
import { api, ApiError } from "../api.js";
import { openDialog, closeDialog } from "./dialog.js";
import { ensureAttendant } from "./attendant-prompt.js";
import { toast } from "./toast.js";
import { plateDisplay } from "../format.js";

const TIER_RANK = { small: 1, medium: 2, large: 3 };

/** @type {HTMLDialogElement|null} */
let dialog = null;

function build() {
  const list = el("div", { className: "swap-grid", attrs: { role: "group", "aria-label": "Destination bays" } });
  const error = el("p", { className: "field__error", attrs: { role: "alert" } });
  error.hidden = true;

  const form = el("form", { className: "override__form", attrs: { novalidate: "" } }, [
    el("div", { className: "override__head" }, [
      el("p", { className: "eyebrow", id: "swapKicker", textContent: "Move vehicle" }),
      el("h2", { className: "override__title", textContent: "Choose a destination bay" }),
      el("p", { className: "override__context", id: "swapContext" }),
    ]),
    list,
    error,
    el("footer", { className: "override__actions" }, [
      el("button", {
        className: "btn btn--outline",
        attrs: { type: "button" },
        textContent: "Cancel",
        on: { click: () => closeDialog(dialog) },
      }),
    ]),
  ]);

  const node = /** @type {HTMLDialogElement} */ (
    el("dialog", { className: "sheet", attrs: { id: "swapDialog", "aria-labelledby": "swapTitle" } }, [form])
  );

  node.addEventListener("click", (event) => {
    if (event.target === node) closeDialog(node);
  });

  document.body.append(node);
  return node;
}

/**
 * @param {{
 *   bay: {id: number, tier: string, occupied: boolean, vehicle?: string, vehicle_type?: string},
 *   bays: Array<{id: number, tier: string, occupied: boolean, vehicle: string}>,
 *   onDone?: () => void
 * }} options
 */
export async function openSwapDialog(options) {
  const { bay, bays, onDone } = options;
  if (!dialog) dialog = build();
  if (!dialog) return;

  const list = /** @type {HTMLElement} */ (dialog.querySelector(".swap-grid"));
  const error = /** @type {HTMLElement} */ (dialog.querySelector(".field__error"));
  const kicker = /** @type {HTMLElement} */ (dialog.querySelector("#swapKicker"));
  const contextLine = /** @type {HTMLElement} */ (dialog.querySelector("#swapContext"));

  error.hidden = true;
  kicker.textContent = `Bay P${String(bay.id).padStart(2, "0")} → ?`;
  contextLine.textContent = [
    bay.vehicle ? plateDisplay(bay.vehicle) : "No vehicle",
    bay.tier ? `${bay.tier} bay` : "",
  ].filter(Boolean).join(" · ");

  const required = bay.vehicle_type === "suv" || bay.vehicle_type === "truck" || bay.vehicle_type === "bus"
    ? "large"
    : bay.vehicle_type === "sedan"
      ? "medium"
      : "small";

  clear(list);

  for (const candidate of bays) {
    if (candidate.id === bay.id) continue;

    const tooSmall = TIER_RANK[candidate.tier] < TIER_RANK[required];
    const blocked = candidate.occupied || tooSmall;

    const button = el("button", {
      className: "swap-bay",
      attrs: {
        type: "button",
        disabled: blocked ? "" : undefined,
        title: candidate.occupied
          ? `P${String(candidate.id).padStart(2, "0")} is occupied`
          : tooSmall
            ? `A ${candidate.tier} bay cannot take a ${bay.vehicle_type || "vehicle"}`
            : `Move to P${String(candidate.id).padStart(2, "0")}`,
      },
      textContent: `P${String(candidate.id).padStart(2, "0")}`,
    });

    button.addEventListener("click", async () => {
      const attendant = await ensureAttendant();
      if (!attendant) return;

      button.classList.add("is-chosen");
      Array.from(list.children).forEach((node) => {
        if (node !== button) /** @type {HTMLButtonElement} */ (node).disabled = true;
      });

      try {
        const result = await api.moveBay(bay.id, {
          target_slot: candidate.id,
          attendant_id: attendant,
        });
        toast(result.message, { hint: `Audit #${result.audit_id}` });
        closeDialog(dialog);
        if (onDone) onDone();
      } catch (failure) {
        button.classList.remove("is-chosen");
        Array.from(list.children).forEach((node) => {
          /** @type {HTMLButtonElement} */ (node).disabled = false;
        });
        error.textContent =
          failure instanceof ApiError ? failure.message : "Could not move the vehicle.";
        error.hidden = false;
      }
    });

    list.append(button);
  }

  openDialog(dialog, { focus: /** @type {HTMLElement} */ (list.firstElementChild) });
}
