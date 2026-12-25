/**
 * ParkPulse — DOM helpers
 * A tiny element factory plus the shared loading / empty / error states.
 * No framework: native DOM, no innerHTML with interpolated data.
 */

/**
 * @param {string} tag
 * @param {Record<string, any>} [props] className, textContent, dataset, attrs, on, style…
 * @param {Array<Node|string|null|undefined>} [children]
 * @returns {HTMLElement}
 */
export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  const { className, textContent, dataset, attrs, on, style, ...rest } = props;

  if (className) node.className = className;
  if (textContent !== undefined) node.textContent = String(textContent);

  if (dataset) {
    for (const [key, value] of Object.entries(dataset)) {
      if (value !== undefined && value !== null) node.dataset[key] = String(value);
    }
  }

  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null || value === false) continue;
      node.setAttribute(key, value === true ? "" : String(value));
    }
  }

  if (typeof style === "string" && style) {
    node.style.cssText = style;
  } else if (style) {
    Object.assign(node.style, style);
  }

  if (on) {
    for (const [event, handler] of Object.entries(on)) {
      node.addEventListener(event, /** @type {EventListener} */ (handler));
    }
  }

  for (const [key, value] of Object.entries(rest)) {
    // @ts-ignore — deliberate escape hatch for element properties.
    node[key] = value;
  }

  append(node, children);
  return node;
}

/** @param {Element} parent @param {Array<Node|string|null|undefined>} children */
export function append(parent, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    parent.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
}

/** @param {Document|Element} [root] @returns {any} */
export const qs = (selector, root = document) => root.querySelector(selector);

/** @param {string} selector @param {Document|Element} [root] @returns {any[]} */
export const qsa = (selector, root = document) => Array.from(root.querySelectorAll(selector));

/** Set textContent only when it actually changed (keeps the DOM quiet). */
export function setText(nodeOrId, value) {
  const node =
    typeof nodeOrId === "string" ? document.getElementById(nodeOrId) : nodeOrId;
  if (!node) return;
  const next = value === null || value === undefined ? "" : String(value);
  if (node.textContent !== next) node.textContent = next;
}

/** @param {Element|null|undefined} node */
export function clear(node) {
  if (node) node.replaceChildren();
}

/* --- Shared states ---------------------------------------------------- */

/** @param {{title?: string, body?: string, action?: {label: string, onClick: () => void}, tone?: 'quiet'|'error'}} [options] */
export function emptyState(options = {}) {
  const { title = "Nothing here yet", body = "", action, tone = "quiet" } = options;

  const node = el("div", {
    className: `state${tone === "error" ? " state--error" : ""}`,
  });

  node.append(
    el("p", { className: "state__title", textContent: title }),
    body ? el("p", { className: "state__body", textContent: body }) : "",
  );

  if (action) {
    const button = el("button", {
      className: "btn btn--outline btn--sm",
      textContent: action.label,
      attrs: { type: "button" },
      on: { click: action.onClick },
    });
    node.append(el("div", { className: "state__actions" }, [button]));
  }

  return node;
}

/** @param {{title?: string, body?: string, onRetry?: () => void}} [options] */
export function errorState(options = {}) {
  const { title = "Couldn't load this panel", body = "", onRetry } = options;

  return emptyState({
    title,
    body,
    tone: "error",
    action: onRetry ? { label: "Retry", onClick: onRetry } : undefined,
  });
}

/** Skeleton rows that mirror the real row height, so nothing jumps. */
export function skeletonRows(count = 3, className = "skeleton--line") {
  const wrap = el("div", { className: "state" });
  for (let i = 0; i < count; i += 1) {
    wrap.append(el("span", { className: `skeleton ${className}` }));
  }
  return wrap;
}

/** Inline SVG icon from a path description. */
export function icon(pathData, viewBox = "0 0 16 16") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", pathData);
  svg.append(path);
  return svg;
}
