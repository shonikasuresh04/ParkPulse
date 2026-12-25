/**
 * ParkPulse — Zones & setup
 *
 * The zero-hardware on-ramp: name your zones, pick how each one is laid out and
 * how cars actually get in, then dial the bay mix. Three steps, one save, and
 * the demo lot is a single button away if you would rather look first.
 */

import { el, clear } from "../dom.js";
import { api } from "../api.js";
import { toast } from "../components/toast.js";

const LAYOUTS = [
  { value: "dual_row", label: "Dual rows", blurb: "Two facing rows, one drive lane between them." },
  { value: "perimeter", label: "Perimeter", blurb: "Bays around the edge, turnaround in the middle." },
  { value: "grid", label: "Modular grid", blurb: "Even columns — warehouse or apron style." },
];

const GATES = [
  { value: "combined", label: "Combined", blurb: "One bidirectional lane in and out." },
  { value: "separate", label: "Separate", blurb: "Dedicated entry gate and exit gate." },
];

const TIERS = [
  { key: "large", label: "Large / SUV" },
  { key: "medium", label: "Standard" },
  { key: "small", label: "Compact" },
  { key: "ev", label: "EV" },
];

/** @type {{step: number, lotName: string, timezone: string,
 *          zones: Array<{key: number, name: string, layout_type: string,
 *                        gate_type: string, tiers: Record<string, number>}>,
 *          saving: boolean}} */
const state = {
  step: 1,
  lotName: "ParkPulse Site",
  timezone: "Asia/Kolkata",
  zones: [],
  saving: false,
};

let root = /** @type {HTMLElement|null} */ (null);
let keySeq = 1;

function newZone(name = "") {
  return {
    key: keySeq++,
    name,
    layout_type: "dual_row",
    gate_type: "combined",
    tiers: { large: 2, medium: 4, small: 2, ev: 0 },
  };
}

function zoneTotal(zone) {
  return TIERS.reduce((sum, tier) => sum + (Number(zone.tiers[tier.key]) || 0), 0);
}

function grandTotal() {
  return state.zones.reduce((sum, zone) => sum + zoneTotal(zone), 0);
}

/* --- Steps ------------------------------------------------------------ */

function stepOne() {
  const list = el("div", { className: "wizard__zones" });

  for (const zone of state.zones) {
    list.append(
      el("div", { className: "wizard__zone" }, [
        el("label", { className: "field__label", attrs: { for: `zone-name-${zone.key}` } }, ["Zone name"]),
        el("div", { className: "wizard__zone-row" }, [
          el("input", {
            className: "input",
            attrs: {
              id: `zone-name-${zone.key}`,
              type: "text",
              maxlength: "48",
              placeholder: "e.g. Ground Plaza, Basement B1, Rooftop",
              value: zone.name,
            },
            on: {
              input: (event) => {
                zone.name = /** @type {HTMLInputElement} */ (event.target).value;
                refreshFooter();
              },
            },
          }),
          el("button", {
            className: "btn btn--ghost btn--sm",
            attrs: { type: "button", "aria-label": `Remove ${zone.name || "zone"}` },
            textContent: "Remove",
            on: {
              click: () => {
                if (state.zones.length === 1) {
                  toast("A site needs at least one zone.", { type: "error" });
                  return;
                }
                state.zones = state.zones.filter((candidate) => candidate !== zone);
                render();
              },
            },
          }),
        ]),
      ]),
    );
  }

  return el("section", { className: "wizard__step" }, [
    el("header", { className: "wizard__head" }, [
      el("p", { className: "eyebrow", textContent: "Step 1 of 3" }),
      el("h2", { className: "wizard__title", textContent: "Name your zones" }),
      el("p", {
        className: "wizard__lede",
        textContent:
          "A zone is one physical parking area with its own layout: a front lot, an underground level, a rooftop deck.",
      }),
    ]),
    el("div", { className: "wizard__fields" }, [
      el("div", { className: "field" }, [
        el("label", { className: "field__label", attrs: { for: "setupLotName" } }, ["Site name"]),
        el("input", {
          className: "input",
          attrs: { id: "setupLotName", type: "text", maxlength: "64", value: state.lotName },
          on: {
            input: (event) => {
              state.lotName = /** @type {HTMLInputElement} */ (event.target).value;
            },
          },
        }),
      ]),
      el("div", { className: "field" }, [
        el("label", { className: "field__label", attrs: { for: "setupTimezone" } }, ["Timezone"]),
        el("input", {
          className: "input",
          attrs: { id: "setupTimezone", type: "text", maxlength: "48", value: state.timezone, placeholder: "Asia/Kolkata" },
          on: {
            input: (event) => {
              state.timezone = /** @type {HTMLInputElement} */ (event.target).value;
            },
          },
        }),
      ]),
    ]),
    list,
    el("button", {
      className: "btn btn--outline",
      attrs: { type: "button" },
      textContent: "+ Add another zone",
      on: {
        click: () => {
          state.zones.push(newZone(""));
          render();
        },
      },
    }),
  ]);
}

