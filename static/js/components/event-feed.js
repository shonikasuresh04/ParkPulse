/**
 * ParkPulse — EventFeed
 *
 * The gate stream. New reads arrive from the live transport and are prepended
 * to the top of a fixed-height list: rows never resize, so the panel around
 * the feed does not move while events pour in. If the operator has scrolled
 * away from the top, new arrivals are buffered behind a "N new" button instead
 * of yanking the viewport.
 */

import { el, clear, emptyState, errorState } from "../dom.js";
import { api } from "../api.js";
import { live } from "../live.js";
import { plateDisplay, clockOf, sinceLabel } from "../format.js";

const MAX_ROWS = 40;

/** @param {number|null|undefined} confidence */
export function confidencePill(confidence) {
  const value = typeof confidence === "number" ? confidence : null;

  if (value === null) {
    return el("span", {
      className: "pill pill--void",
      textContent: "no read",
      attrs: { title: "No number plate was read" },
    });
  }

  const tone = value >= 0.85 ? "good" : value >= 0.5 ? "warn" : "bad";
  const percent = Math.round(value * 100);

  return el("span", {
    className: `pill pill--${tone}`,
    textContent: `${percent}%`,
    attrs: {
      title:
        tone === "good"
          ? `High confidence read (${percent}%)`
          : tone === "warn"
            ? `Needs a glance (${percent}%)`
            : `Low confidence — verify before trusting (${percent}%)`,
    },
  });
}

/**
 * @param {any} event
 * @param {{onOverride?: (event: any) => void, onSelect?: (event: any) => void}} handlers
 */
function eventRow(event, handlers) {
  const phase = event.phase === "exit" ? "exit" : "entry";

  const main = el("button", {
    className: "event-row__main",
    attrs: { type: "button", "aria-label": `Event ${event.id}, ${phase}` },
    on: { click: () => handlers.onSelect && handlers.onSelect(event) },
  }, [
    el("time", {
      className: "event-row__time",
      textContent: clockOf(event.created_at),
      attrs: { datetime: event.created_at, title: event.created_at_local || event.created_at },
    }),
    el("span", {
      className: `chip chip--${phase}`,
      textContent: phase === "exit" ? "OUT" : "IN",
    }),
    el("span", {
      className: "event-row__plate",
      textContent: plateDisplay(event.plate_normalized || event.plate_raw || ""),
    }),
    confidencePill(event.confidence),
    el("span", {
      className: `badge event-row__decision event-row__decision--${String(event.decision).toLowerCase()}`,
      textContent: event.decision || "—",
    }),
    el("span", {
      className: "event-row__bay",
      textContent: event.slot_number ? `P${String(event.slot_number).padStart(2, "0")}` : "—",
    }),
  ]);

  const actions = [];

  if (event.needs_review || event.decision === "Failed") {
    actions.push(
      el("button", {
        className: "btn btn--ghost btn--sm event-row__override",
        textContent: "Override",
        attrs: {
          type: "button",
          "aria-label": `Override plate for event ${event.id}`,
        },
        on: { click: () => handlers.onOverride && handlers.onOverride(event) },
      }),
    );
  }

  const row = el("li", {
    className: `event-row${event.needs_review ? " event-row--review" : ""}`,
    dataset: { id: String(event.id), decision: String(event.decision || "") },
  }, [main, ...actions]);

  return row;
}

/**
 * @param {{
 *   title?: string, limit?: number, predicate?: (event: any) => boolean,
 *   onOverride?: (event: any) => void, onSelect?: (event: any) => void,
 *   emptyTitle?: string, emptyBody?: string
 * }} [options]
 */
