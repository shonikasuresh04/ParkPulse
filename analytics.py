"""Operational analytics: dwell, turnover, utilisation, peak demand.

Money is deliberately absent — this is an operator console, so the questions are
"how long do cars stay", "how hard is each bay working", "when does it peak",
not "what did we earn".

All bucketing happens in **site-local hours**; all storage stays UTC.
"""

from __future__ import annotations

import sqlite3
from datetime import datetime, timedelta, timezone

from lot_config import TIER_ORDER
from timeutil import (
    DB_FORMAT,
    iso_utc,
    local_iso,
    parse_db_utc,
    site_zone,
    utc_now,
)

utc = timezone.utc

DWELL_BUCKETS = (
    ("<1h", 0, 60),
    ("1–2h", 60, 120),
    ("2–4h", 120, 240),
    ("4–8h", 240, 480),
    ("8h+", 480, float("inf")),
)


def _overlap_minutes(start: datetime, end: datetime, window_start: datetime, window_end: datetime) -> float:
    latest_start = max(start, window_start)
    earliest_end = min(end, window_end)
    if earliest_end <= latest_start:
        return 0.0
    return (earliest_end - latest_start).total_seconds() / 60.0


def collect_sessions(conn: sqlite3.Connection, days: int = 7) -> list[dict]:
    """Every stay the ledger knows about, completed or still in progress."""
    now = utc_now()
    cutoff = (now - timedelta(days=max(1, int(days)))).strftime(DB_FORMAT)

    rows = conn.execute(
        """
        SELECT vehicle_number, slot_number, booking_time, exit_time, status, vehicle_type
        FROM parking_history
        WHERE booking_time IS NOT NULL AND booking_time >= ?
        """,
        (cutoff,),
    ).fetchall()

    sessions: list[dict] = []

    for row in rows:
        start = parse_db_utc(row["booking_time"])
        end = parse_db_utc(row["exit_time"])
        if not start:
            continue
        status = (row["status"] or "").strip()
        cancelled = status.lower() == "cancelled"
        sessions.append(
            {
                "vehicle": row["vehicle_number"],
                "slot": row["slot_number"],
                "start": start,
                # A cancelled stay never occupied a bay, so it has no duration.
                # `end` is recorded for the ledger's sake; it is excluded from
                # every occupancy calculation below.
                "end": end or now,
                "status": status,
                "vehicle_type": row["vehicle_type"],
                "active": False,
                "cancelled": cancelled,
            }
        )

    active_rows = conn.execute(
        """
        SELECT vehicle_number, slot_number, booking_time, vehicle_type
        FROM bookings
        WHERE booking_time IS NOT NULL
        """
    ).fetchall()

    for row in active_rows:
        start = parse_db_utc(row["booking_time"])
        if not start:
            continue
        sessions.append(
            {
                "vehicle": row["vehicle_number"],
                "slot": row["slot_number"],
                "start": start,
                "end": now,
                "status": "Active",
                "vehicle_type": row["vehicle_type"],
                "active": True,
                "cancelled": False,
            }
        )

    return sessions