function stepTwo() {
  const blocks = state.zones.map((zone) =>
    el("div", { className: "wizard__card" }, [
      el("div", { className: "wizard__card-head" }, [
        el("h3", { className: "wizard__card-title", textContent: zone.name || "Untitled zone" }),
        el("span", { className: "wizard__card-meta", textContent: `${zoneTotal(zone)} bays` }),
      ]),
      el("div", { className: "wizard__choices" }, [
        el("fieldset", { className: "wizard__fieldset" }, [
          el("legend", { className: "field__label", textContent: "Layout" }),
          ...LAYOUTS.map((layout) =>
            el("label", { className: "choice" }, [
              el("input", {
                attrs: { type: "radio", name: `layout-${zone.key}`, value: layout.value },
                checked: zone.layout_type === layout.value,
                on: {
                  change: () => {
                    zone.layout_type = layout.value;
                  },
                },
              }),
              el("span", { className: "choice__body" }, [
                el("span", { className: "choice__title", textContent: layout.label }),
                el("span", { className: "choice__blurb", textContent: layout.blurb }),
                el("span", { className: `choice__preview choice__preview--${layout.value}`, attrs: { "aria-hidden": "true" } }),
              ]),
            ]),
          ),
        ]),
        el("fieldset", { className: "wizard__fieldset" }, [
          el("legend", { className: "field__label", textContent: "Gate topology" }),
          ...GATES.map((gate) =>
            el("label", { className: "choice" }, [
              el("input", {
                attrs: { type: "radio", name: `gate-${zone.key}`, value: gate.value },
                checked: zone.gate_type === gate.value,
                on: {
                  change: () => {
                    zone.gate_type = gate.value;
                  },
                },
              }),
              el("span", { className: "choice__body" }, [
                el("span", { className: "choice__title", textContent: gate.label }),
                el("span", { className: "choice__blurb", textContent: gate.blurb }),
              ]),
            ]),
          ),
        ]),
      ]),
    ]),
  );

  return el("section", { className: "wizard__step" }, [
    el("header", { className: "wizard__head" }, [
      el("p", { className: "eyebrow", textContent: "Step 2 of 3" }),
      el("h2", { className: "wizard__title", textContent: "How is each zone laid out?" }),
      el("p", {
        className: "wizard__lede",
        textContent: "The console draws the plan from this: two facing rows with a lane, a perimeter ring, or a grid.",
      }),
    ]),
    ...blocks,
  ]);
}

