# ParkPulse operator console

A single-site, operator-only console. No driver accounts, no payments, no
consumer booking flow. Everything here is about gate throughput, bay telemetry
and an audit trail an operator can defend.

## Views

| Route | Purpose |
|---|---|
| `/` | **Overview** — dual-pane hub: every bay (left) and the live gate stream (right) |
| `/events` | **Gate review** — reads below 70% confidence or failed decodes, with approve/correct |
| `/history` | **Ledger** — server-paged, server-sorted stay history with CSV export |
| `/analytics` | **Analytics** — dwell distribution, hourly demand, utilisation by tier |

`/parking` redirects to `/`; the old lot-monitor view was folded into the hub.

## Keyboard

| Key | Action |
|---|---|
| `1`–`9` | Open the inspector for bays 1–9 |
| `S` | Scan a gate frame |
| `M` | Move the selected vehicle to another bay |
| `/` | Focus the plate filter (bay grid or ledger) |
| `⌘K` / `Ctrl K` | Command palette — plates, bays, actions |
| `Esc` | Close the open overlay |

## API surface

| Method + path | Notes |
|---|---|
| `GET /api/lot` | Lot geometry from SQLite: name, bay count, tiers, timezone |
| `GET /api/slots` | Per-bay state, dwell minutes, watchlist tag |
| `GET /api/events` | Cursor paging by default; `sort`/`dir`/`offset` switch to offset paging. Filters: `decision`, `phase`, `min_confidence`, `max_confidence`, `plate`, `review` |
| `GET /api/events/stream` | SSE: `hello`, `scan`, `bay_update`, comment keep-alives |
| `POST /api/events/<id>/approve` | Trust the camera's read; allocates or frees as needed |
| `POST /api/events/<id>/override` | Correct a plate (audited) |
| `POST /api/bays/<id>/override` | `assign` / `release` / `reassign` a bay (audited) |
| `POST /api/bays/<id>/move` | Move a parked vehicle; destination tier must be equal or roomier |
| `GET /api/watchlist`, `POST /api/watchlist`, `DELETE /api/watchlist/<plate>` | `VIP`, `Staff`, `Contractor`, `Alert` |
| `GET /api/history` | `limit`, `offset`, `q`, `regex`, `status`, `slot`, `sort`, `dir` |
| `GET /api/analytics` | Dwell, turnover, hourly entries/exits/utilisation, tiers, peak |
| `GET /api/shift/handover` | Shift totals for the handover sheet |
| `POST /api/admin/maintenance` | Prune rows older than the retention window, then `VACUUM` + `PRAGMA optimize` |
| `POST /api/dev/simulate` | Synthetic gate events: `clean`, `borderline`, `failed`, `multi` |
| `GET /healthz` | DB, lot, counts, vision weights, SSE subscribers |

## Data model

```
bookings         vehicle_number, slot_number, vehicle_type, booking_time (UTC)
reservations     local wall-clock window, converted to UTC at comparison time
parking_history  completed / cancelled stays, UTC timestamps
scan_events      every gate decision, including failures, with confidence and latency
audit_log        actor, action, entity, before/after JSON, reason, notes
lot_config       single lot: name, total_slots, timezone
bay_tiers        slot_number → tier + label
plate_watchlist  plate → tag (VIP / Staff / Contractor / Alert)
```

Only derived metadata is stored: plate string, confidence, latency, slot,
category, override flags. Raw frames are never persisted.

## Time

All writes are UTC (`db_now`, `CURRENT_TIMESTAMP`). Every read renders in the
site's timezone (`lot_config.timezone`, default `Asia/Kolkata`). Analytics
buckets entries and exits in **local** hours over the trailing 24 hours; dwell,
turnover and tier utilisation use the `days` window.

## Retention

`POST /api/admin/maintenance?days=30` (default from `PARKPULSE_RETENTION_DAYS`,
30) deletes scan events and history rows older than the window, then vacuums.
Cancelled stays inside the window are kept — they are recent operational fact.

## Testing

```bash
python -m pytest tests/ -q          # backend contract + vision: 50 tests
npm install --no-save jsdom         # only for the DOM harness
node tests/dom_smoke.mjs            # boots the real ES modules in jsdom: 33 checks
```

The DOM harness stubs `fetch` and `EventSource`, then asserts that all four
views mount and render rows, that a live SSE frame prepends without reload, that
a scrolled feed buffers arrivals behind an “N new” pill, and that the override
resolver suggests character fixes.
