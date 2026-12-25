"""Site setup: the wizard payload and the one-click demo lot.

Zero-hardware first: an operator with a phone must be able to define zones,
bays and gates, then park cars by hand. Nothing in here needs a camera.
"""

from __future__ import annotations

import sqlite3
from datetime import timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import lot_config
from timeutil import DEFAULT_TIMEZONE, utc_now

MAX_BAYS = 500
ZONE_NAME_MAX = 48


DEMO_ZONES = [
    {
        "name": "Ground Plaza",
        "layout_type": "dual_row",
        "gate_type": "separate",
        "tiers": {"large": 3, "medium": 4, "small": 3, "ev": 0},
    },
    {
        "name": "Rooftop Deck",
        "layout_type": "perimeter",
        "gate_type": "combined",
        "tiers": {"large": 1, "medium": 2, "small": 2, "ev": 1},
    },
]

# Nine cars on the ground when the demo lot opens: plate, tier of car, minutes
# already parked, and the bay position (0-based, in site order).
DEMO_CARS = [
    {"plate": "KA05HJ8821", "kind": "suv", "minutes": 352, "bay": 0},
    {"plate": "MH12DE4432", "kind": "sedan", "minutes": 244, "bay": 2},
    {"plate": "TN09BQ7765", "kind": "suv", "minutes": 366, "bay": 3},
    {"plate": "KA02MN1234", "kind": "sedan", "minutes": 134, "bay": 5},
    {"plate": "KA51AK9021", "kind": "hatchback", "minutes": 400, "bay": 6},
    {"plate": "KL07CM3344", "kind": "sedan", "minutes": 372, "bay": 7},
    {"plate": "DL8CAF5566", "kind": "suv", "minutes": 388, "bay": 9},
    {"plate": "KA03TR1187", "kind": "hatchback", "minutes": 95, "bay": 11},
    {"plate": "MH14GH2290", "kind": "sedan", "minutes": 60, "bay": 13},
]

DEMO_WATCHLIST = [
    ("KA03TR1187", "VIP", "Season pass · owner"),
    ("DL8CAF5566", "Alert", "Chargeback on file — call supervisor"),
]

DEMO_HISTORY = [
    ("KA11AA1201", 0, 190, "Completed"),
    ("MH20BB4402", 1, 320, "Completed"),
    ("TN07CC7703", 4, 95, "Completed"),
    ("KA09DD9904", 2, 420, "Completed"),
    ("KL01EE3305", 6, 60, "Completed"),
    ("DL3FF8806", 8, 240, "Completed"),
    ("KA44GG1107", 3, 155, "Completed"),
    ("MH31HH5508", 5, 300, "Completed"),
    ("TN90II6609", 7, 75, "Completed"),
    ("KA12JJ7701", 9, 210, "Completed"),
    ("KL55KK8802", 10, 130, "Completed"),
    ("MH47LL9903", 12, 365, "Completed"),
    ("KA77MM1104", 0, 85, "Completed"),
    ("TN33NN2205", 3, 275, "Completed"),
    ("DL8OO3306", 6, 190, "Completed"),
    ("KA88PP4407", 11, 45, "Completed"),
    ("KL99QQ5508", 14, 320, "Completed"),
    ("MH11RR6609", 15, 160, "Completed"),
    ("KA05SS7710", 1, 240, "Completed"),
    ("TN44TT8811", 13, 110, "Completed"),
]

DEMO_EVENTS = [
    # minutes ago, phase, decision, plate, confidence, reason
    (118, "entry", "Allocated", "KA05HJ8821", 0.94, None),
    (97, "entry", "Allocated", "MH12DE4432", 0.91, None),
    (86, "entry", "Failed", None, None, "No plate in frame"),
    (74, "entry", "Allocated", "TN09BQ7765", 0.88, None),
    (63, "entry", "Allocated", "KA02MN1234", 0.62, "Low confidence"),
    (52, "exit", "Freed", "KA11AA1201", 0.93, None),
    (41, "entry", "Allocated", "KA51AK9021", 0.9, None),
    (33, "entry", "Allocated", "KL07CM3344", 0.55, "Low confidence — 1/I ambiguity"),
    (25, "entry", "Overridden", "DL8CAF5566", 0.48, "Operator confirmed plate"),
    (18, "exit", "Freed", "MH20BB4402", 0.86, None),
    (12, "entry", "Allocated", "KA03TR1187", 0.92, None),
    (6, "entry", "Allocated", "MH14GH2290", 0.89, None),
]