function stepThree() {
  const cards = state.zones.map((zone) =>
    el("div", { className: "wizard__card" }, [
      el("div", { className: "wizard__card-head" }, [
        el("h3", { className: "wizard__card-title", textContent: zone.name || "Untitled zone" }),
        el("span", { className: "wizard__card-meta", textContent: `${zoneTotal(zone)} bays` }),
      ]),
      el("div", { className: "wizard__counts" }, [
        ...TIERS.map((tier) =>
          el("div", { className: "field field--tight" }, [
            el("label", { className: "field__label", attrs: { for: `tier-${zone.key}-${tier.key}` } }, [tier.label]),
            el("input", {
              className: "input input--count",
              attrs: {
                id: `tier-${zone.key}-${tier.key}`,
                type: "number",
                min: "0",
                max: "200",
                step: "1",
                value: String(zone.tiers[tier.key] ?? 0),
              },
              on: {
                input: (event) => {
                  const input = /** @type {HTMLInputElement} */ (event.target);
                  zone.tiers[tier.key] = Math.max(0, Math.min(200, Number(input.value) || 0));
                  const meta = input.closest(".wizard__card")?.querySelector(".wizard__card-meta");
                  if (meta) meta.textContent = `${zoneTotal(zone)} bays`;
                  refreshFooter();
                },
              },
            }),
          ]),
        ),
      ]),
    ]),
  );

  return el("section", { className: "wizard__step" }, [
    el("header", { className: "wizard__head" }, [
      el("p", { className: "eyebrow", textContent: "Step 3 of 3" }),
      el("h2", { className: "wizard__title", textContent: "How many bays of each size?" }),
      el("p", {
        className: "wizard__lede",
        textContent: "Bay numbers are assigned automatically (G01, G02… per zone). You can re-run this any time.",
      }),
    ]),
    ...cards,
  ]);
}

/* --- Shell ------------------------------------------------------------ */

function footer() {
  const total = grandTotal();
  const back = el("button", {
    className: "btn btn--outline",
    attrs: { type: "button" },
    textContent: state.step === 1 ? "Reset lot" : "Back",
    on: {
      click: () => {
        if (state.step === 1) {
          void resetLot();
          return;
        }
        state.step -= 1;
        render();
      },
    },
  });

  const next = el("button", {
    className: "btn btn--accent",
    attrs: { type: "button", id: "wizardNext" },
    textContent: state.step === 3 ? "Save this layout" : "Continue",
    on: {
      click: () => {
        if (state.step === 3) {
          void save();
          return;
        }
        if (!validateStep()) return;
        state.step += 1;
        render();
      },
    },
  });

  const summary = el("p", { className: "wizard__summary", id: "wizardSummary" });
  summary.textContent =
    total > 0
      ? `${state.zones.length} zone${state.zones.length === 1 ? "" : "s"} · ${total} bays`
      : "No bays yet — step 3 sets the mix.";

  return el("footer", { className: "wizard__footer" }, [
    summary,
    el("div", { className: "wizard__actions" }, [back, next]),
  ]);
}

function refreshFooter() {
  if (!root) return;
  const existing = root.querySelector(".wizard__footer");
  if (existing) existing.replaceWith(footer());
}

function validateStep() {
  if (state.step === 1) {
    const unnamed = state.zones.filter((zone) => !zone.name.trim());
    if (unnamed.length) {
      toast("Give every zone a name before continuing.", { type: "error" });
      return false;
    }
    return true;
  }
  if (state.step === 3 && grandTotal() < 1) {
    toast("Add at least one bay.", { type: "error" });
    return false;
  }
  return true;
}

async function save() {
  if (state.saving) return;
  if (!validateStep()) return;

  state.saving = true;
  const button = /** @type {HTMLButtonElement|null} */ (document.getElementById("wizardNext"));
  if (button) {
    button.setAttribute("aria-busy", "true");
    button.textContent = "Saving…";
  }

  try {
    const result = await api.saveWizard({
      lot_name: state.lotName.trim() || "ParkPulse Site",
      timezone: state.timezone.trim() || "Asia/Kolkata",
      zones: state.zones.map((zone) => ({
        name: zone.name.trim(),
        layout_type: zone.layout_type,
        gate_type: zone.gate_type,
        tiers: zone.tiers,
      })),
    });
    toast(result.message || "Layout saved.", { hint: "Opening the floor plan" });
    window.location.href = "/";
  } catch (error) {
    toast(error instanceof Error ? error.message : "Could not save that layout.", { type: "error" });
    state.saving = false;
    if (button) {
      button.removeAttribute("aria-busy");
      button.textContent = "Save this layout";
    }
  }
}

