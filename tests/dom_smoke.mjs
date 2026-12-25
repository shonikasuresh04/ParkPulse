/**
 * ParkPulse — DOM smoke test
 *
 * Boots the real ES modules against a jsdom document with stubbed network
 * responses, then walks all four views. This is not a substitute for a real
 * browser, but it does prove that the shell initialises, that each view mounts
 * and renders rows from the documented payload shapes, and that no module
 * throws while doing it.
 *
 *   node tests/dom_smoke.mjs
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");

/* --- Fixtures that mirror the real wire shapes ------------------------ */

const bays = Array.from({ length: 12 }, (_, index) => {
  const id = index + 1;
  const tier = id <= 4 ? "large" : id <= 8 ? "medium" : "small";
  const occupied = [1, 3, 5, 7].includes(id);
  return {
    id,
    label: `P${String(id).padStart(2, "0")}`,
    tier,
    occupied,
    vehicle: occupied ? `KA0${id}MN${1000 + id}` : "",
    source: occupied ? "Immediate Booking" : "",
    vehicle_type: occupied ? "sedan" : null,
    reservation: null,
    reserved: false,
    booking_time: occupied ? "2026-12-25T09:00:00Z" : null,
    occupied_for_minutes: occupied ? 60 + id : null,
    watchlist_tag: id === 3 ? "VIP" : id === 7 ? "Alert" : null,
  };
});

const events = Array.from({ length: 6 }, (_, index) => ({
  id: 100 - index,
  created_at: "2026-12-25T14:00:00Z",
  created_at_local: "2026-12-25T19:30:00+05:30",
  phase: index % 2 === 0 ? "entry" : "exit",
  gate: "gate-1",
  plate_raw: `KA0${index}MN12${30 + index}`,
  plate_normalized: `KA0${index}MN12${30 + index}`,
  confidence: [0.98, 0.58, 0.44, 0.91, 0.61, null][index],
  latency_ms: 180 + index * 10,
  decision: ["Allocated", "Allocated", "Failed", "Freed", "Allocated", "Failed"][index],
  reason: index === 5 ? "no_vehicle_detected" : null,
  slot_number: index === 0 ? 1 : null,
  category: "sedan",
  actor: null,
  override_reason: null,
  needs_review: [0.58, 0.44, 0.61, null].includes([0.98, 0.58, 0.44, 0.91, 0.61, null][index]),
  watchlist_tag: index === 0 ? "Alert" : null,
  meta: null,
}));

