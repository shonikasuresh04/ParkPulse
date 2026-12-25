/**
 * ParkPulse — analytics
 *
 * Four KPIs and three honest charts: how long vehicles stay, when the gate is
 * busy, and which tier carries the load. No revenue, no invented check-outs —
 * every number is derived from gate events and completed stays.
 */

import { el, clear, errorState, emptyState } from "../dom.js";
import { api } from "../api.js";
import { createKpiTile } from "../components/kpi-tile.js";

let loading = false;

/** @param {number|null|undefined} minutes */
function humanMinutes(minutes) {
  if (typeof minutes !== "number" || !Number.isFinite(minutes)) return "—";
  if (minutes < 60) return `${Math.round(minutes)}m`;
  const hours = Math.floor(minutes / 60);
  const rest = Math.round(minutes % 60);
  return rest === 0 ? `${hours}h` : `${hours}h ${String(rest).padStart(2, "0")}m`;
}

function kpiHost() {
  return document.getElementById("analyticsKpis");
}

function renderKpis(data) {
  const host = kpiHost();
  if (!host) return;

  const dwell = data.dwell || {};
  const turnover = data.turnover || {};
  const peak = data.peak || {};

  const cards = [
    {
      label: "Median dwell",
      value: humanMinutes(dwell.median_minutes),
      detail: `${dwell.samples || 0} completed stays · mean ${humanMinutes(dwell.mean_minutes)}`,
      tone: "accent",
    },
    {
      label: "Turnover",
      value: (turnover.per_bay_24h ?? 0).toFixed(2),
      unit: "/bay/day",
      detail: `${turnover.completed_24h || 0} completed in 24 h`,
    },
    {
      label: "Peak utilisation",
      value: Math.round((peak.utilisation || 0) * 100),
      unit: "%",
      detail: peak.label ? `at ${peak.label} local` : "no peak recorded",
      tone: "accent",
    },
    {
      label: "Occupancy now",
      value: Math.round((data.utilisation_now || 0) * 100),
      unit: "%",
      detail: `${data.occupied_slots} of ${data.total_slots} bays`,
    },
  ];

  clear(host);
  for (const card of cards) {
    host.append(createKpiTile(card).element);
  }
}

function renderDwell(data, host) {
  if (!host) return;
  clear(host);

  const buckets = (data.dwell && data.dwell.buckets) || [];
  const total = buckets.reduce((sum, bucket) => sum + bucket.count, 0);

  const meta = document.getElementById("dwellMeta");
  if (meta) meta.textContent = total ? `${total} completed stays` : "no completed stays";

  if (!total) {
    host.append(
      emptyState({
        title: "No completed stays in the window",
        body: "Dwell appears once vehicles exit and the history is written.",
      }),
    );
    return;
  }

  const max = Math.max(...buckets.map((bucket) => bucket.count), 1);
  const list = el("ul", { className: "bars" });

  for (const bucket of buckets) {
    list.append(
      el("li", { className: "bar" }, [
        el("span", { className: "bar__label", textContent: bucket.label }),
        el("span", { className: "bar__track" }, [
          el("span", {
            className: "bar__fill",
            style: { width: `${Math.round((bucket.count / max) * 100)}%` },
          }),
        ]),
        el("span", { className: "bar__value", textContent: String(bucket.count) }),
      ]),
    );
  }

  host.append(list);
}

