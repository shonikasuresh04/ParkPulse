/**
 * ParkPulse — DataTable
 *
 * A server-paginated table: the browser never holds the whole dataset, it
 * asks for one page at a time and the server owns the ordering. Sorting is a
 * round trip too, so what the operator sees is what the database says.
 *
 * Rows have a fixed height, including the skeleton placeholder, so loading a
 * page never nudges the layout.
 */

import { el, clear, errorState, emptyState } from "../dom.js";

/**
 * @typedef {Object} Column
 * @property {string} key
 * @property {string} label
 * @property {boolean} [sortable]
 * @property {string} [sortKey]      server-side column name, defaults to key
 * @property {'start'|'end'} [align]
 * @property {(row: any) => Node|string} [render]
 * @property {string} [className]
 */

/**
 * @typedef {Object} DataTableOptions
 * @property {string} caption
 * @property {Column[]} columns
 * @property {(query: {page: number, pageSize: number, sort: string, dir: 'asc'|'desc', query: string}) => Promise<{rows: any[], total: number}>} fetchPage
 * @property {(row: any) => string|number} [rowKey]
 * @property {number} [pageSize]
 * @property {string} [initialSort]
 * @property {'asc'|'desc'} [initialDir]
 * @property {boolean} [searchable]
 * @property {string} [searchPlaceholder]
 * @property {string} [searchLabel]
 * @property {string} [searchId]
 * @property {Node[]} [actions]        extra controls rendered in the toolbar
 * @property {(row: any) => void} [onRowClick]
 * @property {string} [emptyTitle]
 * @property {string} [emptyBody]
 * @property {string} [rowClass]
 */

