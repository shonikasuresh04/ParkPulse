/**
 * ParkPulse — application shell
 * Owns the router, the clock, polling and the global keyboard shortcuts.
 * Views stay dumb: they mount once, then re-render from the store snapshot.
 */

import { refreshBayDialog, wireBayDialog } from "./components/bay-dialog.js";
import { closeDialog, wireDialogDismissal } from "./components/dialog.js";
import { wireReleaseDialog } from "./components/release-dialog.js";
import { openScanDialog, refreshScanDialog, wireScanDialog } from "./components/scan-dialog.js";
import {
  openReserveDialog,
  refreshReserveDialog,
  wireReserveDialog,
} from "./components/reserve-dialog.js";
import { sinceLabel } from "./format.js";
import {
  bootstrap,
  loadPrediction,
  notify,
  refreshLive,
  state,
  subscribe,
} from "./store.js";
import * as analyticsView from "./views/analytics.js";
import * as historyView from "./views/history.js";
import * as overviewView from "./views/overview.js";
import * as parkingView from "./views/parking.js";

const POLL_INTERVAL = 15_000;
const FORECAST_INTERVAL = 60_000;

/** @typedef {'dashboard'|'parking'|'analytics'|'history'} ViewName */

const ROUTES = {
  dashboard: { path: "/", title: "Overview", view: overviewView },
  parking: { path: "/parking", title: "Lot monitor", view: parkingView },
  analytics: { path: "/analytics", title: "Analytics", view: analyticsView },
  history: { path: "/history", title: "History", view: historyView },
};

/** @type {ViewName} */
let currentView = "dashboard";
/** @type {number|null} */
let refreshTimer = null;

/* --- Routing ---------------------------------------------------------- */

/** @returns {ViewName} */
function routeFromLocation() {
  const path = window.location.pathname.replace(/\/+$/, "") || "/";
  const hash = window.location.hash.replace("#", "");

  if (hash && hash in ROUTES) return /** @type {ViewName} */ (hash);

  const match = Object.entries(ROUTES).find(([, route]) => route.path === path);
  return match ? /** @type {ViewName} */ (match[0]) : "dashboard";
}

/**
 * @param {ViewName} name
 * @param {{push?: boolean, focus?: boolean}} [options]
 */
function showView(name, options = {}) {
  const { push = true, focus = false } = options;
  const route = ROUTES[name] ? name : "dashboard";
  const config = ROUTES[route];

  currentView = route;

  // Scoped to .view on purpose: body also carries data-view for styling hooks,
  // and a bare [data-view] query would hide the whole document.
  document.querySelectorAll(".view[data-view]").forEach((section) => {
    if (section instanceof HTMLElement) {
      section.hidden = section.dataset.view !== route;
    }
  });

  document.querySelectorAll(".nav__link").forEach((link) => {
    if (link.getAttribute("data-nav") === route) {
      link.setAttribute("aria-current", "page");
    } else {
      link.removeAttribute("aria-current");
    }
  });

  const crumb = document.getElementById("crumbView");
  if (crumb) crumb.textContent = config.title;

  document.title = `${config.title} · ParkPulse`;
  document.body.dataset.view = route;

  if (push && window.location.pathname !== config.path) {
    window.history.pushState({ view: route }, "", config.path);
  }

  if (focus) {
    const heading = /** @type {HTMLElement|null} */ (
      document.querySelector(`.view[data-view="${route}"] h1`)
    );
    if (heading) {
      heading.setAttribute("tabindex", "-1");
      heading.focus({ preventScroll: true });
    }
  }

  config.view.render(state);
  renderSyncIndicators();
}

/* --- Chrome: clock + sync state --------------------------------------- */

