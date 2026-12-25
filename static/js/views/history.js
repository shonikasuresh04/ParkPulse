/**
 * ParkPulse — view 04: history
 * A ledger, not a gallery: sticky header, monospaced stamps, tabular durations,
 * and a filter that survives the 15-second refresh.
 */

import { toast } from "../components/toast.js";
import { clear, el, setText } from "../dom.js";
import { durationBetween, plateDisplay, stampLabel } from "../format.js";
import { loadHistory, state } from "../store.js";

let query = "";
/** @type {'all'|'completed'|'cancelled'} */
let statusFilter = "all";

/** @type {HTMLInputElement|null} */
let searchInput = null;
/** @type {HTMLSelectElement|null} */
let statusSelect = null;

let bodySignature = "";

export function mount() {
  searchInput = /** @type {HTMLInputElement|null} */ (document.getElementById("historySearch"));
  statusSelect = /** @type {HTMLSelectElement|null} */ (document.getElementById("historyStatus"));

  searchInput?.addEventListener("input", () => {
    query = searchInput?.value.trim().toUpperCase() ?? "";
    bodySignature = "";
    render(state);
  });

  statusSelect?.addEventListener("change", () => {
    statusFilter = /** @type {any} */ (statusSelect?.value ?? "all");
    bodySignature = "";
    render(state);
  });

  document.getElementById("historyExport")?.addEventListener("click", () => {
    exportCsv(filteredRecords(state));
  });
}

/** @param {typeof state} s */
export function render(s) {
  const body = document.getElementById("historyBody");
  if (!body) return;

  const all = s.history;
  const rows = filteredRecords(s);

  setText(
    "historyCount",
    s.historyStatus === "ready" ? `${all.length} record${all.length === 1 ? "" : "s"}` : "—",
  );

  const signature = [
    s.historyStatus,
    s.historyError,
    query,
    statusFilter,
    rows.map((row) => `${row.id}:${row.status}`).join(","),
  ].join("|");

  if (signature === bodySignature) return;
  bodySignature = signature;

  clear(body);

  if (s.historyStatus === "error") {
    body.append(
      tableMessage(
        "History didn't load",
        s.historyError || "The lot service did not answer.",
        "Retry",
        () => {
          bodySignature = "";
          void loadHistory();
        },
      ),
    );
    setText("historySummary", "—");
    return;
  }

  if (s.historyStatus !== "ready" && all.length === 0) {
    const cell = el("td", { attrs: { colspan: "7" } });
    const wrap = el("div", { className: "state" });
    for (let i = 0; i < 3; i += 1) {
      wrap.append(el("span", { className: "skeleton skeleton--line" }));
    }
    cell.append(wrap);
    body.append(el("tr", {}, [cell]));
    return;
  }

  if (all.length === 0) {
    body.append(
      tableMessage(
        "No records yet",
        "The ledger fills up as bookings are released or cancelled.",
        "Refresh",
        () => {
          bodySignature = "";
          void loadHistory();
        },
      ),
    );
    setText("historySummary", "0 records");
    return;
  }

  if (rows.length === 0) {
    body.append(
      tableMessage(
        "No records match this filter",
        `Nothing matches ${query ? `“${query}”` : "the current status"}${statusFilter !== "all" ? ` with status ${statusFilter}` : ""}.`,
        "Clear filters",
        () => {
          query = "";
          statusFilter = "all";
          if (searchInput) searchInput.value = "";
          if (statusSelect) statusSelect.value = "all";
          bodySignature = "";
          render(state);
        },
      ),
    );
    setText("historySummary", `0 of ${all.length} records`);
    return;
  }

  for (const record of rows) {
    const isCancelled = String(record.status).toLowerCase() === "cancelled";

    body.append(
      el("tr", {}, [
        el("td", { className: "cell-plate", textContent: plateDisplay(record.vehicle_number) }),
        el("td", { className: "cell-num", textContent: `P${String(record.slot_number).padStart(2, "0")}` }),
        el("td", {
          className: "cell-muted",
          textContent: record.vehicle_type ? capitalise(record.vehicle_type) : "—",
        }),
        el("td", { className: "cell-muted", textContent: stampLabel(record.booking_time) }),
        el("td", { className: "cell-muted", textContent: stampLabel(record.exit_time) }),
        el("td", {}, [
          el("span", {
            className: isCancelled ? "badge badge--accent" : "badge badge--outline",
            textContent: record.status,
          }),
        ]),
        el("td", {
          className: "cell-num cell-end",
          textContent: durationBetween(record.booking_time, record.exit_time),
        }),
      ]),
    );
  }

  const cancelled = rows.filter((row) => String(row.status).toLowerCase() === "cancelled").length;
  setText(
    "historySummary",
    `${rows.length} of ${all.length} records · ${cancelled} cancelled`,
  );
}

/** @param {typeof state} s */
function filteredRecords(s) {
  return s.history.filter((record) => {
    if (query && !String(record.vehicle_number).toUpperCase().includes(query)) return false;

    const isCancelled = String(record.status).toLowerCase() === "cancelled";
    if (statusFilter === "cancelled" && !isCancelled) return false;
    if (statusFilter === "completed" && isCancelled) return false;

    return true;
  });
}

/**
 * @param {string} title
 * @param {string} body
 * @param {string} actionLabel
 * @param {() => void} onAction
 */
function tableMessage(title, body, actionLabel, onAction) {
  const cell = el("td", { attrs: { colspan: "7" } });
  const wrap = el("div", { className: "state" }, [
    el("p", { className: "state__title", textContent: title }),
    el("p", { className: "state__body", textContent: body }),
    el("div", { className: "state__actions" }, [
      el("button", {
        className: "btn btn--outline btn--sm",
        textContent: actionLabel,
        attrs: { type: "button" },
        on: { click: onAction },
      }),
    ]),
  ]);
  cell.append(wrap);
  return el("tr", {}, [cell]);
}

/** @param {import('../api.js').HistoryRecord[]} rows */
function exportCsv(rows) {
  if (rows.length === 0) {
    toast("Nothing to export with the current filters.", { type: "error" });
    return;
  }

  const header = ["vehicle_number", "bay", "vehicle_class", "booked_utc", "released_utc", "status", "released_local"];
  const lines = rows.map((row) =>
    [
      row.vehicle_number,
      `P${String(row.slot_number).padStart(2, "0")}`,
      row.vehicle_type ?? "",
      row.booking_time,
      row.exit_time,
      row.status,
      stampLabel(row.exit_time),
    ]
      .map(csvCell)
      .join(","),
  );

  const csv = [header.join(","), ...lines].join("\r\n");
  const blob = new Blob([`\ufeff${csv}`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);

  const link = document.createElement("a");
  link.href = url;
  link.download = `parkpulse-history-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);

  toast(`Exported ${rows.length} record${rows.length === 1 ? "" : "s"}.`, {
    type: "success",
    hint: "CSV · comma separated",
  });
}

/** @param {string} value */
function capitalise(value) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** @param {unknown} value */
function csvCell(value) {
  const text = String(value ?? "");
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
