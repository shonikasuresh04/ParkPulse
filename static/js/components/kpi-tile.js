/**
 * ParkPulse — KpiTile
 *
 * One number, its label, and the shape of the last 24 hours behind it. The
 * sparkline is drawn as plain SVG with a monotone path; no library, no canvas,
 * no animation. The number uses tabular figures so tiles do not jitter as
 * values change.
 */

import { el } from "../dom.js";

/**
 * @param {number[]} values
 * @param {{width?: number, height?: number}} [box]
 * @returns {SVGElement}
 */
function sparkline(values, box = {}) {
  const { width = 132, height = 28 } = box;
  const series = Array.isArray(values) ? values.filter((v) => Number.isFinite(v)) : [];

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("class", "kpi__spark");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("preserveAspectRatio", "none");

  if (series.length < 2) return svg;

  const max = Math.max(...series);
  const min = Math.min(...series);
  const span = max - min || 1;
  const step = width / (series.length - 1);
  const pad = 2;

  /** @type {string[]} */
  const points = series.map((value, index) => {
    const x = index * step;
    const y = height - pad - ((value - min) / span) * (height - pad * 2);
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  });

  const line = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
  line.setAttribute("points", points.join(" "));
  line.setAttribute("fill", "none");
  line.setAttribute("vector-effect", "non-scaling-stroke");
  line.setAttribute("class", "kpi__spark-line");

  const areaPoints = `0,${height} ${points.join(" ")} ${width},${height}`;
  const area = document.createElementNS("http://www.w3.org/2000/svg", "polygon");
  area.setAttribute("points", areaPoints);
  area.setAttribute("class", "kpi__spark-area");

  svg.append(area, line);
  return svg;
}

/**
 * @param {{
 *   label: string,
 *   value: string|number,
 *   unit?: string,
 *   detail?: string,
 *   trend?: number[],
 *   tone?: 'default'|'accent',
 *   caption?: string,
 *   footnote?: string
 * }} options
 */
export function createKpiTile(options) {
  const {
    label,
    value,
    unit = "",
    detail = "",
    trend = [],
    tone = "default",
    caption = "",
    footnote = "",
  } = options;

  const valueNode = el("p", { className: "kpi__value" }, [
    el("span", { className: "kpi__number", textContent: value }),
    unit ? el("span", { className: "kpi__unit", textContent: unit }) : "",
  ]);

  const figure = el("figure", { className: `kpi kpi--${tone}` }, [
    el("figcaption", { className: "kpi__label" }, [
      el("span", { textContent: label }),
      caption ? el("span", { className: "kpi__caption", textContent: caption }) : "",
    ]),
    valueNode,
    detail ? el("p", { className: "kpi__detail", textContent: detail }) : "",
    trend && trend.length ? sparkline(trend) : "",
    footnote ? el("p", { className: "kpi__footnote", textContent: footnote }) : "",
  ]);

  return {
    element: figure,
    /**
     * @param {{value?: string|number, detail?: string, trend?: number[]}} next
     */
    update(next = {}) {
      if (next.value !== undefined) {
        valueNode.firstElementChild.textContent = String(next.value);
      }
      if (next.detail !== undefined) {
        const node = figure.querySelector(".kpi__detail");
        if (node) node.textContent = next.detail;
      }
      if (Array.isArray(next.trend)) {
        const current = figure.querySelector(".kpi__spark");
        const fresh = sparkline(next.trend);
        if (current) current.replaceWith(fresh);
        else figure.append(fresh);
      }
    },
  };
}
