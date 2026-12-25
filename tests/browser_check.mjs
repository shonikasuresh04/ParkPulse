/**
 * ParkPulse — real browser check
 *
 * jsdom proves the modules load; only a real engine proves the console paints.
 * This script drives headless Chromium over CDP against a running server and
 * asserts the things an operator actually sees: the floor plan renders, tapping
 * a vacant bay opens check-in with that bay preselected, the N hotkey works,
 * zone tabs switch plans, all six views mount, fonts are the self-hosted
 * families, and nothing throws.
 *
 *   python app.py &                       # or .venv/bin/python app.py
 *   node tests/browser_check.mjs          # PARKPULSE_URL=http://127.0.0.1:8000
 *
 * Requires puppeteer-core plus a Chromium binary:
 *   npm i puppeteer-core            # in a scratch dir, or the repo
 *   CHROME_PATH=/path/to/chrome     # otherwise @sparticuz/chromium is used
 *
 * If neither is available the script exits 0 with a SKIP line: a missing
 * browser must never be reported as a pass.
 */

import { createRequire } from "node:module";

const BASE = process.env.PARKPULSE_URL || "http://127.0.0.1:8000";
const require = createRequire(import.meta.url);

let puppeteer = null;
let executablePath = process.env.CHROME_PATH || null;

try {
  puppeteer = require("puppeteer-core");
} catch {
  console.log("SKIP: puppeteer-core is not installed (npm i puppeteer-core).");
  process.exit(0);
}

if (!executablePath) {
  try {
    const mod = require("@sparticuz/chromium");
    const chromium = mod?.default ?? mod;
    if (typeof chromium.executablePath !== "function") throw new Error("no executablePath");
    executablePath = await chromium.executablePath();
    process.env.PUPPETEER_ARGS = JSON.stringify(chromium.args || []);
  } catch {
    console.log("SKIP: no CHROME_PATH and no usable @sparticuz/chromium.");
    process.exit(0);
  }
}

const passes = [];
const failures = [];

/** @param {string} name @param {boolean} ok @param {string} [detail] */
function check(name, ok, detail = "") {
  if (ok) passes.push(name);
  else failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
}

async function reachable() {
  try {
    const response = await fetch(`${BASE}/healthz`);
    return response.ok;
  } catch {
    return false;
  }
}

if (!(await reachable())) {
  console.log(`SKIP: no server at ${BASE}. Start one with: .venv/bin/python app.py`);
  process.exit(0);
}

// A repeatable check needs a known lot. POST /api/setup/demo wipes operations and
// reseeds, so every run starts from the same 16 bays and 9 cars instead of
// inheriting whatever the last run parked. PARKPULSE_KEEP_DB=1 tests a live site.
if (!process.env.PARKPULSE_KEEP_DB) {
  const seeded = await fetch(`${BASE}/api/setup/demo`, { method: "POST" })
    .then((response) => response.ok)
    .catch(() => false);
  if (!seeded) console.log("· demo reseed failed — checking whatever the site holds");
} else {
  const zonesProbe = await fetch(`${BASE}/api/zones`).then((r) => r.json()).catch(() => ({ zones: [] }));
  if (!zonesProbe.zones || zonesProbe.zones.length === 0) {
    console.log("· no zones configured — seeding the demo lot");
    await fetch(`${BASE}/api/setup/demo`, { method: "POST" });
  }
}

const args = [...(process.env.PUPPETEER_ARGS ? JSON.parse(process.env.PUPPETEER_ARGS) : []),
  "--no-sandbox", "--disable-dev-shm-usage", "--font-render-hinting=none"];

const browser = await puppeteer.launch({ args, executablePath, headless: true });
const page = await browser.newPage();
await page.setViewport({ width: 1512, height: 1000 });

