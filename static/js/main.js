/**
 * ParkPulse — console shell
 *
 * Owns routing, the live indicator, the command palette and the global
 * keyboard map. Views own their own data; nothing here re-renders a view's
 * internals.
 *
 * Keyboard: 1–9 inspect · S scan · M move · / search · ⌘K palette · Esc close
 */

import { live } from "./live.js";
import { api } from "./api.js";
import { audio } from "./components/audio.js";
import { closeDialog } from "./components/dialog.js";
import { createCommandPalette } from "./components/command-palette.js";
import { openHandover } from "./components/handover-dialog.js";
import { openOverrideDialog } from "./components/override-dialog.js";
import { openScanDialog } from "./components/scan-dialog.js";
import { toast } from "./components/toast.js";
import * as analyticsView from "./views/analytics.js";
import * as eventsView from "./views/events.js";
import * as hardwareView from "./views/hardware.js";
import * as historyView from "./views/history.js";
import * as overviewView from "./views/overview.js";
import * as setupView from "./views/setup.js";

/** @typedef {'dashboard'|'events'|'history'|'analytics'} ViewName */

const ROUTES = {
  dashboard: { path: "/", title: "Overview", view: overviewView },
  events: { path: "/events", title: "Gate review", view: eventsView },
  history: { path: "/history", title: "Ledger", view: historyView },
  analytics: { path: "/analytics", title: "Analytics", view: analyticsView },
  setup: { path: "/setup", title: "Set up the lot", view: setupView },
  hardware: { path: "/hardware", title: "Hardware hub", view: hardwareView },
};

/** @type {ViewName} */
let currentView = "dashboard";
/** @type {string[]} */
let recentPlates = [];
/** @type {number} */
let paletteTimer = 0;

/* --- Routing ---------------------------------------------------------- */

/** @returns {ViewName} */
function routeFromLocation() {
  const path = window.location.pathname.replace(/\/+$/, "") || "/";
  const hash = window.location.hash.replace("#", "");
  if (hash && hash in ROUTES) return /** @type {ViewName} */ (hash);
  const match = Object.entries(ROUTES).find(([, route]) => route.path === path);
  return match ? /** @type {ViewName} */ (match[0]) : "dashboard";
}

/** @param {ViewName} name @param {{push?: boolean, focus?: boolean}} [options] */
function showView(name, options = {}) {
  const { push = true, focus = false } = options;
  const route = ROUTES[name] ? name : "dashboard";
  const config = ROUTES[route];

  currentView = route;

  // Scoped to .view: body also carries data-view, and a bare [data-view]
  // selector would hide the entire document.
  document.querySelectorAll(".view[data-view]").forEach((section) => {
    if (section instanceof HTMLElement) {
      section.hidden = section.dataset.view !== route;
    }
  });

  document.querySelectorAll(".nav__link").forEach((link) => {
    if (link.getAttribute("data-nav") === route) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });

  const crumb = document.getElementById("crumbView");
  if (crumb) crumb.textContent = config.title;

  document.title = `${config.title} · ParkPulse`;
  document.body.dataset.view = route;

  if (push && window.location.pathname !== config.path) {
    window.history.pushState({ view: route }, "", config.path);
  }

  if (typeof config.view.activate === "function") {
    void config.view.activate();
  }

  if (focus) {
    const heading = document.querySelector(`.view[data-view="${route}"] h1`);
    if (heading instanceof HTMLElement) {
      heading.setAttribute("tabindex", "-1");
      heading.focus({ preventScroll: true });
    }
  }
}

/* --- Chrome ----------------------------------------------------------- */

