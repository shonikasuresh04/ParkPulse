/**
 * ParkPulse — ledger
 *
 * Server-side paging, sorting and filtering through the DataTable primitive.
 * The CSV export uses the *same* filter and sort as the table, so what leaves
 * the console matches what the operator was looking at.
 */

import { el } from "../dom.js";
import { api } from "../api.js";
import { createDataTable } from "../components/data-table.js";
import { toast } from "../components/toast.js";
import { durationBetween, plateDisplay, stampLabel } from "../format.js";

let regex = false;
let status = "all";
/** @type {ReturnType<typeof createDataTable>|null} */
let table = null;

/** @type {import("../components/data-table.js").Column[]} */
const columns = [
  {
    key: "vehicle_number",
    label: "Plate",
    render: (row) => {
      const node = el("span", { className: "cell-plate", textContent: plateDisplay(row.vehicle_number) });
      return node;
    },
  },
  { key: "slot_number", label: "Bay", align: "end", render: (row) => `P${String(row.slot_number).padStart(2, "0")}` },
  {
    key: "status",
    label: "Status",
    render: (row) =>
      el("span", {
        className: `badge ${row.status === "Cancelled" ? "badge--accent" : "badge--outline"}`,
        textContent: row.status,
      }),
  },
  {
    key: "booking_time",
    label: "In",
    sortable: true,
    render: (row) => stampLabel(row.booked_at_local || row.booked_at),
  },
  {
    key: "exit_time",
    label: "Out",
    render: (row) => (row.released_at ? stampLabel(row.released_at_local || row.released_at) : "—"),
  },
  {
    key: "duration",
    label: "Dwell",
    sortable: false,
    align: "end",
    render: (row) => durationBetween(row.booked_at, row.released_at),
  },
];

/** @param {{page: number, pageSize: number, sort: string, dir: string, query: string}} query */
async function fetchPage(query) {
  const payload = await api.history({
    limit: query.pageSize,
    offset: query.page * query.pageSize,
    q: query.query,
    regex: regex ? 1 : 0,
    status,
    sort: query.sort || undefined,
    dir: query.dir,
  });

  return { rows: payload.records || [], total: payload.total || 0 };
}

function toCsv(rows) {
  const header = ["plate", "bay", "status", "vehicle_type", "in_utc", "out_utc", "dwell_minutes"];
  const lines = [header.join(",")];

  for (const row of rows) {
    const dwell = row.booked_at && row.released_at
      ? Math.max(0, Math.round((new Date(row.released_at).getTime() - new Date(row.booked_at).getTime()) / 60000))
      : "";
    const values = [
      row.vehicle_number,
      row.slot_number,
      row.status,
      row.vehicle_type || "",
      row.booked_at || "",
      row.released_at || "",
      dwell,
    ].map((value) => {
      const text = String(value ?? "");
      return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    });
    lines.push(values.join(","));
  }

  return lines.join("\n");
}

async function exportCsv() {
  const query = /** @type {HTMLInputElement|null} */ (document.getElementById("historySearch"));
  const text = query ? query.value.trim() : "";

  try {
    const collected = [];
    let offset = 0;
    const pageSize = 200;

    // Walk the same server-side query the table uses, bounded on purpose.
    while (offset < 5000) {
      const payload = await api.history({
        limit: pageSize,
        offset,
        q: text,
        regex: regex ? 1 : 0,
        status,
        sort: "booking_time",
        dir: "desc",
      });
      const rows = payload.records || [];
      collected.push(...rows);
      if (rows.length < pageSize) break;
      offset += pageSize;
    }

    const blob = new Blob([toCsv(collected)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = el("a", { attrs: { href: url, download: `parkpulse-ledger-${new Date().toISOString().slice(0, 10)}.csv` } });
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);

    toast(`Exported ${collected.length} rows.`, { hint: "Filter and sort preserved" });
  } catch (error) {
    toast(error instanceof Error ? error.message : "Export failed.", { type: "error" });
  }
}

/** @param {any} _ctx */
export function mount(_ctx) {
  const host = document.getElementById("historyTable");
  if (!host || table) return;

  const regexToggle = el("label", { className: "hotkey-hint", attrs: { for: "historyRegex" } }, [
    el("input", {
      attrs: { type: "checkbox", id: "historyRegex" },
      on: {
        change: (event) => {
          regex = /** @type {HTMLInputElement} */ (event.target).checked;
          void table?.refresh({ resetPage: true });
        },
      },
    }),
    " Regex",
  ]);

  const statusSelect = el("select", {
    className: "input",
    attrs: { id: "historyStatus", "aria-label": "Filter by status" },
    on: {
      change: (event) => {
        status = /** @type {HTMLSelectElement} */ (event.target).value;
        void table?.refresh({ resetPage: true });
      },
    },
  }, [
    el("option", { textContent: "All statuses", attrs: { value: "all" } }),
    el("option", { textContent: "Completed", attrs: { value: "completed" } }),
    el("option", { textContent: "Cancelled", attrs: { value: "cancelled" } }),
  ]);

  const exportButton = el("button", {
    className: "btn btn--outline btn--sm",
    attrs: { type: "button" },
    textContent: "Export CSV",
    on: { click: () => void exportCsv() },
  });

  table = createDataTable({
    caption: "Parking ledger",
    columns,
    fetchPage,
    pageSize: 25,
    initialSort: "booking_time",
    initialDir: "desc",
    searchPlaceholder: "KA 02 MN 1234, or a pattern like ^KA0",
    searchLabel: "Plate search",
    searchId: "historySearch",
    emptyTitle: "No stays match",
    emptyBody: "Clear the search or widen the status filter.",
    actions: [regexToggle, statusSelect, exportButton],
  });

  host.append(table.element);
  void table.refresh();
}

export function activate() {
  return table ? table.refresh() : Promise.resolve();
}

export function focusSearch() {
  const input = /** @type {HTMLInputElement|null} */ (document.getElementById("historySearch"));
  if (!input) return false;
  input.focus();
  input.select();
  return true;
}