def _db_stamp(moment) -> str:
    return moment.strftime("%Y-%m-%d %H:%M:%S")


def wipe_operations(conn: sqlite3.Connection) -> None:
    """Clear everything that points at a bay, so geometry can be replaced."""
    for table in (
        "bookings",
        "parking_history",
        "reservations",
        "scan_events",
        "audit_log",
        "plate_watchlist",
    ):
        try:
            conn.execute(f"DELETE FROM {table}")
        except sqlite3.Error:
            pass
    # Keep AUTOINCREMENT counters sane after a wipe.
    try:
        conn.execute("DELETE FROM sqlite_sequence WHERE name IN ('scan_events', 'audit_log')")
    except sqlite3.Error:
        pass


def validate_timezone(name: str | None) -> str:
    candidate = (name or DEFAULT_TIMEZONE).strip() or DEFAULT_TIMEZONE
    try:
        ZoneInfo(candidate)
    except (ZoneInfoNotFoundError, ValueError):
        raise ValueError(f"Unknown timezone: {candidate}")
    return candidate


def validate_wizard(payload: dict) -> dict:
    """Normalise and check a /api/setup/wizard payload. Raises ValueError."""
    if not isinstance(payload, dict):
        raise ValueError("Send a JSON object.")

    zones_in = payload.get("zones")
    if not isinstance(zones_in, list) or not zones_in:
        raise ValueError("Add at least one zone.")

    zones: list[dict] = []
    for index, raw in enumerate(zones_in):
        if not isinstance(raw, dict):
            raise ValueError("Each zone must be an object.")
        name = str(raw.get("name") or "").strip()[:ZONE_NAME_MAX]
        if not name:
            raise ValueError(f"Zone {index + 1} needs a name.")
        layout_type = raw.get("layout_type") or "dual_row"
        if layout_type not in lot_config.LAYOUT_TYPES:
            raise ValueError(f"Unknown layout type for {name}.")
        gate_type = raw.get("gate_type") or "combined"
        if gate_type not in lot_config.GATE_TYPES:
            raise ValueError(f"Unknown gate type for {name}.")

        tiers_raw = raw.get("tiers") or {}
        tiers: dict[str, int] = {}
        for tier in lot_config.TIER_ORDER:
            try:
                tiers[tier] = max(0, int(tiers_raw.get(tier, 0) or 0))
            except (TypeError, ValueError):
                raise ValueError(f"{name}: {tier} count must be a whole number.")
        if sum(tiers.values()) < 1:
            raise ValueError(f"{name} needs at least one bay.")
        if sum(tiers.values()) > MAX_BAYS:
            raise ValueError(f"{name} has too many bays (max {MAX_BAYS}).")

        zones.append(
            {
                "name": name,
                "layout_type": layout_type,
                "gate_type": gate_type,
                "tiers": tiers,
            }
        )

    total = sum(sum(zone["tiers"].values()) for zone in zones)
    if total > MAX_BAYS:
        raise ValueError(f"That is more than {MAX_BAYS} bays — split the site.")

    lot_name = str(payload.get("lot_name") or "ParkPulse Site").strip()[:64] or "ParkPulse Site"
    timezone_name = validate_timezone(payload.get("timezone"))

    return {"lot_name": lot_name, "timezone": timezone_name, "zones": zones}


def apply_wizard(conn: sqlite3.Connection, spec: dict) -> dict:
    """Replace the site geometry (and its dependent operations) with *spec*."""
    wipe_operations(conn)
    lot = lot_config.write_layout(
        conn,
        name=spec["lot_name"],
        timezone_name=spec["timezone"],
        zones=spec["zones"],
    )
    conn.commit()
    return lot