/** @param {DataTableOptions} options */
export function createDataTable(options) {
  const {
    caption,
    columns,
    fetchPage,
    rowKey = (row) => row.id,
    pageSize = 25,
    initialSort = "",
    initialDir = "desc",
    searchable = true,
    searchPlaceholder = "Search",
    searchLabel = "Search",
    searchId = "tableSearch",
    actions = [],
    onRowClick,
    emptyTitle = "Nothing matched",
    emptyBody = "Adjust the filters and try again.",
    rowClass,
  } = options;

  let page = 0;
  let sort = initialSort;
  let dir = /** @type {'asc'|'desc'} */ (initialDir);
  let query = "";
  let total = 0;
  let rows = [];
  let loading = true;
  let failure = /** @type {Error|null} */ (null);
  let token = 0;

  /* --- chrome --------------------------------------------------------- */

  const searchInput = el("input", {
    className: "input data-table__search",
    attrs: {
      type: "search",
      id: searchId,
      placeholder: searchPlaceholder,
      "aria-label": searchLabel,
      autocomplete: "off",
      spellcheck: "false",
    },
    on: {
      input: debounce(() => {
        query = searchInput.value.trim();
        refresh({ resetPage: true });
      }, 220),
      keydown: (event) => {
        if (/** @type {KeyboardEvent} */ (event).key === "Enter") {
          query = searchInput.value.trim();
          refresh({ resetPage: true });
        }
      },
    },
  });

  const toolbar = el("div", { className: "data-table__bar" }, [
    searchable
      ? el("div", { className: "data-table__field" }, [
          el("span", { className: "data-table__field-label", textContent: searchLabel }),
          searchInput,
        ])
      : "",
    actions.length ? el("div", { className: "data-table__actions" }, actions) : "",
  ]);

  const thead = el("thead");
  const headRow = el("tr");

  for (const column of columns) {
    const sortable = column.sortable !== false && column.key !== "actions";
    const alignClass = column.align === "end" ? " is-numeric" : "";

    if (!sortable) {
      headRow.append(
        el("th", {
          className: `${alignClass}`.trim(),
          attrs: { scope: "col" },
          textContent: column.label,
        }),
      );
      continue;
    }

    const sortKey = column.sortKey || column.key;
    const button = el("button", {
      className: "data-table__sort",
      attrs: { type: "button" },
      dataset: { key: sortKey },
      on: {
        click: () => {
          if (sort === sortKey) {
            dir = dir === "asc" ? "desc" : "asc";
          } else {
            sort = sortKey;
            dir = "asc";
          }
          refresh({ resetPage: true });
        },
      },
    }, [
      el("span", { textContent: column.label }),
      el("span", { className: "data-table__arrow", attrs: { "aria-hidden": "true" } }),
    ]);

    headRow.append(
      el("th", {
        className: alignClass.trim(),
        attrs: { scope: "col", "data-sort-key": sortKey },
      }, [button]),
    );
  }

  thead.append(headRow);

  const tbody = el("tbody");
  const table = el("table", { className: "table table--fixed" }, [thead, tbody]);
  const tableWrap = el("div", { className: "table-wrap data-table__scroll" }, [table]);

  const rangeLabel = el("p", {
    className: "data-table__range",
    attrs: { "aria-live": "polite" },
    textContent: "Loading…",
  });

  const prev = el("button", {
    className: "btn btn--outline btn--sm",
    attrs: { type: "button" },
    textContent: "Previous",
    on: { click: () => { page = Math.max(0, page - 1); refresh(); } },
  });

  const next = el("button", {
    className: "btn btn--outline btn--sm",
    attrs: { type: "button" },
    textContent: "Next",
    on: { click: () => { page += 1; refresh(); } },
  });

  const pager = el("div", { className: "data-table__pager" }, [
    rangeLabel,
    el("div", { className: "data-table__pager-buttons" }, [prev, next]),
  ]);

  // The body is a real container: rows replace its contents, so the toolbar
  // and pager never re-render (and never move) while a page loads.
  const body = el("div", { className: "data-table__body" }, [tableWrap]);
  const root = el("section", { className: "data-table" }, [toolbar, body, pager]);

  /* --- rendering ------------------------------------------------------ */

  function renderHeadState() {
    for (const th of Array.from(headRow.children)) {
      const key = /** @type {HTMLElement} */ (th).dataset.sortKey;
      if (!key) continue;
      th.setAttribute(
        "aria-sort",
        sort === key ? (dir === "asc" ? "ascending" : "descending") : "none",
      );
    }
  }

  function renderSkeleton() {
    clear(tbody);
    for (let i = 0; i < Math.min(pageSize, 8); i += 1) {
      const row = el("tr", { className: "data-table__skeleton" });
      for (const column of columns) {
        row.append(
          el("td", {}, [
            el("span", {
              className: `skeleton skeleton--line${column.align === "end" ? " skeleton--short" : ""}`,
            }),
          ]),
        );
      }
      tbody.append(row);
    }
    body.replaceChildren(tableWrap);
  }

  function renderRows() {
    clear(tbody);

    if (failure) {
      body.replaceChildren(
        errorState({ title: "Couldn't load this table", body: failure.message, onRetry: () => refresh() }),
      );
      rangeLabel.textContent = "—";
      prev.disabled = true;
      next.disabled = true;
      return;
    }

    if (!rows.length) {
      body.replaceChildren(emptyState({ title: emptyTitle, body: emptyBody }));
      rangeLabel.textContent = "0 records";
      prev.disabled = true;
      next.disabled = true;
      return;
    }

    body.replaceChildren(tableWrap);

    for (const row of rows) {
      const tr = el("tr", {
        dataset: { key: String(rowKey(row)) },
        className: ["data-table__row", rowClass ? rowClass(row) : ""].filter(Boolean).join(" "),
        attrs: onRowClick
          ? { tabindex: "0", role: "button", "aria-label": `Open ${rowKey(row)}` }
          : {},
      });

      if (onRowClick) {
        tr.addEventListener("click", () => onRowClick(row));
        tr.addEventListener("keydown", (event) => {
          const keyboard = /** @type {KeyboardEvent} */ (event);
          if (keyboard.key === "Enter" || keyboard.key === " ") {
            keyboard.preventDefault();
            onRowClick(row);
          }
        });
      }

      for (const column of columns) {
        const cell = el("td", {
          className: [column.align === "end" ? "is-numeric" : "", column.className || ""]
            .filter(Boolean)
            .join(" "),
        });

        if (column.key === "actions") {
          cell.className = "data-table__cell-actions";
          if (typeof column.render === "function") cell.append(column.render(row));
        } else if (typeof column.render === "function") {
          const rendered = column.render(row);
          if (rendered instanceof Node) cell.append(rendered);
          else cell.textContent = rendered === null || rendered === undefined ? "—" : String(rendered);
        } else {
          const value = row[column.key];
          cell.textContent = value === null || value === undefined || value === "" ? "—" : String(value);
        }

        tr.append(cell);
      }

      tbody.append(tr);
    }

    const first = page * pageSize + 1;
    const last = page * pageSize + rows.length;
    rangeLabel.textContent = `${first}–${last} of ${total}`;

    prev.disabled = page === 0;
    next.disabled = (page + 1) * pageSize >= total;
  }

  async function refresh({ resetPage = false } = {}) {
    if (resetPage) page = 0;
    const mine = ++token;
    loading = true;
    failure = null;
    renderHeadState();
    renderSkeleton();
    prev.disabled = true;
    next.disabled = true;

    try {
      const result = await fetchPage({ page, pageSize, sort, dir, query });
      if (mine !== token) return; // a newer request already won
      rows = Array.isArray(result.rows) ? result.rows : [];
      total = Number(result.total) || rows.length;

      // If filters shrank the set beneath the current page, step back.
      if (!rows.length && page > 0) {
        page = Math.max(0, Math.ceil(total / pageSize) - 1);
        return refresh();
      }
    } catch (error) {
      if (mine !== token) return;
      rows = [];
      total = 0;
      failure = /** @type {Error} */ (error);
    } finally {
      if (mine === token) {
        loading = false;
        renderRows();
      }
    }
  }

  return {
    element: root,
    refresh,
    /** @param {string} text */
    setQuery(text) {
      query = text;
      searchInput.value = text;
      return refresh({ resetPage: true });
    },
    get loading() {
      return loading;
    },
  };
}

/** @param {() => void} fn @param {number} wait */
function debounce(fn, wait) {
  let timer = 0;
  return () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(fn, wait);
  };
}