async function resetLot() {
  const confirmed = window.confirm(
    "Clear the whole site? Bays, bookings, reservations and history are removed and you start from an empty zone.",
  );
  if (!confirmed) return;
  try {
    await api.resetSite();
    toast("Site cleared — define your zones.", { hint: "Nothing configured" });
    state.zones = [newZone("Zone 1")];
    state.step = 1;
    render();
  } catch (error) {
    toast(error instanceof Error ? error.message : "Could not reset the lot.", { type: "error" });
  }
}

async function loadDemo() {
  const button = /** @type {HTMLButtonElement|null} */ (document.getElementById("setupDemoBtn"));
  button?.setAttribute("aria-busy", "true");
  try {
    const result = await api.loadDemo();
    toast(result.message || "Demo lot loaded.", { hint: "Opening the floor plan" });
    window.location.href = "/";
  } catch (error) {
    toast(error instanceof Error ? error.message : "Could not load the demo lot.", { type: "error" });
    button?.removeAttribute("aria-busy");
  }
}

function hero() {
  return el("div", { className: "wizard__hero" }, [
    el("div", { className: "wizard__hero-copy" }, [
      el("p", { className: "eyebrow", textContent: "Fast track" }),
      el("h2", { className: "wizard__hero-title", textContent: "Load the demo lot" }),
      el("p", {
        className: "wizard__hero-body",
        textContent:
          "Two zones, sixteen bays, nine parked cars, live holds and a day of history. Everything below stays editable afterwards.",
      }),
    ]),
    el("button", {
      className: "btn btn--accent",
      attrs: { type: "button", id: "setupDemoBtn" },
      textContent: "Load demo lot (instant showcase)",
      on: { click: () => void loadDemo() },
    }),
  ]);
}

function progress() {
  return el("ol", { className: "wizard__progress", attrs: { "aria-label": "Wizard progress" } },
    [
      ["Name the zones", 1],
      ["Layout & gates", 2],
      ["Bay mix", 3],
    ].map(([label, index]) =>
      el("li", {
        className: `wizard__pip${state.step === index ? " is-active" : ""}${state.step > Number(index) ? " is-done" : ""}`,
        dataset: { step: String(index) },
      }, [
        el("span", { className: "wizard__pip-index", textContent: String(index) }),
        el("span", { className: "wizard__pip-label", textContent: String(label) }),
      ]),
    ),
  );
}

function render() {
  if (!root) return;
  clear(root);

  const body =
    state.step === 1 ? stepOne() : state.step === 2 ? stepTwo() : stepThree();

  root.append(
    hero(),
    el("div", { className: "wizard" }, [progress(), body, footer()]),
  );
}

/* --- Data ------------------------------------------------------------- */

async function hydrate() {
  if (!root) return;
  root.replaceChildren(el("div", { className: "wizard-skeleton" }, [
    el("span", { className: "skeleton skeleton--line" }),
    el("span", { className: "skeleton skeleton--line" }),
    el("span", { className: "skeleton skeleton--line" }),
  ]));

  try {
    const [status, lot] = await Promise.all([api.setupStatus(), api.lot()]);
    state.lotName = status.lot_name || "ParkPulse Site";
    state.timezone = status.timezone || "Asia/Kolkata";

    const byZone = new Map();
    for (const bay of lot.bays || []) {
      if (bay.zone_id === null || bay.zone_id === undefined) continue;
      if (!byZone.has(bay.zone_id)) byZone.set(bay.zone_id, { large: 0, medium: 0, small: 0, ev: 0 });
      const counts = byZone.get(bay.zone_id);
      counts[bay.tier] = (counts[bay.tier] || 0) + 1;
    }

    const zoneRows = (lot.zones || []).map((zone) => ({
      key: keySeq++,
      name: zone.name,
      layout_type: zone.layout_type,
      gate_type: zone.gate_type,
      tiers: byZone.get(zone.id) || { large: 0, medium: 0, small: 0, ev: 0 },
    }));

    state.zones = zoneRows.length ? zoneRows : [newZone("Zone 1")];
  } catch {
    state.zones = [newZone("Zone 1")];
  }

  render();
}

/** @param {any} _ctx */
export function mount(_ctx) {
  root = document.getElementById("setupRoot");
  if (!root) return;
  void hydrate();
}

export function activate() {
  return Promise.resolve();
}