def reset_site(conn: sqlite3.Connection) -> dict:
    """Blank the site: one empty zone, no bays, no operations.

    The setup wizard owns the site after this, and "/" redirects to /setup
    because nothing is configured.
    """
    wipe_operations(conn)
    conn.execute("DELETE FROM bay_tiers")
    conn.execute("DELETE FROM zones")
    conn.execute(
        "INSERT INTO zones (name, layout_type, gate_type, order_index) VALUES ('Zone 1', 'dual_row', 'combined', 0)"
    )
    # total_slots has a CHECK (> 0); the bay table is what actually counts.
    conn.execute("UPDATE lot_config SET total_slots = 1 WHERE id = 1")
    conn.commit()
    return lot_config.read_lot(conn)


def seed_demo(conn: sqlite3.Connection) -> dict:
    """One click: two zones, sixteen bays, nine cars, history and a live gate."""
    wipe_operations(conn)
    lot = lot_config.write_layout(
        conn,
        name="Ground Plaza & Rooftop",
        timezone_name=DEFAULT_TIMEZONE,
        zones=DEMO_ZONES,
    )

    bays = lot["bays"]
    now = utc_now()
    zone = ZoneInfo(lot["timezone"])

    for car in DEMO_CARS:
        bay = bays[car["bay"] % len(bays)]
        booked_at = now - timedelta(minutes=car["minutes"])
        conn.execute(
            """
            INSERT INTO bookings (vehicle_number, slot_number, booking_time, vehicle_type)
            VALUES (?, ?, ?, ?)
            """,
            (car["plate"], bay["id"], _db_stamp(booked_at), car["kind"]),
        )

    # Two live holds, so the map has reserved bays with a countdown.
    local = now.astimezone(zone)
    held_slots = [bays[4], bays[10]]
    for offset, bay in enumerate(held_slots, start=1):
        entry = local + timedelta(minutes=45 * offset)
        exit_at = entry + timedelta(hours=2)
        conn.execute(
            """
            INSERT INTO reservations (
                vehicle_number, slot_number, reservation_date, entry_time, exit_time, status
            ) VALUES (?, ?, ?, ?, ?, 'Confirmed')
            """,
            (
                f"MH01RV{offset:04d}",
                bay["id"],
                entry.date().isoformat(),
                entry.strftime("%H:%M"),
                exit_at.strftime("%H:%M") if exit_at.date() == entry.date() else "23:59",
            ),
        )

    # Completed stays: analytics needs a trailing day of real rows.
    for index, (plate, bay_index, minutes_ago, status) in enumerate(DEMO_HISTORY):
        slot = bays[bay_index % len(bays)]["id"]
        left_at = now - timedelta(minutes=minutes_ago)
        parked_at = left_at - timedelta(minutes=90 + index * 7)
        conn.execute(
            """
            INSERT INTO parking_history (
                vehicle_number, slot_number, booking_time, exit_time, status, vehicle_type
            ) VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                plate,
                slot,
                _db_stamp(parked_at),
                _db_stamp(left_at),
                status,
                "suv" if index % 3 == 0 else "sedan",
            ),
        )

    for minutes_ago, phase, decision, plate, confidence, reason in DEMO_EVENTS:
        created = now - timedelta(minutes=minutes_ago)
        conn.execute(
            """
            INSERT INTO scan_events (
                created_at, phase, gate, plate_raw, plate_normalized, confidence,
                latency_ms, decision, reason, slot_number, category, meta
            ) VALUES (?, ?, 'gate-1', ?, ?, ?, ?, ?, ?, NULL, ?, NULL)
            """,
            (
                _db_stamp(created),
                phase,
                plate,
                plate,
                confidence,
                180 + (minutes_ago % 7) * 25,
                decision,
                reason,
                "suv" if phase == "entry" else None,
            ),
        )

    for plate, tag, note in DEMO_WATCHLIST:
        conn.execute(
            """
            INSERT INTO plate_watchlist (plate, tag, note)
            VALUES (?, ?, ?)
            ON CONFLICT(plate) DO UPDATE SET tag = excluded.tag, note = excluded.note
            """,
            (plate, tag, note),
        )

    conn.commit()
    return lot
