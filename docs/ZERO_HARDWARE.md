# Zero-hardware first, PoE second

ParkPulse is an operator console for one car park. It is designed so that a site
with **no cameras, no relays and no loops** is fully operable from a phone, and
so that the same console keeps working when PoE gear is added later.

## What works with zero hardware

| Job | Where | Notes |
| --- | --- | --- |
| Define zones, bays, tiers and gates | `/setup` | Three-step wizard, or one-click demo lot |
| Park a car by hand | Floor plan → tap a vacant bay, or `N` | Plate, class, bay (lowest free bay recommended) |
| Release / move / correct | Floor plan → tap an occupied bay | Audited with attendant ID and reason |
| See occupancy, holds, dwell | `/` | KPIs + the live plan |
| Review low-confidence reads | `/events` | Empty until a camera (or the simulator) posts a scan |
| Analytics and export | `/analytics`, `/history` | Trailing 24 h and the full ledger |

## Site model

```
zones(id, name, layout_type, gate_type, order_index, created_at)
bay_tiers(slot_number, zone_id, order_index, tier, label)
```

* `layout_type`: `dual_row` (two facing rows, one lane), `perimeter` (ring with a
  turnaround) or `grid` (modular columns).
* `gate_type`: `combined` (one bidirectional lane) or `separate` (entry + exit).
* `tier`: `large`, `medium`, `small`, `ev`.
* Slot numbers stay unique across the whole site, so bookings, reservations,
  history and the audit trail never need to know about zones.

### Geometry

`layout.zone_plan()` turns a zone into `{grid, cells, lanes, turnaround, gates}`.
The browser never hardcodes a coordinate: `/api/zones/<id>/layout` ships the plan
and the plan is redrawn from it.

## API

| Endpoint | Purpose |
| --- | --- |
| `GET /api/zones` | Zones with occupancy rollups |
| `GET /api/zones/<id>/layout` | Bays + geometry + live state for the 2D plan |
| `GET /api/setup/status` | `configured`, zone/bay counts, allowed enums |
| `POST /api/setup/wizard` | Replace the site geometry (validated) |
| `POST /api/setup/demo` | Seed two zones, 16 bays, 9 cars, holds, history, gate events |
| `POST /api/setup/reset` | Blank the site; `/` then redirects to `/setup` |
| `POST /api/book` | Manual entry, optionally with an explicit `slot` |
| `POST /api/scan` | Gate webhook. LPR cameras push `{plate, phase, confidence}`; frame-only cameras push `{image}` |
| `POST /api/hardware/test/camera` | Server-side snapshot fetch, returns a preview + timing |
| `POST /api/hardware/test/relay` | Server-side test pulse, returns status + round trip |

The two hardware testers refuse `file:` URLs and any address that resolves back
to this server (loopback, link-local, multicast). LAN addresses are allowed on
purpose — that is where the gate equipment lives.

## First run

* A fresh database seeds a 12-bay `Lot A`, so the console is usable immediately.
* `PARKPULSE_BLANK_START=1` starts with **nothing configured**; `/` then
  redirects to `/setup`, and every other route redirects there too until a zone
  with at least one bay exists.
* "Reset lot" inside the wizard does the same thing to an existing site.

## Frontend

* `static/js/components/lot-map.js` draws the plan; bays are real `<button>`s.
* `static/js/components/checkin-dialog.js` is manual entry (plate → class → bay).
* `static/js/views/setup.js` is the wizard; `static/js/views/hardware.js` is the
  PoE hub with the two live testers.
* Fonts are **self-hosted** (`static/fonts/*.woff2`, `static/css/fonts.css`).
  A blocking request to a font CDN leaves the console unpainted on an offline
  gatehouse LAN; there is no network dependency in the type stack now.
* Every API call has a 9 s deadline (`static/js/api.js`), so a dead network
  shows an error state instead of an eternal skeleton.

## Verification

```bash
.venv/bin/python -m pytest tests/ -q          # backend contracts
node tests/dom_smoke.mjs                      # jsdom: module graph, dialogs, hotkeys
.venv/bin/python app.py &                     # then, in a scratch dir:
npm i puppeteer-core @sparticuz/chromium
node tests/browser_check.mjs                  # real Chromium: paint, taps, routes
```

`tests/browser_check.mjs` exits 0 with `SKIP:` when no browser is available —
a missing browser is never reported as a pass.

Headless containers often miss the NSS libraries Chromium links against. If
`@sparticuz/chromium` fails to start with `libnss3.so: cannot open shared object
file`, either install `libnss3`/`libnspr4` or build stub libraries exporting the
symbols the binary needs and put them on `LD_LIBRARY_PATH`. The stub approach is
only good for plain-HTTP LAN testing; TLS to a real camera needs the real NSS.

## Known limits

* No authentication on any route yet — put this behind the gatehouse network or
  a reverse proxy with SSO before exposing it.
* The hardware testers make outbound requests from the server; audit who can
  reach `/hardware` on an untrusted network.
* `audit_log` is not pruned by the retention job yet.