function renderDemand(data, host) {
  if (!host) return;
  clear(host);

  const hourly = data.hourly || {};
  const labels = hourly.labels || [];
  const entries = hourly.entries || [];
  const exits = hourly.exits || [];
  const utilisation = hourly.utilisation || [];

  const meta = document.getElementById("demandMeta");

  if (!labels.length) {
    host.append(emptyState({ title: "No hourly samples yet", body: "" }));
    return;
  }

  const peakValue = Math.max(...utilisation, 0);
  const peakIndexes = utilisation
    .map((value, index) => (peakValue > 0 && value >= peakValue * 0.85 ? index : -1))
    .filter((index) => index >= 0);

  if (meta) {
    meta.textContent = `trailing ${hourly.window_hours || 24} h · peak ${Math.round(peakValue * 100)}%`;
  }

  const chart = el("div", {
    className: "demand",
    attrs: { role: "img", "aria-label": `Entries and exits by local hour, peak at ${peakIndexes.map((index) => labels[index]).join(", ") || "none"}` },
  });

  const scale = Math.max(...entries, ...exits, 1);

  for (let index = 0; index < 24; index += 1) {
    const isPeak = peakIndexes.includes(index);
    chart.append(
      el("div", { className: `demand__col${isPeak ? " demand__col--peak" : ""}`, attrs: { title: `${labels[index] || ""} · ${entries[index] || 0} in, ${exits[index] || 0} out` } }, [
        el("span", {
          className: "demand__in",
          style: { height: `${Math.max(1, Math.round(((entries[index] || 0) / scale) * 100))}%` },
        }),
        el("span", {
          className: "demand__out",
          style: { height: `${Math.max(0.5, Math.round(((exits[index] || 0) / scale) * 45))}%` },
        }),
      ]),
    );
  }

  const axis = el("div", { className: "demand__axis" }, labels.map((label, index) =>
    el("span", { className: "demand__tick", textContent: index % 3 === 0 ? (label || "").slice(0, 2) : "" }),
  ));

  host.append(
    chart,
    axis,
    el("div", { className: "demand-legend" }, [
      el("span", { className: "demand-legend__key" }, [el("span", { className: "demand-legend__swatch" }), "entries"]),
      el("span", { className: "demand-legend__key" }, [el("span", { className: "demand-legend__swatch demand-legend__swatch--out" }), "exits"]),
      el("span", { className: "demand-legend__key" }, [el("span", { className: "demand-legend__swatch demand-legend__swatch--peak" }), "peak window"]),
    ]),
  );
}

function renderTiers(data, host) {
  if (!host) return;
  clear(host);

  const tiers = data.tiers || [];
  const meta = document.getElementById("tierMeta");
  if (meta) meta.textContent = data.window_days ? `last ${data.window_days} days` : "";

  if (!tiers.length) {
    host.append(emptyState({ title: "No tier data", body: "" }));
    return;
  }

  const list = el("ul", { className: "tiers" });

  for (const tier of tiers) {
    list.append(
      el("li", { className: "tier-row" }, [
        el("span", { className: "tier-row__name", textContent: `${tier.tier} · ${tier.bays}` }),
        el("span", { className: "tier-row__track" }, [
          el("span", {
            className: `tier-row__fill tier-row__fill--${tier.tier}`,
            style: { width: `${Math.round((tier.utilisation_24h || 0) * 100)}%` },
          }),
        ]),
        el("span", {
          className: "tier-row__value",
          textContent: `${Math.round((tier.utilisation_24h || 0) * 100)}%`,
        }),
      ]),
    );
  }

  const sessions = data.sessions || {};
  host.append(
    list,
    el("p", {
      className: "chart-card__meta",
      textContent: `${sessions.active || 0} active · ${sessions.completed || 0} completed · ${sessions.cancelled || 0} cancelled`,
    }),
  );
}

/** @returns {Promise<void>} */
export async function refresh() {
  if (loading) return;
  loading = true;

  const dwellHost = document.getElementById("dwellChart");
  const demandHost = document.getElementById("demandChart");
  const tierHost = document.getElementById("tierChart");

  try {
    const data = await api.analytics();
    renderKpis(data);
    renderDwell(data, dwellHost);
    renderDemand(data, demandHost);
    renderTiers(data, tierHost);
  } catch (error) {
    for (const host of [dwellHost, demandHost, tierHost]) {
      if (!host) continue;
      clear(host);
      host.append(
        errorState({
          title: "Couldn't load analytics",
          body: error instanceof Error ? error.message : "Unknown error",
          onRetry: refresh,
        }),
      );
    }
  } finally {
    loading = false;
  }
}

/** @param {any} _ctx */
export function mount(_ctx) {
  void refresh();
}

export function activate() {
  return refresh();
}
