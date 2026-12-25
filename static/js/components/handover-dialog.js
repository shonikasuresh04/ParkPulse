/**
 * ParkPulse — shift handover
 *
 * The outgoing attendant's summary: what the gate saw, what was auto-allocated,
 * what a human had to correct, and what the lot looks like right now. Printable
 * via the browser's own dialog (see the print stylesheet in views.css).
 */

import { el, clear, errorState } from "../dom.js";
import { api } from "../api.js";
import { openDialog, closeDialog } from "./dialog.js";
import { stampLabel } from "../format.js";

/** @type {HTMLDialogElement|null} */
let dialog = null;

/** @param {string} label @param {string|number} value @param {string} [unit] */
function stat(label, value, unit = "") {
  return el("div", { className: "handover__stat" }, [
    el("dt", { textContent: label }),
    el("dd", {}, [
      el("span", { textContent: String(value) }),
      unit ? el("span", { className: "kpi__unit", textContent: unit }) : "",
    ]),
  ]);
}

function build() {
  const body = el("div", { className: "handover", id: "handoverBody" }, [
    el("p", { className: "state__body", textContent: "Building the handover…" }),
  ]);

  const sheet = el("div", { className: "handover" }, [
    el("header", { className: "handover__head" }, [
      el("p", { className: "eyebrow", textContent: "Shift handover" }),
      el("h2", { textContent: "What the next attendant needs to know" }),
      el("p", { className: "handover__foot", id: "handoverStamp" }),
    ]),
    body,
    el("footer", { className: "handover__actions" }, [
      el("button", {
        className: "btn btn--outline",
        attrs: { type: "button" },
        textContent: "Close",
        on: { click: () => closeDialog(dialog) },
      }),
      el("button", {
        className: "btn btn--accent",
        attrs: { type: "button" },
        textContent: "Print / Save PDF",
        on: { click: () => window.print() },
      }),
    ]),
  ]);

  const node = /** @type {HTMLDialogElement} */ (
    el("dialog", { className: "sheet", attrs: { id: "handoverDialog", "aria-labelledby": "handoverTitle" } }, [sheet])
  );

  node.addEventListener("click", (event) => {
    if (event.target === node) closeDialog(node);
  });

  document.body.append(node);
  return node;
}

/** @returns {Promise<void>} */
export async function openHandover() {
  if (!dialog) dialog = build();
  if (!dialog) return;

  const body = /** @type {HTMLElement} */ (dialog.querySelector("#handoverBody"));
  const stamp = /** @type {HTMLElement} */ (dialog.querySelector("#handoverStamp"));
  openDialog(dialog);

  clear(body);
  body.append(el("p", { className: "state__body", textContent: "Building the handover…" }));

  try {
    const data = await api.handover();

    const dwell = data.median_dwell_minutes;
    const dwellText = dwell === null || dwell === undefined
      ? "—"
      : dwell < 60
        ? `${Math.round(dwell)}m`
        : `${Math.floor(dwell / 60)}h ${String(Math.round(dwell % 60)).padStart(2, "0")}m`;

    stamp.textContent = [
      `${data.lot.name} · ${data.lot.total_slots} bays`,
      `window ${data.window_hours} h`,
      `generated ${stampLabel(data.generated_at)}`,
      `local ${data.generated_at_local}`,
    ].join(" · ");

    body.replaceChildren(
      el("dl", { className: "handover__grid" }, [
        stat("Gate scans", data.scans),
        stat("Auto-allocated", data.allocated),
        stat("Released", data.freed),
        stat("Failed reads", data.failed),
        stat("Overrides", data.overridden),
        stat("Audited edits", data.overrides),
        stat("Median dwell", dwellText),
        stat("Occupied now", `${data.occupied_now}/${data.lot.total_slots}`),
        stat("Available now", data.available_now),
        stat("Alerts on watchlist", data.alerts_on_watchlist),
      ]),
      el("p", {
        className: "handover__foot",
        textContent:
          "Low-confidence reads are routed to Gate review. Overrides are written to the audit log with the attendant ID.",
      }),
    );
  } catch (error) {
    body.replaceChildren(
      errorState({
        title: "Couldn't build the handover",
        body: error instanceof Error ? error.message : "Unknown error",
        onRetry: () => void openHandover(),
      }),
    );
  }
}
