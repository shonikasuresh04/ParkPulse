"""Lot geometry: the single source of truth for bay count, tiers and timezone.

Nothing in this project may hardcode 12 again. The lot row and the bay tier map
live in SQLite so the API can report whatever geometry the site actually has,
and the frontend renders exactly that.
"""

from __future__ import annotations

import sqlite3

from timeutil import DEFAULT_TIMEZONE

TIER_ORDER = ("large", "medium", "small")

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
            tier TEXT NOT NULL CHECK (tier IN ('large', 'medium', 'small')),
            label TEXT
        )
        """
    )
    conn.commit()
    seed_if_empty(conn)


def seed_if_empty(conn: sqlite3.Connection) -> None:
    row = conn.execute("SELECT COUNT(*) AS n FROM lot_config").fetchone()
    if row and row["n"]:
        return
    write_lot(
        conn,
        name=DEFAULT_LOT["name"],
        total_slots=DEFAULT_LOT["total_slots"],
        timezone_name=DEFAULT_LOT["timezone"],
    )


def write_lot(
    conn: sqlite3.Connection,
    *,
    name: str,
    total_slots: int,
    timezone_name: str,
    tiers: dict[int, str] | None = None,
) -> dict:
    """Upsert the lot and reconcile the bay tier map with the new size."""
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

    conn.execute("DELETE FROM bay_tiers WHERE slot_number > ?", (total,))
    for slot in range(1, total + 1):
        conn.execute(
            """
            INSERT INTO bay_tiers (slot_number, tier, label)
            VALUES (?, ?, ?)
            ON CONFLICT(slot_number) DO UPDATE SET tier = excluded.tier
            """,
            (slot, resolved.get(slot, "small"), f"P{slot:02d}"),
        )
    conn.commit()
    return read_lot(conn)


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

    tiers = {
        int(r["slot_number"]): r["tier"]
        for r in conn.execute("SELECT slot_number, tier FROM bay_tiers")
    }

    total = int(row["total_slots"])
    for slot in range(1, total + 1):
        tiers.setdefault(slot, "small")

    bays = [
        {"id": slot, "tier": tiers[slot], "label": f"P{slot:02d}"}
        for slot in range(1, total + 1)
    ]

    tier_counts = {tier: 0 for tier in TIER_ORDER}
    for bay in bays:
        tier_counts[bay["tier"]] = tier_counts.get(bay["tier"], 0) + 1

    return {
        "name": row["name"],
        "total_slots": total,
        "timezone": row["timezone"],
        "tiers": tiers,
        "bays": bays,
        "tier_counts": tier_counts,
        "updated_at": row["updated_at"],
    }
