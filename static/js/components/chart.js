/**
 * ParkPulse — bar chart
 * Hand-rolled with plain DOM: 24 equal columns, hairline gridlines, tabular
 * axis. No chart dependency, no canvas, no re-animation when the data is
 * unchanged (polling every 15s must not make the console twitch).
 */

import { el, clear } from "../dom.js";
import { demandValue, hourLabel, hourTick } from "../format.js";

/** Round an axis maximum up to a readable number. @param {number} value */
function niceMax(value) {
  if (value <= 4) return 4;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const scaled = value / magnitude;
  const step = scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 5 ? 5 : 10;
  return step * magnitude;
}

/**
 * @param {HTMLElement|null} root
 * @param {{
 *   data: Array<{hour: number, value: number}>,
 *   variant: 'actual'|'forecast',
 *   peakHour?: number|null,
 *   unit: string,
 *   emptyMessage: string,
 *   emptyHint?: string
 * }} options
 */
export function renderBarChart(root, options) {
  if (!root) return;

  const { data, variant, peakHour = null, unit, emptyMessage, emptyHint } = options;

  const values = data.map((point) => Math.max(0, Number(point.value) || 0));
  const max = Math.max(...values, 0);
  const total = values.reduce((sum, value) => sum + value, 0);

  const signature = `${variant}|${values.join(",")}|${peakHour}`;
  if (root.dataset.signature === signature) return;
  root.dataset.signature = signature;

  clear(root);

  if (values.every((value) => value === 0)) {
    root.append(
      el("div", { className: "chart__empty" }, [
        el("strong", { textContent: emptyMessage }),
        emptyHint ? el("span", { textContent: emptyHint }) : "",
      ]),
    );
    root.removeAttribute("role");
    root.removeAttribute("aria-label");
    return;
  }

  const axisMax = niceMax(max);
  const peak =
    peakHour !== null && peakHour !== undefined
      ? peakHour
      : data[values.indexOf(max)]?.hour ?? null;
  const nowHour = new Date().getHours();

  /* --- Axis ---------------------------------------------------------- */
  const axis = el("div", { className: "chart__axis", attrs: { "aria-hidden": "true" } });
  for (const fraction of [1, 0.75, 0.5, 0.25, 0]) {
    axis.append(el("span", { textContent: formatAxis(axisMax * fraction) }));
  }

  /* --- Bars ---------------------------------------------------------- */
  const bars = el("div", { className: "chart__bars", attrs: { "aria-hidden": "true" } });
  const xaxis = el("div", { className: "chart__xaxis", attrs: { "aria-hidden": "true" } });

  for (const point of data) {
    const value = Number(point.value) || 0;
    const height = Math.max((value / axisMax) * 100, value > 0 ? 2 : 0.6);

    const barClass =
      variant === "forecast"
        ? `chart__bar chart__bar--forecast${point.hour === peak ? " chart__bar--accent" : ""}${
            point.hour === nowHour && point.hour !== peak ? " chart__bar--now" : ""
          }`
        : `chart__bar${point.hour === peak ? " chart__bar--accent" : ""}`;

    bars.append(
      el(
        "div",
        {
          className: "chart__col",
          attrs: {
            title:
              variant === "forecast"
                ? `${hourLabel(point.hour)} — ${demandValue(value)} ${unit}`
                : `${hourLabel(point.hour)} — ${value} ${unit}`,
          },
        },
        [el("div", { className: barClass, style: { height: `${height}%` } })],
      ),
    );

    xaxis.append(
      el("span", {
        textContent: point.hour % 3 === 0 ? hourTick(point.hour) : "",
      }),
    );
  }

  const summary =
    variant === "forecast"
      ? `Predicted demand by hour. Peak at ${hourLabel(peak)} with ${demandValue(
          values[data.findIndex((point) => point.hour === peak)] ?? 0,
        )} ${unit}.`
      : `Released bookings by hour. Peak at ${hourLabel(peak)} with ${max} ${unit}; ${total} in total.`;

  root.setAttribute("role", "img");
  root.setAttribute("aria-label", summary);

  // The root carries role="img" + aria-label, so the summary is announced
  // once; the bars themselves are aria-hidden.
  root.append(
    el("div", { className: "chart" }, [
      axis,
      el("div", {}, [el("div", { className: "chart__plot" }, [bars]), xaxis]),
    ]),
  );
}

/** @param {number} value */
function formatAxis(value) {
  if (value >= 10) return String(Math.round(value));
  return (Math.round(value * 10) / 10).toFixed(value % 1 === 0 ? 0 : 1);
}