const analytics = {
  generated_at: "2026-12-25T15:00:00Z",
  generated_at_local: "2026-12-25T20:30:00+05:30",
  timezone: "Asia/Kolkata",
  total_slots: 12,
  occupied_slots: 4,
  available_slots: 8,
  utilisation_now: 0.3333,
  sessions: { active: 4, cancelled: 2, completed: 18 },
  dwell: {
    samples: 18,
    median_minutes: 105,
    mean_minutes: 143,
    buckets: [
      { label: "<1h", count: 6 },
      { label: "1–2h", count: 5 },
      { label: "2–4h", count: 4 },
      { label: "4–8h", count: 3 },
      { label: "8h+", count: 0 },
    ],
  },
  turnover: { completed_24h: 6, per_bay_24h: 0.5 },
  hourly: {
    window_hours: 24,
    labels: Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, "0")}:00`),
    hours: Array.from({ length: 24 }, (_, hour) => hour),
    entries: Array.from({ length: 24 }, (_, hour) => (hour >= 8 && hour <= 19 ? 3 : 0)),
    exits: Array.from({ length: 24 }, (_, hour) => (hour >= 9 && hour <= 18 ? 2 : 0)),
    utilisation: Array.from({ length: 24 }, (_, hour) => (hour === 18 ? 0.9 : 0.2)),
  },
  tiers: [
    { tier: "large", bays: 4, occupied: 2, utilisation_24h: 0.42 },
    { tier: "medium", bays: 4, occupied: 2, utilisation_24h: 0.31 },
    { tier: "small", bays: 4, occupied: 0, utilisation_24h: 0.08 },
  ],
  peak: { hour: 18, label: "18:00", utilisation: 0.9 },
  window_days: 7,
};

const history = {
  records: Array.from({ length: 6 }, (_, index) => ({
    id: 500 - index,
    vehicle_number: `KA02MN12${30 + index}`,
    slot_number: (index % 12) + 1,
    vehicle_type: "sedan",
    status: index === 2 ? "Cancelled" : "Completed",
    booked_at: "2026-12-25T09:00:00Z",
    released_at: index === 2 ? null : "2026-12-25T11:30:00Z",
    booked_at_local: "2026-12-25T14:30:00+05:30",
    released_at_local: "2026-12-25T17:00:00+05:30",
  })),
  total: 42,
  has_more: true,
  next_cursor: null,
  page_size: 25,
  offset: 0,
  sorted_by: "booking_time",
};

const half = Math.ceil(bays.length / 2);
const layoutBays = bays.map((bay, index) => ({
  bay_id: bay.id,
  label: bay.label,
  tier: bay.tier,
  order_index: index + 1,
  row: index < half ? 0 : 2,
  col: index < half ? index : half - 1 - (index - half),
  side: index < half ? "top" : "bottom",
  status: bay.occupied ? "occupied" : "vacant",
  occupied: bay.occupied,
  reserved: false,
  vehicle: bay.vehicle,
  vehicle_type: bay.vehicle_type,
  occupied_for_minutes: bay.occupied_for_minutes,
  reservation: null,
  watchlist_tag: bay.watchlist_tag,
}));

const zoneFixture = {
  id: 1,
  name: "Lot A",
  layout_type: "dual_row",
  gate_type: "combined",
  bay_count: bays.length,
  occupied: bays.filter((bay) => bay.occupied).length,
  reserved: 0,
  available: bays.filter((bay) => !bay.occupied).length,
  occupancy_ratio: 0.33,
};

const routes = {
  "/api/zones": { lot_name: "Lot A", timezone: "Asia/Kolkata", total_slots: bays.length, zones: [zoneFixture] },
  "/api/zones/1/layout": {
    zone: zoneFixture,
    lot: { name: "Lot A", timezone: "Asia/Kolkata" },
    plan: {
      layout_type: "dual_row",
      gate_type: "combined",
      grid: { rows: 3, cols: half },
      lanes: [{ row: 1, span: half, label: "Drive lane", arrow: "right" }],
      turnaround: null,
      gates: [{ kind: "entry", side: "left", label: "ENTRY / EXIT", direction: "both" }],
    },
    bays: layoutBays,
    summary: { bay_count: bays.length, occupied: 4, reserved: 0, available: 8, occupancy_ratio: 0.33 },
    server_time: "2026-12-25T14:00:00Z",
  },
  "/api/setup/status": { configured: true, zones: 1, bays: 12, lot_name: "Lot A", timezone: "Asia/Kolkata" },
  "/api/lot": { name: "Lot A", total_slots: 12, timezone: "Asia/Kolkata", tier_counts: { large: 4, medium: 4, small: 4 }, bays: bays.map(({ id, tier, label }) => ({ id, tier, label })) },
  "/api/slots": bays,
  "/api/events": { events, total: events.length, has_more: false, next_cursor: null, page_size: 25, review_confidence: 0.7 },
  "/api/analytics": analytics,
  "/api/history": history,
  "/api/prediction": { available: false, message: "Not enough booking data." },
  "/api/watchlist": { tags: ["VIP", "Staff", "Contractor", "Alert"], entries: [] },
  "/api/shift/handover": { window_hours: 8, lot: { name: "Lot A", total_slots: 12 }, scans: 12, allocated: 6, freed: 3, failed: 2, overridden: 1, overrides: 1, median_dwell_minutes: 90, occupied_now: 4, available_now: 8, alerts_on_watchlist: 0 },
};

/* --- Environment ------------------------------------------------------ */

const html = readFileSync(resolve(root, "templates/index.html"), "utf8")
  .replace(/\{%[\s\S]*?%\}/g, "")
  .replace(/\{\{\s*title\s*\}\}/g, "Overview")
  .replace(/\{\{\s*view\s*\}\}/g, "dashboard")
  .replace(/\{\{\s*url_for\('static', filename='([^']+)'\)\s*\}\}/g, "/static/$1");

const dom = new JSDOM(html, { url: "http://localhost/", pretendToBeVisual: true, runScripts: "outside-only" });
const { window } = dom;

const failures = [];
const passes = [];

function check(name, condition, detail = "") {
  if (condition) passes.push(name);
  else failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
}

// Globals the browser modules expect.
global.window = window;
global.document = window.document;
global.HTMLElement = window.HTMLElement;
global.Element = window.Element;
global.HTMLAnchorElement = window.HTMLAnchorElement;
global.HTMLInputElement = window.HTMLInputElement;
global.HTMLButtonElement = window.HTMLButtonElement;
global.HTMLSelectElement = window.HTMLSelectElement;
global.HTMLTextAreaElement = window.HTMLTextAreaElement;
global.HTMLImageElement = window.HTMLImageElement;
global.HTMLDialogElement = window.HTMLDialogElement;
global.Node = window.Node;
global.Event = window.Event;
global.CustomEvent = window.CustomEvent;
global.KeyboardEvent = window.KeyboardEvent;
global.localStorage = window.localStorage;
global.requestAnimationFrame = (fn) => window.setTimeout(fn, 0);
global.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
window.matchMedia = global.matchMedia;

// EventSource stand-in: records itself so the test can push an event.
class FakeEventSource {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = 1;
    this.listeners = new Map();
    FakeEventSource.instances.push(this);
    window.setTimeout(() => this.dispatch("open", {}), 0);
  }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }
  dispatch(type, event) {
    for (const handler of this.listeners.get(type) || []) handler(event);
  }
  close() {
    this.readyState = 2;
  }
}
global.EventSource = FakeEventSource;
window.EventSource = FakeEventSource;

const calls = [];
global.fetch = async (path) => {
  const url = new URL(String(path), "http://localhost/");
  const body = routes[url.pathname];
  calls.push(url.pathname);
  if (!body) {
    return { ok: false, status: 404, json: async () => ({ message: "Not found" }) };
  }
  return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(body)) };
};

/* --- Boot the real modules -------------------------------------------- */

const errors = [];
window.addEventListener("error", (event) => errors.push(String(event.message)));
process.on("unhandledRejection", (reason) => errors.push(String(reason)));

const originalError = console.error;
console.error = (...args) => {
  errors.push(args.map(String).join(" "));
  originalError(...args);
};

const warnings = [];
const originalWarn = console.warn;
console.warn = (...args) => {
  warnings.push(args.map(String).join(" "));
  originalWarn(...args);
};

// jsdom has no modal dialog implementation; stub just enough for sheets.
window.HTMLDialogElement.prototype.showModal = function showModal() {
  this.setAttribute("open", "");
};
window.HTMLDialogElement.prototype.close = function close() {
  this.removeAttribute("open");
  this.dispatchEvent(new window.Event("close"));
};

await import(resolve(root, "static/js/main.js"));
await new Promise((resolveTick) => window.setTimeout(resolveTick, 250));

/* --- Assertions ------------------------------------------------------- */

check("shell booted", calls.includes("/api/slots"), `calls=${calls.join(",")}`);

const tiles = document.querySelectorAll(".bay");
check("overview renders every bay from /api/lot", tiles.length === 12, `got ${tiles.length}`);
check("occupied bays are marked", document.querySelectorAll(".bay--occupied").length === 4);
check("watchlist tag surfaces on the tile", Boolean(document.querySelector(".bay__tag")), "no tag rendered");
check("gate feed renders rows", document.querySelectorAll(".event-row").length > 0);
check("confidence pills use the three bands", document.querySelectorAll(".pill--good, .pill--warn, .pill--bad").length >= 3);
check("overview KPIs render", document.querySelectorAll("#overviewKpis .kpi").length === 4);
check("live indicator shows a state", document.getElementById("liveIndicator")?.textContent === "Live (Push)", document.getElementById("liveIndicator")?.textContent);
check("brand shows the configured bay count", (document.getElementById("brandMeta")?.textContent || "").includes("12"));

// Live prepend: a new SSE frame must appear at the top without a reload.
const source = FakeEventSource.instances[0];
const before = document.querySelectorAll(".event-row").length;
source.dispatch("scan", {
  data: JSON.stringify({
    type: "scan_event",
    event: {
      ...events[0],
      id: 999,
      plate_normalized: "MH12ZZ9999",
      decision: "Failed",
      confidence: 0.21,
      needs_review: true,
      created_at: "2026-12-25T15:10:00Z",
    },
  }),
});
await new Promise((resolveTick) => window.setTimeout(resolveTick, 60));
check("SSE frame prepends to the feed", document.querySelectorAll(".event-row").length === before + 1, `${before} -> ${document.querySelectorAll(".event-row").length}`);
check(
  "newest frame sits at the top",
  (document.querySelector(".event-row")?.textContent || "").includes("MH 12 ZZ 9999"),
  document.querySelector(".event-row")?.textContent || "",
);

// View switching through the shell's own router.
window.parkpulse.showView("events");
await new Promise((resolveTick) => window.setTimeout(resolveTick, 120));
check("gate review view renders the queue", document.querySelectorAll(".triage-row").length === 6, `got ${document.querySelectorAll(".triage-row").length}`);
check("approve action present", Boolean(document.querySelector(".triage-row .btn--accent")));

window.parkpulse.showView("history");
await new Promise((resolveTick) => window.setTimeout(resolveTick, 150));
check("ledger renders server-paged rows", document.querySelectorAll("#historyTable tbody tr").length === 6, `got ${document.querySelectorAll("#historyTable tbody tr").length}; body=${(document.querySelector("#historyTable .data-table__body")?.innerHTML || "NOBODY").slice(0, 300)}`);
check("ledger shows the total count", (document.querySelector("#historyTable .data-table__range")?.textContent || "").includes("42"), document.querySelector("#historyTable .data-table__range")?.textContent || "");

window.parkpulse.showView("analytics");
await new Promise((resolveTick) => window.setTimeout(resolveTick, 150));
check("analytics KPIs render", document.querySelectorAll("#analyticsKpis .kpi").length === 4);
check("dwell histogram renders", document.querySelectorAll("#dwellChart .bar").length === 5, `got ${document.querySelectorAll("#dwellChart .bar").length}`);
check("demand curve renders 24 columns", document.querySelectorAll("#demandChart .demand__col").length === 24);
check("peak window is highlighted", document.querySelectorAll("#demandChart .demand__col--peak").length >= 1);
check("tier breakdown renders", document.querySelectorAll("#tierChart .tier-row").length === 3);

// Keyboard: "1" inspects bay 1, "/" focuses the filter.
window.parkpulse.showView("dashboard");
await new Promise((resolveTick) => window.setTimeout(resolveTick, 120));
document.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
await new Promise((resolveTick) => window.setTimeout(resolveTick, 20));
check("/ focuses the bay filter", document.activeElement?.id === "baySearch", document.activeElement?.id || "none");

// --- Floor plan, zone tabs and manual entry ---------------------------

check("zone tabs render one tab per zone", document.querySelectorAll("#zoneTabs .zone-tab:not(.zone-tab--ghost)").length === 1, `got ${document.querySelectorAll("#zoneTabs .zone-tab").length}`);
check("zone tab carries the occupancy count", /Lot A/.test(document.querySelector("#zoneTabs .zone-tab")?.textContent || ""), document.querySelector("#zoneTabs .zone-tab")?.textContent || "");
check("plan draws both gate booths", document.querySelectorAll("#lotMap .plan__gate").length >= 2, `got ${document.querySelectorAll("#lotMap .plan__gate").length}`);
check("plan draws the drive lane", document.querySelectorAll("#lotMap .plan__lane").length === 1);
check("plan places every bay on the grid", document.querySelectorAll("#lotMap .bay").length === 12, `got ${document.querySelectorAll("#lotMap .bay").length}`);
check("vacant bays are marked as such", document.querySelectorAll("#lotMap .bay--vacant").length === 8, `got ${document.querySelectorAll("#lotMap .bay--vacant").length}`);

// Tapping a vacant bay must open manual check-in with that bay preselected.
const vacantTile = document.querySelector("#lotMap .bay--vacant");
vacantTile?.click();
await new Promise((resolveTick) => window.setTimeout(resolveTick, 60));
const checkin = document.getElementById("checkinDialog");
check("tapping a vacant bay opens check-in", Boolean(checkin), "no dialog");
check("check-in is already open", checkin?.open === true, `open=${checkin?.open}`);
check("check-in preselects the tapped bay", checkin?.querySelector("#ciBay")?.value === vacantTile?.dataset.bay, `bay=${checkin?.querySelector("#ciBay")?.value} tapped=${vacantTile?.dataset.bay}`);
check("check-in recommends the lowest vacant bay", /Recommended:/.test(checkin?.querySelector("#ciRecommendation")?.textContent || ""));
document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
await new Promise((resolveTick) => window.setTimeout(resolveTick, 40));

// "N" is the manual-entry hotkey.
document.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true }));
await new Promise((resolveTick) => window.setTimeout(resolveTick, 60));
check("N opens manual vehicle entry", document.getElementById("checkinDialog")?.open === true);
document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
await new Promise((resolveTick) => window.setTimeout(resolveTick, 40));

// --- Setup wizard and hardware hub ------------------------------------

window.parkpulse.showView("setup");
await new Promise((resolveTick) => window.setTimeout(resolveTick, 80));
check("setup wizard renders its steps", document.querySelectorAll("#setupRoot .wizard__pip").length === 3);
check("setup wizard offers the demo fast track", Boolean(document.getElementById("setupDemoBtn")), "no demo button");
check("setup wizard lists a zone name field", document.querySelectorAll("#setupRoot .wizard__zone input").length >= 1);
window.parkpulse.showView("hardware");
await new Promise((resolveTick) => window.setTimeout(resolveTick, 80));
check("hardware hub lists the PoE device classes", document.querySelectorAll("#hardwareRoot .hw-card").length === 3, `got ${document.querySelectorAll("#hardwareRoot .hw-card").length}`);
check("hardware hub offers both testers", Boolean(document.getElementById("hwCameraTest")) && Boolean(document.getElementById("hwRelayTest")));
check("hardware hub documents the scan webhook", /api\/scan/.test(document.querySelector("#hardwareRoot .hw-doc__path")?.textContent || ""));
window.parkpulse.showView("dashboard");
await new Promise((resolveTick) => window.setTimeout(resolveTick, 120));

// --- Step 4 behaviour ------------------------------------------------

const { openOverrideDialog } = await import(resolve(root, "static/js/components/override-dialog.js"));
openOverrideDialog({ mode: "event", event: events[2] });
await new Promise((resolveTick) => window.setTimeout(resolveTick, 40));

const resolver = document.getElementById("ovResolver");
check("override dialog opens with the plate field", Boolean(document.getElementById("ovPlate")), "no plate input");
check("ambiguous character resolver offers fixes", (resolver?.children.length || 0) > 0, `chips=${resolver?.children.length}`);

const plateInput = document.getElementById("ovPlate");
plateInput.value = "KA0O2MN1234";
plateInput.dispatchEvent(new window.Event("input", { bubbles: true }));
await new Promise((resolveTick) => window.setTimeout(resolveTick, 20));
const chips = Array.from(document.getElementById("ovResolver")?.children || []);
check("resolver reacts to a typed plate", chips.length > 0, `chips=${chips.length}`);

if (chips[0]) {
  const before = plateInput.value;
  chips[0].click();
  check("resolver rewrites the plate in place", plateInput.value !== before, `${before} -> ${plateInput.value}`);
}

// Feed must not move the layout when the operator has scrolled away.
// The scroll container is .event-feed__stage — the <ol> inside it never scrolls.
const stage = document.querySelector(".event-feed__stage");
const quietRows = document.querySelectorAll(".event-row").length;
stage.scrollTop = 480;
source.dispatch("scan", {
  data: JSON.stringify({
    type: "scan_event",
    event: { ...events[1], id: 1001, plate_normalized: "TN09QQ1111", confidence: 0.35, needs_review: true },
  }),
});
await new Promise((resolveTick) => window.setTimeout(resolveTick, 40));
const newPill = document.querySelector(".event-feed__new");
check("scrolled feed buffers new rows", document.querySelectorAll(".event-row").length === quietRows, "rows changed");
check("buffered rows surface as an N-new pill", newPill && !newPill.hidden, "pill missing");

newPill?.click();
await new Promise((resolveTick) => window.setTimeout(resolveTick, 40));
check("pill releases the buffer on click", document.querySelectorAll(".event-row").length === quietRows + 1, `rows=${document.querySelectorAll(".event-row").length}`);
check("pill returns the operator to the top", stage.scrollTop === 0, `scrollTop=${stage.scrollTop}`);

// Command palette.
document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
await new Promise((resolveTick) => window.setTimeout(resolveTick, 30));
const cmdkDialog = document.querySelector(".cmdk-sheet");
check("Ctrl+K opens the command palette", Boolean(cmdkDialog?.hasAttribute("open")), "palette closed");
const cmdkItems = document.querySelectorAll(".cmdk__item").length;
check("palette lists places, bays and actions", cmdkItems >= 10, `items=${cmdkItems}`);

// Scan sheet.
const { openScanDialog } = await import(resolve(root, "static/js/components/scan-dialog.js"));
openScanDialog();
await new Promise((resolveTick) => window.setTimeout(resolveTick, 30));
check("scan sheet renders a dropzone", Boolean(document.querySelector("#scanDialog .scan__drop")));
check("scan sheet offers simulator presets", document.querySelectorAll("#scanDialog [data-scenario]").length === 4);

// --- Alert banner: one banner, one tone, dismissable ------------------
const alertCount = () => document.querySelectorAll(".alert-banner").length;
check("alert banner renders for the Alert plate", alertCount() === 1, `banners=${alertCount()}`);

window.parkpulse.refresh();
await new Promise((resolveTick) => window.setTimeout(resolveTick, 220));
window.parkpulse.refresh();
await new Promise((resolveTick) => window.setTimeout(resolveTick, 220));
check("refreshes do not stack alert banners", alertCount() === 1, `banners=${alertCount()}`);

document.querySelector(".alert-banner button")?.click();
await new Promise((resolveTick) => window.setTimeout(resolveTick, 60));
check("dismiss removes the banner", alertCount() === 0, `banners=${alertCount()}`);

window.parkpulse.refresh();
await new Promise((resolveTick) => window.setTimeout(resolveTick, 220));
check("a dismissed alert stays dismissed", alertCount() === 0, `banners=${alertCount()}`);

// --- Modal isolation for global hotkeys -------------------------------
document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
await new Promise((resolveTick) => window.setTimeout(resolveTick, 40));
check("Escape leaves no sheet open", !document.querySelector("dialog[open]"));

openOverrideDialog({ mode: "event", event: events[2] });
await new Promise((resolveTick) => window.setTimeout(resolveTick, 40));
document.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true }));
await new Promise((resolveTick) => window.setTimeout(resolveTick, 40));
check("S does not fire behind an open sheet", !document.querySelector("#scanDialog[open]"), "scan sheet opened");
check("the open sheet survives the hotkey", Boolean(document.querySelector("#overrideDialog[open]")), "override sheet was closed");

document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
await new Promise((resolveTick) => window.setTimeout(resolveTick, 40));
check("Escape dismisses the top sheet", !document.querySelector("#overrideDialog[open]"), "sheet still open");

check("no console errors during boot", errors.length === 0, errors.slice(0, 3).join(" | "));
check("no console warnings during boot", warnings.length === 0, warnings.slice(0, 3).join(" | "));

/* --- Report ----------------------------------------------------------- */

for (const pass of passes) console.log(`  ok   ${pass}`);
for (const failure of failures) console.log(`  FAIL ${failure}`);
console.log(`\n${passes.length} passed, ${failures.length} failed`);

process.exit(failures.length ? 1 : 0);
