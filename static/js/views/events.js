/**
 * ParkPulse — gate review queue
 *
 * Reads the gate could not commit on its own: confidence below 70%, or a
 * failed decode. Two honest actions — approve the plate the camera saw, or
 * correct it. Both hit the audit log.
 */

import { el, clear, errorState, emptyState } from "../dom.js";
import { api, ApiError } from "../api.js";
import { live } from "../live.js";
import { openOverrideDialog } from "../components/override-dialog.js";
import { confidencePill } from "../components/event-feed.js";
import { ensureAttendant } from "../components/attendant-prompt.js";
import { toast } from "../components/toast.js";
import { audio } from "../components/audio.js";
import { clockOf, plateDisplay, stampLabel } from "../format.js";

let filter = "review";
let loading = false;

function queue() {
  return document.getElementById("eventsQueue");
}

function countNode() {
  return document.getElementById("queueCount");
}

function bindFilter() {
  const buttons = Array.from(document.querySelectorAll("[data-filter]"));
  for (const button of buttons) {
    button.addEventListener("click", () => {
      filter = /** @type {HTMLElement} */ (button).dataset.filter === "all" ? "all" : "review";
      buttons.forEach((node) => {
        const active = node === button;
        node.classList.toggle("is-active", active);
        node.setAttribute("aria-pressed", active ? "true" : "false");
      });
      void refresh();
    });
  }
}

/** @param {any} event */
function row(event) {
  const plate = event.plate_normalized || event.plate_raw || "";
  const decision = event.decision || "—";

  const approve = el("button", {
    className: "btn btn--accent btn--sm",
    attrs: { type: "button", "aria-label": `Approve plate for event ${event.id}` },
    textContent: "Approve",
    on: {
      click: async () => {
        const attendant = await ensureAttendant();
        if (!attendant) return;
        approve.disabled = true;
        approve.setAttribute("aria-busy", "true");
        try {
          const result = await api.approveEvent(event.id, { attendant_id: attendant });
          audio.blip();
          toast(result.message, {
            hint: result.allocated ? "Bay allocated" : "Audit entry written",
          });
          await refresh();
          document.dispatchEvent(new CustomEvent("parkpulse:refresh"));
        } catch (error) {
          audio.alert();
          toast(error instanceof ApiError ? error.message : "Could not approve.", {
            type: "error",
          });
          approve.disabled = false;
          approve.removeAttribute("aria-busy");
        }
      },
    },
  });

  if (!plate || decision === "Failed") approve.disabled = true;

  return el("article", {
    className: `triage-row${decision === "Failed" ? " triage-row--failed" : ""}`,
    dataset: { id: String(event.id) },
  }, [
    el("time", {
      className: "triage-row__time",
      textContent: clockOf(event.created_at),
      attrs: { datetime: event.created_at, title: stampLabel(event.created_at) },
    }),
    el("span", {
      className: `chip chip--${event.phase === "exit" ? "exit" : "entry"}`,
      textContent: event.phase === "exit" ? "OUT" : "IN",
    }),
    el("span", {
      className: `triage-row__plate${event.plate_normalized ? "" : " triage-row__plate--raw"}`,
      textContent: plate ? plateDisplay(plate) : "no plate read",
    }),
    confidencePill(event.confidence),
    el("span", {
      className: `badge event-row__decision event-row__decision--${String(decision).toLowerCase()}`,
      textContent: decision,
    }),
    el("span", {
      className: "triage-row__bay",
      textContent: event.slot_number ? `P${String(event.slot_number).padStart(2, "0")}` : "—",
    }),
    el("div", { className: "triage-row__actions" }, [
      approve,
      el("button", {
        className: "btn btn--outline btn--sm",
        attrs: { type: "button" },
        textContent: "Override",
        on: {
          click: () =>
            openOverrideDialog({
              mode: "event",
              event,
              onDone: () => {
                void refresh();
                document.dispatchEvent(new CustomEvent("parkpulse:refresh"));
              },
            }),
        },
      }),
    ]),
  ]);
}

/** @returns {Promise<void>} */
export async function refresh() {
  const host = queue();
  if (!host || loading) return;
  loading = true;

  try {
    const payload = await api.events({
      review_only: filter === "review",
      limit: 50,
      sort: "id",
      dir: "desc",
    });

    const events = payload.events || [];
    const total = typeof payload.total === "number" ? payload.total : events.length;

    const counter = countNode();
    if (counter) {
      counter.textContent = `${total} ${filter === "review" ? "waiting" : "events"}`;
    }

    const reviewNode = document.getElementById("navReviewCount");
    if (reviewNode) {
      if (filter === "review") reviewNode.textContent = String(total);
    }

    clear(host);

    if (!events.length) {
      host.append(
        emptyState({
          title: filter === "review" ? "Queue is clear" : "No gate events yet",
          body:
            filter === "review"
              ? "Every recent read cleared the 70% threshold. Nice."
              : "Scans will land here as soon as the gate sees a vehicle.",
        }),
      );
      return;
    }

    for (const event of events) host.append(row(event));
  } catch (error) {
    clear(host);
    host.append(
      errorState({
        title: "Couldn't load the review queue",
        body: error instanceof Error ? error.message : "Unknown error",
        onRetry: refresh,
      }),
    );
  } finally {
    loading = false;
  }
}

/** @param {any} _ctx */
export function mount(_ctx) {
  bindFilter();
  live.subscribe((message) => {
    if (message.type !== "event") return;
    if (document.body.dataset.view !== "events") return;
    window.clearTimeout(timer);
    timer = window.setTimeout(() => void refresh(), 200);
  });
}

let timer = 0;

export function activate() {
  return refresh();
}

export { filter as currentFilter };
