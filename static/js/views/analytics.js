/**
 * ParkPulse — view 03: analytics
 * The chart has two honest series: what the ledger recorded, and what the
 * model expects. They are never blended into one "AI" graphic.
 */

import { renderBarChart } from "../components/chart.js";
import { setText } from "../dom.js";
import {
  actualSeries,
  forecastSeries,
  loadAnalytics,
  loadPrediction,
  setSeries,
  state,
} from "../store.js";
import { demandValue, percent } from "../format.js";

export function mount() {
  document.querySelectorAll("[data-series]").forEach((button) => {
    button.addEventListener("click", () => {
      const series = button.getAttribute("data-series");
      if (series) setSeries(/** @type {any} */ (series));
    });
  });
}

/** @param {typeof state} s */
export function render(s) {
  renderKpis(s);
  renderChart(s);
  renderModel(s);
  renderTabs(s);
}

/** @param {typeof state} s */
function renderKpis(s) {
  const analytics = s.analytics;
  const ready = s.analyticsStatus === "ready" && Boolean(analytics);

  const total = analytics?.total_slots ?? s.totalBays;
  const occupied = analytics?.occupied_slots ?? 0;
  const available = analytics?.available_slots ?? 0;

  setText("anTotal", ready ? String(total) : "–");
  setText("anOccupied", ready ? String(occupied) : "–");
  setText("anOccupiedSub", ready ? `${percent(occupied, total)}% of capacity` : "—");
  setText("anAvailable", ready ? String(available) : "–");
  setText("anAvailableSub", ready ? (available === 0 ? "Lot full" : `${percent(available, total)}% free`) : "—");
  setText("anCancelled", ready ? String(analytics?.cancelled_bookings ?? 0) : "–");
  setText("anRecords", ready ? String(analytics?.total_completed_records ?? 0) : "–");
}

/** @param {typeof state} s */
function renderChart(s) {
  const chart = document.getElementById("mainChart");
  if (!chart) return;

  if (s.analyticsStatus === "error" && s.series === "actual") {
    chart.dataset.signature = "";
    chart.replaceChildren();
    const retry = document.createElement("button");
    retry.className = "btn btn--outline btn--sm";
    retry.type = "button";
    retry.textContent = "Retry analytics";
    retry.addEventListener("click", () => {
      chart.dataset.signature = "";
      void loadAnalytics();
    });

    const wrap = document.createElement("div");
    wrap.className = "chart__empty";
    const title = document.createElement("strong");
    title.textContent = s.analyticsError || "Analytics are unavailable.";
    wrap.append(title, retry);
    chart.append(wrap);
    return;
  }

  if (s.series === "actual") {
    setText("chartKicker", "Hourly activity");
    setText("chartTitle", "Check-outs by hour");
    setText("chartFootnote", "Counts grouped by the hour a booking was released.");

    renderBarChart(chart, {
      data: actualSeries(s),
      variant: "actual",
      unit: "check-outs",
      emptyMessage: "No released bookings yet",
      emptyHint: "Release a bay to write the first ledger entry — the model needs five.",
    });
    return;
  }

  const prediction = s.prediction;
  const hasModel = Boolean(prediction?.success);

  setText("chartKicker", "Model output");
  setText("chartTitle", "Predicted demand by hour");
  setText(
    "chartFootnote",
    hasModel
      ? "Linear regression over hour-of-day; the red column is the predicted peak."
      : "The model needs at least five records across two different hours.",
  );

  renderBarChart(chart, {
    data: hasModel ? forecastSeries(s) : Array.from({ length: 24 }, (_, hour) => ({ hour, value: 0 })),
    variant: "forecast",
    peakHour: hasModel ? Number(prediction?.peak_hour) : null,
    unit: "bookings",
    emptyMessage: s.predictionStatus === "error" ? "Forecast unavailable" : "Model not ready",
    emptyHint:
      s.predictionStatus === "error"
        ? s.predictionError
        : prediction?.message || "Bookings will feed the model as they accumulate.",
  });
}

/** @param {typeof state} s */
function renderModel(s) {
  const prediction = s.prediction;
  const hasModel = Boolean(prediction?.success);

  setText("anPeakHour", hasModel ? prediction?.peak_hour_formatted ?? "—" : "—");
  setText(
    "anPeakDemand",
    hasModel ? `${demandValue(prediction?.peak_demand ?? 0)} bookings` : "—",
  );
  setText("anQuietest", hasModel ? prediction?.quietest_hour_formatted ?? "—" : "—");
  setText("anLevel", hasModel ? String(prediction?.demand_level ?? "—") : "Insufficient data");

  const note = document.getElementById("anRecommendation");
  if (!note) return;

  note.className = "note";

  if (s.predictionStatus === "error") {
    note.className = "note state--error";
    note.textContent = s.predictionError || "The demand model is unavailable right now.";
    const retry = document.createElement("button");
    retry.className = "btn btn--outline btn--sm";
    retry.type = "button";
    retry.textContent = "Retry model";
    retry.addEventListener("click", () => void loadPrediction());
    if (!note.querySelector("button")) {
      note.append(document.createElement("br"), retry);
    }
    return;
  }

  if (s.predictionStatus === "loading" && !hasModel) {
    note.textContent = "Reading booking history…";
    return;
  }

  note.textContent = hasModel
    ? prediction?.recommendation ?? "Forecast ready."
    : prediction?.message ||
      "Not enough booking records yet. The model trains on released and cancelled bookings.";
}

/** @param {typeof state} s */
function renderTabs(s) {
  document.querySelectorAll("[data-series]").forEach((button) => {
    button.setAttribute(
      "aria-pressed",
      button.getAttribute("data-series") === s.series ? "true" : "false",
    );
  });
}