function startClock() {
  const time = document.getElementById("clockTime");
  const zone = document.getElementById("clockZone");

  if (zone) {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    zone.textContent = (tz.split("/").pop() || "LOCAL").replace(/_/g, " ").toUpperCase();
  }

  const tick = () => {
    if (time) {
      time.textContent = new Date().toLocaleTimeString("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      });
    }
    renderSyncIndicators();
  };

  tick();
  window.setInterval(tick, 1000);
}

export function renderSyncIndicators() {
  const busy = state.baysStatus === "loading" && !state.bays.length;
  const isError = state.syncStatus === "error";
  const isLive = state.syncStatus === "live";

  const mode = isError ? "error" : isLive ? "live" : "idle";

  for (const id of ["railPulse", "syncPulse", "lotPulse", "monitorPulse"]) {
    const node = document.getElementById(id);
    if (node) node.dataset.state = mode;
  }

  setLabel("railPulseText", isError ? "Offline" : busy ? "Connecting" : "Live");
  setLabel(
    "syncText",
    isError ? "Sync failed" : busy ? "Connecting" : `Live · ${sinceLabel(state.lastSync)}`,
  );
  setLabel("lotPulseText", isError ? "Sync failed" : `Synced ${sinceLabel(state.lastSync)}`);
  setLabel("monitorPulseText", isError ? "Sync failed" : `Synced ${sinceLabel(state.lastSync)}`);
}

/** @param {string} id @param {string} text */
function setLabel(id, text) {
  const node = document.getElementById(id);
  if (node && node.textContent !== text) node.textContent = text;
}

/* --- Polling ---------------------------------------------------------- */

function startPolling() {
  if (refreshTimer !== null) window.clearInterval(refreshTimer);

  refreshTimer = window.setInterval(() => {
    if (document.hidden) return;
    void refreshLive();
  }, POLL_INTERVAL);

  window.setInterval(() => {
    if (document.hidden) return;
    void loadPrediction();
  }, FORECAST_INTERVAL);

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void refreshLive();
  });
}

/* --- Wiring ----------------------------------------------------------- */

function wireChrome() {
  wireDialogDismissal();
  wireBayDialog();
  wireReleaseDialog();
  wireReserveDialog();
  wireScanDialog();

  // Client-side routing for every [data-nav] link.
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

    closeOpenSheets();
    showView(/** @type {ViewName} */ (name), { push: true, focus: true });
  });

  window.addEventListener("popstate", () => {
    showView(routeFromLocation(), { push: false });
  });

  document.getElementById("assignCta")?.addEventListener("click", () => {
    showView("dashboard", { push: true });
    overviewView.focusQuickForm();
  });

  document.getElementById("reserveCta")?.addEventListener("click", () => {
    openReserveDialog();
  });

  for (const id of ["scanCta", "scanOpen"]) {
    document.getElementById(id)?.addEventListener("click", () => {
      openScanDialog();
    });
  }

  document.getElementById("refreshBtn")?.addEventListener("click", (event) => {
    const button = event.currentTarget;
    if (!(button instanceof HTMLButtonElement) || button.getAttribute("aria-busy") === "true") {
      return;
    }

    button.setAttribute("aria-busy", "true");
    void refreshLive().finally(() => {
      window.setTimeout(() => button.removeAttribute("aria-busy"), 320);
    });
  });

  // Keyboard: R refreshes, / jumps to the ledger search.
  document.addEventListener("keydown", (event) => {
    const target = event.target;
    const typing =
      target instanceof HTMLElement &&
      (target.tagName === "INPUT" ||
        target.tagName === "SELECT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable);

    if (typing || event.metaKey || event.ctrlKey || event.altKey) return;

    if (event.key === "r" || event.key === "R") {
      event.preventDefault();
      void refreshLive();
      return;
    }

    if (event.key === "/") {
      event.preventDefault();
      showView("history", { push: true });
      window.requestAnimationFrame(() => {
        const search = document.getElementById("historySearch");
        if (search instanceof HTMLInputElement) search.focus();
      });
    }
  });
}

function closeOpenSheets() {
  document.querySelectorAll("dialog[open]").forEach((dialog) => {
    if (dialog instanceof HTMLDialogElement) closeDialog(dialog);
  });
}

/* --- Boot ------------------------------------------------------------- */

function renderAll() {
  overviewView.render(state);
  parkingView.render(state);
  analyticsView.render(state);
  historyView.render(state);

  refreshBayDialog();
  refreshReserveDialog();
  refreshScanDialog();
  renderSyncIndicators();
}

function init() {
  overviewView.mount();
  parkingView.mount();
  analyticsView.mount();
  historyView.mount();

  wireChrome();
  subscribe(renderAll);

  showView(routeFromLocation(), { push: false });
  renderAll();

  void bootstrap();
  startClock();
  startPolling();

  // Expose a tiny debug handle instead of polluting the window with callbacks.
  Object.defineProperty(window, "parkpulse", {
    value: { state, refresh: refreshLive, notify },
    enumerable: false,
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init, { once: true });
} else {
  init();
}