export function createEventFeed(options = {}) {
  const {
    title = "Gate stream",
    limit = MAX_ROWS,
    predicate = () => true,
    onOverride,
    onSelect,
    emptyTitle = "No gate events yet",
    emptyBody = "Scans will appear here the moment a vehicle reaches the camera.",
  } = options;

  const count = el("span", { className: "event-feed__count", textContent: "—" });
  const freshness = el("span", { className: "event-feed__freshness" });

  const newButton = el("button", {
    className: "btn btn--outline btn--sm event-feed__new",
    attrs: { type: "button", hidden: true },
    on: {
      click: () => {
        flushBuffer();
        stage.scrollTop = 0;
      },
    },
  });

  const liveDot = el("span", { className: "live-dot", textContent: "Live" });

  const head = el("header", { className: "event-feed__head" }, [
    el("div", { className: "event-feed__heading" }, [
      el("p", { className: "eyebrow", textContent: title }),
      el("div", { className: "event-feed__meta" }, [count, freshness]),
    ]),
    liveDot,
  ]);

  const list = el("ol", { className: "event-feed__list", attrs: { role: "list" } });
  const stage = el("div", { className: "event-feed__stage" }, [list]);
  const announcer = el("p", {
    className: "sr-only",
    attrs: { "aria-live": "polite", role: "status" },
  });

  const root = el("section", { className: "event-feed" }, [head, newButton, stage, announcer]);

  /** @type {any[]} */
  let buffer = [];
  let rendered = 0;
  let loading = true;
  let failure = null;

  function updateCount() {
    count.textContent = rendered === 1 ? "1 event" : `${rendered} events`;
  }

  function updateFreshness() {
    freshness.textContent = live.lastEventAt
      ? `Last ${sinceLabel(live.lastEventAt)}`
      : "No gate reads yet — manual entry still works";
  }

  function atTop() {
    // `.event-feed__stage` is the scroll container (overflow-y: auto in
    // console.css); the <ol> inside it never scrolls. Reading the list's
    // scrollTop made this guard permanently true, so buffering never engaged.
    return stage.scrollTop <= 8;
  }

  function insert(event) {
    const row = eventRow(event, { onOverride, onSelect });
    const pinned = stage.scrollTop;
    list.prepend(row);

    // Belt and braces: if a row is ever inserted above a scrolled viewport,
    // restore the offset so the operator's row stays put.
    if (pinned > 0) stage.scrollTop = pinned + row.offsetHeight;

    rendered += 1;

    while (list.children.length > limit) {
      list.lastElementChild?.remove();
      rendered -= 1;
    }

    updateCount();
    updateFreshness();
  }

  function flushBuffer() {
    if (!buffer.length) return;
    const pending = buffer;
    buffer = [];
    newButton.hidden = true;
    newButton.textContent = "";
    // insert() prepends, so replaying in arrival order leaves the newest on top.
    for (const event of pending) insert(event);
  }

  function accept(event) {
    if (!event || !predicate(event)) return;
    const existing = list.querySelector(`[data-id="${event.id}"]`);
    if (existing) return;

    if (atTop()) {
      insert(event);
    } else {
      buffer.push(event);
      newButton.hidden = false;
      newButton.textContent = `${buffer.length} new ${buffer.length === 1 ? "event" : "events"}`;
    }
  }

  async function load() {
    loading = true;
    failure = null;
    stage.replaceChildren(el("div", { className: "event-feed__loading" }, [
      el("span", { className: "skeleton skeleton--line" }),
      el("span", { className: "skeleton skeleton--line" }),
      el("span", { className: "skeleton skeleton--line" }),
    ]));

    try {
      const payload = await api.events({ limit });
      const events = (payload.events || []).filter(predicate);

      clear(list);
      rendered = 0;
      buffer = [];
      newButton.hidden = true;

      if (!events.length) {
        stage.replaceChildren(emptyState({ title: emptyTitle, body: emptyBody }));
        count.textContent = "0 events";
        return;
      }

      stage.replaceChildren(list);

      // Newest first, so prepending in reverse keeps ids descending.
      for (const event of [...events].reverse()) insert(event);
    } catch (error) {
      failure = /** @type {Error} */ (error);
      stage.replaceChildren(
        errorState({
          title: "Gate stream unavailable",
          body: failure.message,
          onRetry: load,
        }),
      );
    } finally {
      loading = false;
      updateFreshness();
    }
  }

  const unsubscribe = live.subscribe((message) => {
    if (message.type === "event") {
      accept(message.event);
      return;
    }
    if (message.type === "status") {
      liveDot.dataset.state = message.state;
      liveDot.textContent = message.state === "push" ? "Live (Push)"
        : message.state === "polling" ? "Live (Polling)"
        : message.state === "connecting" ? "Connecting" : "Offline";
    }
  });

  // Keep "last seen" honest without a timer per row.
  const ticker = window.setInterval(updateFreshness, 5000);

  load();

  return {
    element: root,
    refresh: load,
    destroy() {
      unsubscribe();
      window.clearInterval(ticker);
    },
  };
}
