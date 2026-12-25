"""Lot geometry: the single source of truth for zones, bays, tiers and timezone.

Nothing in this project may hardcode 12 again. Zones, the lot row and the bay
tier map live in SQLite so the API can report whatever geometry the site
actually has, and the frontend renders exactly that.

A site is one or more zones ("Ground Plaza", "Rooftop Deck"). Every bay belongs
to exactly one zone and keeps a globally unique slot number, so bookings,
reservations, history and the audit trail never need to know about zones at all.
"""

from __future__ import annotations

import re
import sqlite3

from timeutil import DEFAULT_TIMEZONE

TIER_ORDER = ("large", "medium", "small", "ev")
TIER_LABELS = {"large": "Large", "medium": "Medium", "small": "Small", "ev": "EV"}

LAYOUT_TYPES = ("dual_row", "perimeter", "grid")
GATE_TYPES = ("combined", "separate")

DEFAULT_LOT = {
    "name": "Lot A",
    "total_slots": 12,
    "timezone": DEFAULT_TIMEZONE,
}


def default_tiers(total_slots: int) -> dict[int, str]:
    """Split a lot into thirds: large at the front, small at the back.

    This is only the *seed*. Once written, the bay_tiers table is authoritative
    and can be edited without touching code.
    """
    total = max(0, int(total_slots))
    tiers: dict[int, str] = {}
    if total == 0:
        return tiers

    large = max(1, round(total / 3))
    medium = max(1, round(total / 3)) if total >= 3 else 0
    small = max(0, total - large - medium)

    slot = 1
    for tier, count in (("large", large), ("medium", medium), ("small", small)):
        for _ in range(count):
            if slot > total:
                break
            tiers[slot] = tier
            slot += 1

    while slot <= total:
        tiers[slot] = "small"
        slot += 1

    return tiers