def build_analytics(conn: sqlite3.Connection, lot: dict, days: int = 7) -> dict:
    zone = site_zone(lot["timezone"])
    capacity = int(lot["total_slots"])
    tiers: dict[int, str] = lot["tiers"]

    sessions = collect_sessions(conn, days=days)
    now_utc = utc_now()
    now_local = now_utc.astimezone(zone)

    # --- 24 local-hour buckets, oldest first ---------------------------
    current_hour = now_local.replace(minute=0, second=0, microsecond=0)
    bucket_starts = [current_hour - timedelta(hours=23 - i) for i in range(24)]

    hourly_entries = [0] * 24
    hourly_exits = [0] * 24
    hourly_utilization = [0.0] * 24
    hourly_tier_minutes = {tier: [0.0] * 24 for tier in TIER_ORDER}
    hourly_capacity = {tier: lot["tier_counts"].get(tier, 0) for tier in TIER_ORDER}

    for index, bucket_start in enumerate(bucket_starts):
        bucket_end = bucket_start + timedelta(hours=1)
        # Local hour boundaries compared against UTC session instants.
        start_utc = bucket_start.astimezone(utc)
        end_utc = bucket_end.astimezone(utc)

        occupied_minutes = 0.0

        for session in sessions:
            # Cancelled stays are not occupancy: they contribute zero bay
            # minutes, zero entries and zero exits. They surface only in the
            # cancellation count.
            if session.get("cancelled"):
                continue

            # Count arrivals/departures on the half-open interval first: a stay
            # that ends exactly on the hour still ends *in* that hour, even
            # though it occupies zero minutes of it.
            if start_utc <= session["start"] < end_utc:
                hourly_entries[index] += 1
            if session["end"] and not session["active"] and start_utc <= session["end"] < end_utc:
                hourly_exits[index] += 1

            minutes = _overlap_minutes(session["start"], session["end"], start_utc, end_utc)
            if minutes <= 0:
                continue
            occupied_minutes += minutes
            tier = tiers.get(session["slot"], "small")
            hourly_tier_minutes.setdefault(tier, [0.0] * 24)[index] += minutes

        denom = capacity * 60.0
        hourly_utilization[index] = round(min(1.0, occupied_minutes / denom), 4) if denom else 0.0

    # --- Dwell distribution (completed stays only) ----------------------
    completed = [
        s for s in sessions
        if not s["active"] and s["end"] and s["end"] > s["start"]
        and s["status"].lower() != "cancelled"
    ]
    durations = [(s["end"] - s["start"]).total_seconds() / 60.0 for s in completed]

    dwell_buckets = []
    for label, low, high in DWELL_BUCKETS:
        count = sum(1 for value in durations if low <= value < high)
        dwell_buckets.append({"label": label, "count": count})

    dwell_median = _percentile(durations, 50)
    dwell_mean = round(sum(durations) / len(durations), 1) if durations else None

    # --- Turnover over the last 24h ------------------------------------
    day_start = (now_utc - timedelta(hours=24))
    turnover_24h = sum(
        1 for s in completed if s["end"] and s["end"] >= day_start
    )

    # --- Occupancy right now -------------------------------------------
    occupied_now = len([s for s in sessions if s["active"]])
    utilisation_total = round(min(1.0, occupied_now / capacity), 4) if capacity else 0.0

    # --- Tier utilisation over the window ------------------------------
    tier_rows = []
    window_minutes = 60.0 * len(bucket_starts)
    for tier in TIER_ORDER:
        bays = hourly_capacity.get(tier, 0)
        minutes = sum(hourly_tier_minutes.get(tier, [0.0] * len(bucket_starts)))
        tier_occupied = sum(
            1 for s in sessions if tiers.get(s["slot"]) == tier and s["active"]
        )
        capacity_minutes = bays * window_minutes
        tier_rows.append(
            {
                "tier": tier,
                "bays": bays,
                "occupied": tier_occupied,
                "utilisation_24h": round(min(1.0, minutes / capacity_minutes), 4)
                if capacity_minutes
                else 0.0,
            }
        )

    peak_index = max(range(24), key=lambda i: hourly_utilization[i]) if hourly_utilization else 0

    status_counts = {"active": 0, "cancelled": 0, "completed": 0}
    for session in sessions:
        if session["active"]:
            status_counts["active"] += 1
        elif session["status"].lower() == "cancelled":
            status_counts["cancelled"] += 1
        else:
            status_counts["completed"] += 1

    return {
        "generated_at": iso_utc(now_utc),
        "generated_at_local": local_iso(now_utc),
        "timezone": lot["timezone"],
        "total_slots": capacity,
        "occupied_slots": occupied_now,
        "available_slots": max(0, capacity - occupied_now),
        "utilisation_now": utilisation_total,
        "sessions": status_counts,
        "dwell": {
            "samples": len(durations),
            "median_minutes": dwell_median,
            "mean_minutes": dwell_mean,
            "buckets": dwell_buckets,
        },
        "turnover": {
            "completed_24h": turnover_24h,
            "per_bay_24h": round(turnover_24h / capacity, 2) if capacity else 0.0,
        },
        "hourly": {
            "labels": [bucket.strftime("%H:%M") for bucket in bucket_starts],
            "hours": [bucket.hour for bucket in bucket_starts],
            "window_hours": 24,
            "entries": hourly_entries,
            "exits": hourly_exits,
            "utilisation": hourly_utilization,
        },
        "tiers": tier_rows,
        "peak": {
            "hour": bucket_starts[peak_index].hour,
            "label": f"{bucket_starts[peak_index].hour:02d}:00",
            "utilisation": hourly_utilization[peak_index],
        },
        "window_days": days,
    }


def _percentile(values: list[float], pct: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    index = (len(ordered) - 1) * (pct / 100.0)
    lower = int(index)
    upper = min(lower + 1, len(ordered) - 1)
    weight = index - lower
    return round(ordered[lower] * (1 - weight) + ordered[upper] * weight, 1)