function startClock() {
  const time = document.getElementById("clockTime");
  const zone = document.getElementById("clockZone");

  if (zone) {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    zone.textContent = (tz.split("/").pop() || "LOCAL").replace(/_/g, " ").toUpperCase();
  }

  const tick = () => {
    if (!time) return;
    time.textContent = new Date().toLocaleTimeString("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  };

  tick();
  window.setInterval(tick, 1000);
}

function renderLiveState() {
  const indicator = document.getElementById("liveIndicator");
  const pulse = document.getElementById("railPulse");
  const pulseText = document.getElementById("railPulseText");
  const label = live.label();

  if (indicator) {
    indicator.textContent = label;
    indicator.dataset.state = live.state;
  }
  if (pulse) pulse.dataset.state = live.state === "push" ? "live" : live.state === "offline" ? "error" : "idle";
  if (pulseText) pulseText.textContent = label;
}

function wireAudioToggle() {
  const button = document.getElementById("audioToggle");
  if (!button) return;

  const sync = () => {
    button.setAttribute("aria-pressed", audio.muted ? "true" : "false");
    button.setAttribute("aria-label", audio.muted ? "Unmute interface sounds" : "Mute interface sounds");
    button.setAttribute(
      "title",
      audio.muted ? "Sound off" : "Sound on",
    );
    button.classList.toggle("is-muted", audio.muted);
  };

  button.addEventListener("click", () => {
    audio.toggle();
    sync();
    if (!audio.muted) audio.tick();
  });

  sync();
}

/* --- Command palette -------------------------------------------------- */

function bayCommands() {
  return overviewView.currentBays().map((bay) => ({
    id: `bay-${bay.id}`,
    label: `Inspect ${bay.label || `P${String(bay.id).padStart(2, "0")}`}`,
    group: bay.occupied ? "Bay · occupied" : "Bay · vacant",
    hint: bay.occupied ? bay.vehicle : bay.tier,
    keywords: `${bay.id} ${bay.vehicle} plate bay ${bay.tier}`,
    run: () => {
      showView("dashboard", { push: true });
      overviewView.inspectBay(bay.id);
    },
  }));
}

function plateCommands() {
  return recentPlates.map((plate) => ({
    id: `plate-${plate}`,
    label: plate,
    group: "Plate",
    hint: "Search ledger",
    keywords: `plate ${plate}`,
    run: () => {
      showView("history", { push: true });
      window.requestAnimationFrame(() => {
        const input = document.getElementById("historySearch");
        if (input instanceof HTMLInputElement) {
          input.value = plate;
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.focus();
        }
      });
    },
  }));
}

function actionCommands() {
  return [
    {
      id: "nav-overview",
      label: "Go to Overview",
      group: "Navigate",
      hint: "g o",
      keywords: "hub bays dashboard home",
      run: () => showView("dashboard", { push: true }),
    },
    {
      id: "nav-events",
      label: "Go to Gate review",
      group: "Navigate",
      hint: "g e",
      keywords: "triage review confidence",
      run: () => showView("events", { push: true }),
    },
    {
      id: "nav-history",
      label: "Go to Ledger",
      group: "Navigate",
      hint: "g h",
      keywords: "history table csv",
      run: () => showView("history", { push: true }),
    },
    {
      id: "nav-analytics",
      label: "Go to Analytics",
      group: "Navigate",
      hint: "g a",
      keywords: "charts dwell turnover peak",
      run: () => showView("analytics", { push: true }),
    },
    {
      id: "scan",
      label: "Scan a gate frame",
      group: "Gate",
      hint: "S",
      keywords: "camera entry exit photo",
      run: () => openScanDialog(),
    },
    {
      id: "handover",
      label: "Generate shift handover",
      group: "Shift",
      keywords: "print report summary",
      run: () => void openHandover(),
    },
    {
      id: "simulate-clean",
      label: "Dev: simulate clean read (98%)",
      group: "Simulator",
      keywords: "mock gate test",
      run: () => void simulate("clean"),
    },
    {
      id: "simulate-borderline",
      label: "Dev: simulate borderline read (58%)",
      group: "Simulator",
      keywords: "mock gate low confidence",
      run: () => void simulate("borderline"),
    },
    {
      id: "simulate-failed",
      label: "Dev: simulate failed read",
      group: "Simulator",
      keywords: "mock ocr error",
      run: () => void simulate("failed"),
    },
    {
      id: "simulate-multi",
      label: "Dev: simulate multi-car conflict",
      group: "Simulator",
      keywords: "mock multiple vehicles",
      run: () => void simulate("multi"),
    },
    {
      id: "density",
      label: "Toggle compact density",
      group: "View",
      keywords: "spacing rows table feed",
      run: () => {
        const next = document.body.dataset.density === "compact" ? "comfortable" : "compact";
        document.body.dataset.density = next;
        toast(`Density: ${next}`, { hint: "Rows tighten immediately" });
      },
    },
    {
      id: "sound",
      label: audio.muted ? "Unmute interface sounds" : "Mute interface sounds",
      group: "View",
      keywords: "audio beep",
      run: () => {
        audio.toggle();
        wireAudioToggle();
      },
    },
    {
      id: "maintenance",
      label: "Prune old records & vacuum",
      group: "Maintenance",
      keywords: "retention cleanup sqlite",
      run: () => void maintenance(),
    },
    {
      id: "override-last",
      label: "Override the newest low-confidence read",
      group: "Gate",
      keywords: "correct plate",
      run: () => void overrideNewest(),
    },
  ];
}

async function simulate(scenario) {
  try {
    const payload = await api.simulate(scenario);
    if (scenario === "failed") audio.alert();
    else audio.blip();
    toast(payload.message, { hint: `event #${payload.event.id}` });
    document.dispatchEvent(new CustomEvent("parkpulse:refresh"));
  } catch (error) {
    toast(error instanceof Error ? error.message : "Simulation failed.", { type: "error" });
  }
}

async function maintenance() {
  try {
    const result = await api.maintenance();
    toast(result.message, {
      hint: `${result.removed_scan_events} events · ${result.removed_history} history rows`,
    });
  } catch (error) {
    toast(error instanceof Error ? error.message : "Maintenance failed.", { type: "error" });
  }
}

async function overrideNewest() {
  try {
    const payload = await api.events({ review_only: true, limit: 1 });
    const event = payload.events?.[0];
    if (!event) {
      toast("Nothing is waiting for review.", { hint: "Queue is clear" });
      return;
    }
    openOverrideDialog({ mode: "event", event, onDone: refreshActive });
  } catch (error) {
    toast(error instanceof Error ? error.message : "Could not load the queue.", { type: "error" });
  }
}

const palette = createCommandPalette({
  placeholder: "Search plates, bays, or actions…",
  commands: () => [...plateCommands(), ...bayCommands(), ...actionCommands()],
});

/* --- Refresh wiring --------------------------------------------------- */

function refreshActive() {
  const config = ROUTES[currentView];
  if (typeof config.view.activate === "function") void config.view.activate();
}

async function loadRecentPlates() {
  try {
    const payload = await api.events({ limit: 20 });
    const plates = new Set();
    for (const event of payload.events || []) {
      const plate = event.plate_normalized || event.plate_raw;
      if (plate) plates.add(plate);
    }
    recentPlates = Array.from(plates);
  } catch {
    recentPlates = [];
  }
}

/* --- Keyboard --------------------------------------------------------- */

function isTyping(target) {
  return (
    target instanceof HTMLElement &&
    (target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT" ||
      target.isContentEditable)
  );
}

function wireKeyboard() {
  document.addEventListener("keydown", (event) => {
    const keyboard = /** @type {KeyboardEvent} */ (event);
    if (keyboard.metaKey || keyboard.ctrlKey || keyboard.altKey) return;

    // An open sheet owns the keyboard. Shortcuts must not fire behind it and
    // replace an in-progress correction; Escape is the only way out.
    const modal = document.querySelector('dialog[open], [aria-modal="true"], .modal--open');
    if (modal && keyboard.key !== "Escape") return;

    if (keyboard.key === "Escape") {
      document.querySelectorAll("dialog[open]").forEach((dialog) => {
        if (dialog instanceof HTMLDialogElement) closeDialog(dialog);
      });
      return;
    }

    if (isTyping(keyboard.target)) return;

    const key = keyboard.key.toLowerCase();

    if (currentView === "dashboard" && /^[1-9]$/.test(key)) {
      keyboard.preventDefault();
      overviewView.inspectBay(Number(key));
      return;
    }

    if (key === "n") {
      keyboard.preventDefault();
      if (currentView !== "dashboard") showView("dashboard", { push: true });
      overviewView.openManualEntry();
      return;
    }

    if (key === "s") {
      keyboard.preventDefault();
      openScanDialog();
      return;
    }

    if (key === "m") {
      keyboard.preventDefault();
      if (currentView !== "dashboard") showView("dashboard", { push: true });
      overviewView.moveSelected();
      return;
    }

    if (key === "/") {
      keyboard.preventDefault();
      const focused =
        currentView === "history" ? historyView.focusSearch() : overviewView.focusSearch();
      if (!focused) palette.open();
      return;
    }

    if (key === "?") {
      keyboard.preventDefault();
      palette.open();
      return;
    }

    if (key === "h" && keyboard.shiftKey) {
      keyboard.preventDefault();
      void openHandover();
    }
  });
}

/* --- Boot ------------------------------------------------------------- */

function wireChrome() {
  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;

    const link = target.closest("a[data-nav]");
    if (!(link instanceof HTMLAnchorElement)) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (typeof event.button === "number" && event.button !== 0) return;

    event.preventDefault();
    const name = link.getAttribute("data-nav");
    if (!name) return;
    showView(/** @type {ViewName} */ (name), { push: true, focus: true });
  });

  window.addEventListener("popstate", () => showView(routeFromLocation(), { push: false }));

  document.getElementById("scanBtn")?.addEventListener("click", () => openScanDialog());
  document.getElementById("handoverBtn")?.addEventListener("click", () => void openHandover());
  document.getElementById("paletteBtn")?.addEventListener("click", () => palette.open());

  document.addEventListener("parkpulse:refresh", () => {
    refreshActive();
    void loadRecentPlates();
  });

  live.subscribe((message) => {
    if (message.type === "status") {
      renderLiveState();
      return;
    }

    if (message.type === "event") {
      void loadRecentPlates();
      if (document.body.dataset.view !== "dashboard" && document.body.dataset.view !== "events") {
        // Views that are not on screen stay cheap: refresh on the next visit.
        return;
      }
    }
  });
}

function init() {
  overviewView.mount({ showView, openScanDialog });
  eventsView.mount({ showView });
  historyView.mount({ showView });
  analyticsView.mount({ showView });
  setupView.mount({ showView });
  hardwareView.mount({ showView });

  wireChrome();
  wireKeyboard();
  wireAudioToggle();
  startClock();

  showView(routeFromLocation(), { push: false });
  renderLiveState();

  live.start();
  void loadRecentPlates();

  // Periodic honesty check: if the stream dies silently, these keep the
  // console from drifting, and the indicator tells the operator which it is.
  window.setInterval(() => {
    if (document.hidden) return;
    refreshActive();
  }, 30_000);

  paletteTimer = window.setInterval(() => {
    if (!document.hidden) void loadRecentPlates();
  }, 45_000);

  Object.defineProperty(window, "parkpulse", {
    value: { live, audio, refresh: refreshActive, showView },
    enumerable: false,
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init, { once: true });
} else {
  init();
}