def _ensure_column(conn: sqlite3.Connection, table: str, column: str, ddl: str) -> None:
    columns = [row[1] for row in conn.execute(f"PRAGMA table_info({table})")]
    if column not in columns:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {ddl}")


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS lot_config (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            name TEXT NOT NULL,
            total_slots INTEGER NOT NULL CHECK (total_slots > 0),
            timezone TEXT NOT NULL,
            updated_at TIMESTAMP
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS bay_tiers (
            slot_number INTEGER PRIMARY KEY,
            tier TEXT NOT NULL CHECK (tier IN ('large', 'medium', 'small', 'ev')),
            label TEXT
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS zones (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            layout_type TEXT NOT NULL DEFAULT 'dual_row'
                CHECK (layout_type IN ('dual_row', 'perimeter', 'grid')),
            gate_type TEXT NOT NULL DEFAULT 'combined'
                CHECK (gate_type IN ('combined', 'separate')),
            order_index INTEGER NOT NULL DEFAULT 0,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
        """
    )

    _ensure_column(conn, "bay_tiers", "zone_id", "INTEGER")
    _ensure_column(conn, "bay_tiers", "order_index", "INTEGER")

    conn.commit()
    seed_if_empty(conn)


def seed_if_empty(conn: sqlite3.Connection) -> None:
    row = conn.execute("SELECT COUNT(*) AS n FROM lot_config").fetchone()
    if row and row["n"]:
        ensure_default_zone(conn)
        return
    write_lot(
        conn,
        name=DEFAULT_LOT["name"],
        total_slots=DEFAULT_LOT["total_slots"],
        timezone_name=DEFAULT_LOT["timezone"],
    )


def ensure_default_zone(conn: sqlite3.Connection) -> int:
    """Every bay needs a zone. Legacy databases get one named after the lot."""
    row = conn.execute("SELECT id FROM zones ORDER BY order_index, id LIMIT 1").fetchone()
    if row:
        zone_id = int(row["id"])
    else:
        lot = conn.execute("SELECT name FROM lot_config WHERE id = 1").fetchone()
        cursor = conn.execute(
            "INSERT INTO zones (name, layout_type, gate_type, order_index) VALUES (?, 'dual_row', 'combined', 0)",
            (lot["name"] if lot else DEFAULT_LOT["name"],),
        )
        zone_id = int(cursor.lastrowid)

    conn.execute("UPDATE bay_tiers SET zone_id = ? WHERE zone_id IS NULL", (zone_id,))
    conn.execute(
        """
        UPDATE bay_tiers
        SET order_index = slot_number
        WHERE order_index IS NULL
        """
    )
    conn.commit()
    return zone_id


def write_lot(
    conn: sqlite3.Connection,
    *,
    name: str,
    total_slots: int,
    timezone_name: str,
    tiers: dict[int, str] | None = None,
) -> dict:
    """Upsert the lot and reconcile the bay tier map with the new size.

    Kept for the single-zone case (and for callers that predate zones): the
    whole site becomes one zone holding every bay.
    """
    total = max(1, int(total_slots))
    resolved = tiers or default_tiers(total)

    conn.execute(
        """
        INSERT INTO lot_config (id, name, total_slots, timezone, updated_at)
        VALUES (1, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            total_slots = excluded.total_slots,
            timezone = excluded.timezone,
            updated_at = CURRENT_TIMESTAMP
        """,
        (name, total, timezone_name),
    )

    zone = conn.execute("SELECT id FROM zones ORDER BY order_index, id LIMIT 1").fetchone()
    if zone is None:
        conn.execute("DELETE FROM zones")
        cursor = conn.execute(
            "INSERT INTO zones (name, layout_type, gate_type, order_index) VALUES (?, 'dual_row', 'combined', 0)",
            (name,),
        )
        zone_id = int(cursor.lastrowid)
    else:
        zone_id = int(zone["id"])
        conn.execute("DELETE FROM zones WHERE id <> ?", (zone_id,))
        conn.execute("UPDATE zones SET name = ? WHERE id = ?", (name, zone_id))

    conn.execute("DELETE FROM bay_tiers WHERE slot_number > ?", (total,))
    for slot in range(1, total + 1):
        conn.execute(
            """
            INSERT INTO bay_tiers (slot_number, zone_id, order_index, tier, label)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(slot_number) DO UPDATE SET
                tier = excluded.tier, label = excluded.label, zone_id = excluded.zone_id,
                order_index = excluded.order_index
            """,
            (slot, zone_id, slot, resolved.get(slot, "small"), f"P{slot:02d}"),
        )
    conn.commit()
    return read_lot(conn)


def zone_prefixes(names: list[str]) -> list[str]:
    """Short bay-name prefixes for zones: "Ground Plaza" -> G, "Rooftop" -> R."""
    used: set[str] = set()
    prefixes: list[str] = []
    for name in names:
        words = re.findall(r"[A-Za-z0-9]+", name or "")
        candidate = (words[0][0] if words else "Z").upper()
        if not candidate.isalpha():
            candidate = "Z"
        base, n = candidate, 1
        while candidate in used:
            n += 1
            candidate = f"{base}{n}"
        used.add(candidate)
        prefixes.append(candidate)
    return prefixes


def write_layout(
    conn: sqlite3.Connection,
    *,
    name: str,
    timezone_name: str,
    zones: list[dict],
) -> dict:
    """Replace the whole site geometry with *zones*.

    ``zones`` is a list of dicts: ``{name, layout_type, gate_type, tiers}`` where
    ``tiers`` maps tier -> count (large/medium/small/ev). Slot numbers are
    assigned globally in zone order, so every other table keeps working.
    """
    cleaned: list[dict] = []
    for index, zone in enumerate(zones or []):
        zone_name = str(zone.get("name") or f"Zone {index + 1}").strip()[:48]
        layout_type = str(zone.get("layout_type") or "dual_row")
        gate_type = str(zone.get("gate_type") or "combined")
        if layout_type not in LAYOUT_TYPES:
            layout_type = "dual_row"
        if gate_type not in GATE_TYPES:
            gate_type = "combined"

        tiers = zone.get("tiers") or {}
        counts: dict[str, int] = {}
        for tier in TIER_ORDER:
            try:
                counts[tier] = max(0, min(200, int(tiers.get(tier, 0) or 0)))
            except (TypeError, ValueError):
                counts[tier] = 0
        cleaned.append(
            {
                "name": zone_name or f"Zone {index + 1}",
                "layout_type": layout_type,
                "gate_type": gate_type,
                "tiers": counts,
            }
        )

    if not cleaned or sum(sum(z["tiers"].values()) for z in cleaned) == 0:
        raise ValueError("A layout needs at least one bay.")

    total = sum(sum(z["tiers"].values()) for z in cleaned)
    if total > 500:
        raise ValueError("That is more than 500 bays — split it into zones.")

    prefixes = zone_prefixes([z["name"] for z in cleaned])

    conn.execute("DELETE FROM bay_tiers")
    conn.execute("DELETE FROM zones")

    slot = 0
    for index, zone in enumerate(cleaned):
        cursor = conn.execute(
            """
            INSERT INTO zones (name, layout_type, gate_type, order_index)
            VALUES (?, ?, ?, ?)
            """,
            (zone["name"], zone["layout_type"], zone["gate_type"], index),
        )
        zone_id = int(cursor.lastrowid)
        order = 0
        for tier in TIER_ORDER:
            for _ in range(zone["tiers"][tier]):
                slot += 1
                order += 1
                conn.execute(
                    """
                    INSERT INTO bay_tiers (slot_number, zone_id, order_index, tier, label)
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    (slot, zone_id, order, tier, f"{prefixes[index]}{order:02d}"),
                )

    conn.execute(
        """
        INSERT INTO lot_config (id, name, total_slots, timezone, updated_at)
        VALUES (1, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            total_slots = excluded.total_slots,
            timezone = excluded.timezone,
            updated_at = CURRENT_TIMESTAMP
        """,
        (name or DEFAULT_LOT["name"], total, timezone_name or DEFAULT_TIMEZONE),
    )
    conn.commit()
    return read_lot(conn)


def read_zones(conn: sqlite3.Connection) -> list[dict]:
    rows = conn.execute(
        "SELECT id, name, layout_type, gate_type, order_index, created_at FROM zones ORDER BY order_index, id"
    ).fetchall()
    return [
        {
            "id": int(row["id"]),
            "name": row["name"],
            "layout_type": row["layout_type"],
            "gate_type": row["gate_type"],
            "order_index": int(row["order_index"] or 0),
            "created_at": row["created_at"],
        }
        for row in rows
    ]


def read_lot(conn: sqlite3.Connection) -> dict:
    """Return the lot geometry the frontend and every rule must use."""
    row = conn.execute(
        "SELECT name, total_slots, timezone, updated_at FROM lot_config WHERE id = 1"
    ).fetchone()

    if row is None:  # defensive: a deleted config row must not crash a request
        seed_if_empty(conn)
        row = conn.execute(
            "SELECT name, total_slots, timezone, updated_at FROM lot_config WHERE id = 1"
        ).fetchone()

    zones = read_zones(conn)
    zone_names = {zone["id"]: zone["name"] for zone in zones}

    bay_rows = conn.execute(
        """
        SELECT slot_number, tier, label, zone_id, order_index
        FROM bay_tiers ORDER BY slot_number
        """
    ).fetchall()

    bays = [
        {
            "id": int(r["slot_number"]),
            "tier": r["tier"],
            "label": r["label"] or f"P{int(r['slot_number']):02d}",
            "zone_id": int(r["zone_id"]) if r["zone_id"] is not None else None,
            "zone_name": zone_names.get(r["zone_id"]),
            "order_index": int(r["order_index"] or r["slot_number"]),
        }
        for r in bay_rows
    ]

    if not bays and not zones:
        # Legacy database from before zones existed: derive one bay per slot so
        # the console still renders. A deliberately blank site (a zone with no
        # bays yet) must stay blank so the setup wizard can take over.
        bays = [
            {"id": slot, "tier": "small", "label": f"P{slot:02d}", "zone_id": None,
             "zone_name": None, "order_index": slot}
            for slot in range(1, int(row["total_slots"]) + 1)
        ]

    tier_counts = {tier: 0 for tier in TIER_ORDER}
    for bay in bays:
        tier_counts[bay["tier"]] = tier_counts.get(bay["tier"], 0) + 1

    return {
        "name": row["name"],
        "total_slots": len(bays),
        "timezone": row["timezone"],
        "tiers": {bay["id"]: bay["tier"] for bay in bays},
        "bays": bays,
        "zones": zones,
        "tier_counts": tier_counts,
        "updated_at": row["updated_at"],
    }


def configured(conn: sqlite3.Connection) -> bool:
    """True once an operator has a zone with at least one bay to work with."""
    row = conn.execute(
        """
        SELECT COUNT(*) AS n
        FROM bay_tiers b JOIN zones z ON z.id = b.zone_id
        """
    ).fetchone()
    return bool(row and row["n"])