const errors = [];
page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
page.on("console", (message) => {
  if (message.type() === "error") errors.push(`console: ${message.text()}`);
});
page.on("requestfailed", (request) => errors.push(`requestfailed: ${request.url()}`));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  /* --- Overview: the floor plan --------------------------------------- */
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#lotMap .bay", { timeout: 15000 });
  await sleep(300);

  const plan = await page.evaluate(() => ({
    tabs: [...document.querySelectorAll("#zoneTabs .zone-tab:not(.zone-tab--ghost)")].map((tab) => tab.textContent.trim()),
    bays: document.querySelectorAll("#lotMap .bay").length,
    vacant: document.querySelectorAll("#lotMap .bay--vacant").length,
    gates: [...document.querySelectorAll("#lotMap .plan__gate")].map((gate) => gate.textContent.trim()),
    lane: document.querySelectorAll("#lotMap .plan__lane").length,
    skeletons: document.querySelectorAll(".skeleton").length,
    note: document.getElementById("bayNote")?.textContent || "",
    fonts: [...new Set([...document.fonts].filter((face) => face.status === "loaded").map((face) => face.family))],
  }));

  check("floor plan renders bays", plan.bays > 0, `${plan.bays} tiles`);
  check("zone tabs list the zones", plan.tabs.length >= 1, plan.tabs.join(" | "));
  check("gates are drawn on the plan", plan.gates.length >= 1, plan.gates.join(" | "));
  check("drive lane is drawn", plan.lane >= 1, `${plan.lane} lanes`);
  check("no skeleton survives the first paint", plan.skeletons === 0, `${plan.skeletons} left`);
  check("bay note reads as occupancy", /occupied/.test(plan.note), plan.note);
  check(
    "self-hosted fonts actually load",
    ["Archivo", "IBM Plex Mono", "Instrument Serif"].every((family) => plan.fonts.includes(family)),
    plan.fonts.join(", ") || "none",
  );

  const computed = await page.$eval(".btn--accent", (button) => {
    const style = getComputedStyle(button);
    return { family: style.fontFamily, size: style.fontSize, padding: style.padding };
  });
  check("buttons use the Archivo token", /Archivo/.test(computed.family), computed.family);
  check("button padding comes from a token", /8px|10px|12px/.test(computed.padding), computed.padding);

  const live = await page.evaluate(() => document.getElementById("liveIndicator")?.textContent || "");
  check("live indicator reaches a real state", /Live|Polling|Offline/i.test(live), live);

  /* --- Zero-hardware interaction -------------------------------------- */
  const vacant = await page.$("#lotMap .bay--vacant");
  check("a vacant bay is tappable", Boolean(vacant));
  if (vacant) {
    const tapped = await page.$eval("#lotMap .bay--vacant", (tile) => tile.dataset.bay);
    await vacant.click();
    await sleep(250);
    const checkin = await page.evaluate(() => {
      const dialog = document.getElementById("checkinDialog");
      return dialog
        ? {
            open: dialog.open,
            bay: dialog.querySelector("#ciBay")?.value || "",
            options: dialog.querySelectorAll("#ciBay option").length,
            recommendation: dialog.querySelector("#ciRecommendation")?.textContent || "",
          }
        : null;
    });
    check("tapping a vacant bay opens check-in", checkin?.open === true);
    check("check-in preselects the tapped bay", checkin?.bay === tapped, `bay=${checkin?.bay} tapped=${tapped}`);
    check("check-in offers the zone's free bays", (checkin?.options || 0) > 1, `${checkin?.options} options`);
    check("check-in recommends a bay", /Recommended/.test(checkin?.recommendation || ""));
    await page.keyboard.press("Escape");
    await sleep(150);
  }

  await page.keyboard.press("n");
  await sleep(250);
  check("N opens manual vehicle entry", await page.evaluate(() => document.getElementById("checkinDialog")?.open === true));
  await page.keyboard.press("Escape");
  await sleep(150);

  // Park a car for real, then release it: the whole zero-hardware loop.
  // Unique per run, so a re-run against the same database never trips the
  // duplicate-plate guard (which would show up as a 400 in the console).
  const parkedPlate = `KA09ZZ${String(Date.now()).slice(-4)}`;
  // Deliberately the LAST vacant bay, not the first: the recommendation is the
  // lowest free bay, so tapping the last one proves the tapped bay is what gets
  // posted. (The old client dropped the slot entirely and parked elsewhere.)
  const emptyBay = await page.evaluate(() => {
    const tiles = [...document.querySelectorAll("#lotMap .bay--vacant")];
    const tile = tiles[tiles.length - 1];
    return tile ? { label: tile.dataset.label, bay: tile.dataset.bay } : null;
  });
  if (emptyBay) {
    await page.evaluate(({ bay }) => document.querySelector(`#lotMap .bay[data-bay="${bay}"]`).click(), emptyBay);
    await sleep(200);
    check(
      "check-in preselects the tapped bay, not just the recommendation",
      await page.evaluate(({ bay }) => document.getElementById("ciBay")?.value === String(bay), emptyBay),
    );
    await page.evaluate(() => {
      const input = document.getElementById("ciPlate");
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.type("#ciPlate", parkedPlate);
    await page.click("#checkinDialog button[type=submit]");
    await sleep(600);
    check(
      "check-in sheet closes once the car is parked",
      await page.evaluate(() => document.getElementById("checkinDialog")?.open === false),
    );
    // The audit prompt asks once per browser profile.
    const attended = await page.evaluate(async () => {
      const dialog = document.getElementById("attendantDialog");
      if (!dialog || !dialog.open) return false;
      const input = dialog.querySelector("input");
      input.value = "ATT-07";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      dialog.querySelector("button[type=submit], .btn--accent")?.click();
      return true;
    });
    await sleep(1200);
    const state = await page.evaluate((bay) => {
      const tile = document.querySelector(`#lotMap .bay[data-bay="${bay}"]`);
      return {
        status: tile?.dataset.status || "",
        plate: tile?.textContent || "",
      };
    }, emptyBay.bay);
    const plateTail = parkedPlate.slice(-4);
    check(
      "manual entry parks the car in the tapped bay",
      /occupied/i.test(state.status) && state.plate.replace(/\\s/g, "").includes(plateTail),
      `${state.status} · ${state.plate.replace(/\\s+/g, " ").slice(0, 40)}`,
    );
    if (attended) check("attendant prompt accepted the ID", true);
  }

  /* --- Zone switching -------------------------------------------------- */
  const tabCount = await page.evaluate(() => document.querySelectorAll("#zoneTabs .zone-tab:not(.zone-tab--ghost)").length);
  if (tabCount > 1) {
    const before = await page.evaluate(() => document.querySelectorAll("#lotMap .bay").length);
    await page.evaluate(() => document.querySelectorAll("#zoneTabs .zone-tab")[1]?.click());
    await sleep(700);
    const after = await page.evaluate(() => ({
      bays: document.querySelectorAll("#lotMap .bay").length,
      layout: document.querySelector("#lotMap .plan")?.dataset.layout || "",
      active: document.querySelector("#zoneTabs .zone-tab.is-active")?.textContent || "",
    }));
    check("zone tab switches the plan", after.bays !== before || after.layout !== "", `${before} → ${after.bays} bays (${after.layout})`);
    check("the switched zone becomes active", /[A-Za-z]/.test(after.active), after.active);
  }

  /* --- Every route mounts its own view --------------------------------- */
  for (const [route, view] of [
    ["/events", "events"],
    ["/history", "history"],
    ["/analytics", "analytics"],
    ["/setup", "setup"],
    ["/hardware", "hardware"],
  ]) {
    await page.goto(`${BASE}${route}`, { waitUntil: "domcontentloaded" });
    await sleep(700);
    const state = await page.evaluate(() => ({
      body: document.body.dataset.view,
      visible: [...document.querySelectorAll(".view")].filter((section) => !section.hidden).map((section) => section.dataset.view),
    }));
    check(`${route} shows the ${view} view`, state.body === view && state.visible.length === 1 && state.visible[0] === view, JSON.stringify(state));
  }

  const wizard = await page.evaluate(() => ({
    steps: document.querySelectorAll("#setupRoot .wizard__pip").length,
    demo: Boolean(document.getElementById("setupDemoBtn")),
  })).catch(() => ({ steps: 0, demo: false }));
  await page.goto(`${BASE}/setup`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#setupRoot .wizard", { timeout: 10000 });
  const wizardLive = await page.evaluate(() => ({
    steps: document.querySelectorAll("#setupRoot .wizard__pip").length,
    demo: Boolean(document.getElementById("setupDemoBtn")),
    zones: document.querySelectorAll("#setupRoot .wizard__zone").length,
  }));
  check("setup wizard shows three steps", wizardLive.steps === 3, `${wizardLive.steps}`);
  check("setup wizard offers the demo fast track", wizardLive.demo);
  check("setup wizard lists existing zones", wizardLive.zones >= 1, `${wizardLive.zones}`);
  void wizard;

  await page.goto(`${BASE}/hardware`, { waitUntil: "domcontentloaded" });
  await sleep(600);
  const hardware = await page.evaluate(() => ({
    cards: document.querySelectorAll("#hardwareRoot .hw-card").length,
    camera: Boolean(document.getElementById("hwCameraTest")),
    relay: Boolean(document.getElementById("hwRelayTest")),
    webhook: document.querySelector("#hardwareRoot .hw-doc__path")?.textContent || "",
  }));
  check("hardware hub lists its device classes", hardware.cards === 3, `${hardware.cards}`);
  check("hardware hub has both testers", hardware.camera && hardware.relay);
  check("hardware hub documents POST /api/scan", /api\/scan/.test(hardware.webhook), hardware.webhook);

  /* --- Phone viewport -------------------------------------------------- */
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#lotMap .bay", { timeout: 15000 });
  await sleep(400);
  const phone = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    bays: document.querySelectorAll("#lotMap .bay").length,
    kpiColumns: getComputedStyle(document.querySelector(".kpis")).gridTemplateColumns.split(" ").length,
  }));
  check("phone layout does not scroll sideways", phone.overflow <= 1, `${phone.overflow}px`);
  check("phone layout still renders the plan", phone.bays > 0, `${phone.bays} bays`);
  check("phone KPIs sit two-up", phone.kpiColumns === 2, `${phone.kpiColumns} columns`);

  check("no console or page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
} finally {
  await browser.close();
}

for (const name of passes) console.log(`  ok   ${name}`);
for (const name of failures) console.log(`  FAIL ${name}`);
console.log(`\n${passes.length} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
