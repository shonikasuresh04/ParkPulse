"""ParkPulse — operator console backend.

Operating rules encoded here:
  * Storage and API timestamps are UTC; the browser renders site-local time.
  * Lot geometry (bay count, tiers, timezone) comes from SQLite, never constants.
  * Every camera decision is persisted as a scan event, failures included.
  * Human corrections are audited with actor + reason.
"""

from __future__ import annotations

import base64
import ipaddress
import json
import os
import queue
import re
import socket
import sqlite3
import time
import urllib.request
from urllib.parse import urlparse
from datetime import date, datetime, timedelta

from flask import (
    Flask,
    Response,
    abort,
    jsonify,
    redirect,
    render_template,
    request,
    stream_with_context,
)

import analytics as analytics_engine
import events as eventlog
import layout as layout_engine
import lot_config
import setup_data
from ml_model.parking_prediction import predict_parking_demand
from ml_model.slot_allocation import CATEGORY_TIER
from timeutil import (
    DB_FORMAT,
    iso_utc,
    local_iso,
    local_now,
    local_today,
    parse_db_utc,
    parse_hhmm,
    site_zone,
    utc_now,
    window_to_utc,
)

app = Flask(__name__)
app.config.update(
    MAX_CONTENT_LENGTH=16 * 1024 * 1024,  # 16 MB ceiling on any upload
    JSON_SORT_KEYS=False,
)
app.json.sort_keys = False

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
# PARKPULSE_DB lets tests (and alternate deployments) point at another file.
DATABASE = os.environ.get("PARKPULSE_DB") or os.path.join(BASE_DIR, "database", "parking.db")

API_VERSION = "2.0.0"
STREAM_MAX_SECONDS = 25
STREAM_HEARTBEAT_SECONDS = 15
PLATE_MAX_LENGTH = 20
PLATE_PATTERN = re.compile(r"^[A-Z0-9][A-Z0-9 -]{2,19}$")
OVERRIDE_REASONS = (
    "Damaged Plate",
    "Misread",
    "Foreign Format",
    "Dirty / Obscured",
    "Manual Entry",
)

# Server-rendered views. Each one is a real URL so deep links, refresh and
# the browser's back button all behave; the client router enhances from here.
VIEW_TITLES = {
    "dashboard": "Overview",
    "events": "Gate review",
    "history": "Ledger",
    "analytics": "Analytics",
    "setup": "Set up the lot",
    "hardware": "Hardware hub",
}

# Views an unconfigured site may still reach.
SETUP_VIEWS = ("setup", "hardware")

# Tier ranking: a vehicle may move into an equal or roomier bay, never tighter.
TIER_RANK = {"small": 1, "medium": 2, "large": 3}
RETENTION_DAYS = int(os.environ.get("PARKPULSE_RETENTION_DAYS", "30"))


# ---------------------------------------------------------------------------
# Database
# ---------------------------------------------------------------------------


def get_db_connection():
    conn = sqlite3.connect(DATABASE, timeout=10)
    conn.row_factory = sqlite3.Row
    # WAL keeps readers (analytics, SSE-driven polling) off the writer's back,
    # and the busy timeout lets a gate write wait out a maintenance VACUUM
    # instead of failing with "database is locked".
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA busy_timeout = 10000")
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def create_tables():
    os.makedirs(os.path.dirname(DATABASE), exist_ok=True)
    conn = get_db_connection()

    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS bookings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            vehicle_number TEXT NOT NULL UNIQUE,
            slot_number INTEGER NOT NULL UNIQUE,
            booking_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
        """
    )

    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS parking_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            vehicle_number TEXT NOT NULL,
            slot_number INTEGER NOT NULL,
            booking_time TIMESTAMP,
            exit_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            status TEXT NOT NULL
        )
        """
    )

    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS reservations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            vehicle_number TEXT NOT NULL,
            slot_number INTEGER NOT NULL,
            reservation_date TEXT NOT NULL,
            entry_time TEXT NOT NULL,
            exit_time TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'Confirmed',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
        """
    )

    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_reservation_slot_time
        ON reservations(reservation_date, slot_number, entry_time, exit_time)
        """
    )

    # Camera scan: remember the vehicle category (SUV/sedan/hatchback).
    for table in ("bookings", "parking_history"):
        columns = [row[1] for row in conn.execute(f"PRAGMA table_info({table})")]
        if "vehicle_type" not in columns:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN vehicle_type TEXT")

    lot_config.ensure_schema(conn)
    eventlog.ensure_schema(conn)

    conn.commit()
    conn.close()


def current_lot() -> dict:
    conn = get_db_connection()
    try:
        return lot_config.read_lot(conn)
    finally:
        conn.close()


def serialise_reservation(row: sqlite3.Row, zone) -> dict:
    start, end = window_to_utc(
        row["reservation_date"], row["entry_time"], row["exit_time"], zone
    )
    return {
        "id": row["id"],
        "vehicle_number": row["vehicle_number"],
        "slot_number": row["slot_number"],
        "reservation_date": row["reservation_date"],
        "entry_time": row["entry_time"],
        "exit_time": row["exit_time"],
        "status": row["status"],
        "starts_at": start.strftime("%Y-%m-%dT%H:%M:%SZ") if start else None,
        "ends_at": end.strftime("%Y-%m-%dT%H:%M:%SZ") if end else None,
        "created_at": iso_utc(row["created_at"]),
        "created_at_local": local_iso(row["created_at"]),
    }


# ---------------------------------------------------------------------------
# Validation
# ---------------------------------------------------------------------------


def normalise_plate(value) -> str:
    # Only text is a plate. ``str()`` on a dict silently produced plates like
    # "{'VEHICLE':" — real corruption that reached the database.
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        return ""
    return re.sub(r"\s+", "", str(value)).upper()[:PLATE_MAX_LENGTH]


def plate_is_valid(plate: str) -> bool:
    return bool(plate) and bool(PLATE_PATTERN.match(plate))


def valid_reservation_date(value, zone) -> bool:
    try:
        return date.fromisoformat(value) >= local_today(zone)
    except (ValueError, TypeError):
        return False


def validate_window(date_value, entry, exit_time, zone):
    """Return an error message, or None when the local window is bookable."""
    if not valid_reservation_date(date_value, zone):
        return "Select a valid reservation date."

    entry_clock = parse_hhmm(entry)
    exit_clock = parse_hhmm(exit_time)

    if not entry_clock or not exit_clock:
        return "Enter valid entry and exit times."

    if entry_clock >= exit_clock:
        return "Exit time must be later than entry time."

    if date_value == local_today(zone).isoformat():
        now_local = local_now(zone)
        if entry_clock < now_local.time().replace(second=0, microsecond=0):
            return "Entry time cannot be in the past."

    return None


# ---------------------------------------------------------------------------
# Occupancy (UTC boundaries, local-authored windows)
# ---------------------------------------------------------------------------


def active_reservations(conn, zone, now_utc) -> dict[int, sqlite3.Row]:
    """Reservations whose local window contains *now*, keyed by bay."""
    today = now_utc.astimezone(zone).date().isoformat()
    rows = conn.execute(
        """
        SELECT * FROM reservations
        WHERE status = 'Confirmed' AND reservation_date = ?
        """,
        (today,),
    ).fetchall()

    active: dict[int, sqlite3.Row] = {}
    for row in rows:
        start, end = window_to_utc(
            row["reservation_date"], row["entry_time"], row["exit_time"], zone
        )
        if start and end and start <= now_utc < end:
            active[row["slot_number"]] = row
    return active


def upcoming_reservations(conn, zone, now_utc) -> dict[int, sqlite3.Row]:
    """The next still-relevant hold per bay, keyed by bay."""
    today = now_utc.astimezone(zone).date().isoformat()
    rows = conn.execute(
        """
        SELECT * FROM reservations
        WHERE status = 'Confirmed' AND reservation_date >= ?
        ORDER BY reservation_date ASC, entry_time ASC
        """,
        (today,),
    ).fetchall()

    upcoming: dict[int, sqlite3.Row] = {}
    for row in rows:
        _, end = window_to_utc(
            row["reservation_date"], row["entry_time"], row["exit_time"], zone
        )
        if not end or end <= now_utc:
            continue
        upcoming.setdefault(row["slot_number"], row)
    return upcoming


def bookings_by_slot(conn) -> dict[int, sqlite3.Row]:
    rows = conn.execute(
        "SELECT slot_number, vehicle_number, vehicle_type, booking_time FROM bookings"
    ).fetchall()
    return {row["slot_number"]: row for row in rows}


# ---------------------------------------------------------------------------
# Views
# ---------------------------------------------------------------------------


def needs_setup() -> bool:
    conn = get_db_connection()
    try:
        return not lot_config.configured(conn)
    finally:
        conn.close()


@app.route("/")
def home():
    if needs_setup():
        return redirect("/setup", code=302)
    return render_template(
        "index.html", view="dashboard", title=VIEW_TITLES["dashboard"]
    )


@app.route("/<view_name>")
def view_page(view_name):
    if view_name == "parking":  # retired route, folded into the overview hub
        return redirect("/", code=302)
    if view_name == "dashboard":
        return redirect("/", code=302)
    if view_name not in VIEW_TITLES:
        abort(404)
    if view_name not in SETUP_VIEWS and needs_setup():
        return redirect("/setup", code=302)
    return render_template(
        "index.html", view=view_name, title=VIEW_TITLES[view_name]
    )


# ---------------------------------------------------------------------------
# Lot + bays
# ---------------------------------------------------------------------------


@app.get("/api/lot")
def get_lot():
    lot = current_lot()
    return jsonify(
        {
            "name": lot["name"],
            "total_slots": lot["total_slots"],
            "timezone": lot["timezone"],
            "tier_counts": lot["tier_counts"],
            "bays": lot["bays"],
            "zones": lot["zones"],
            "updated_at": iso_utc(lot["updated_at"]),
            "server_time": iso_utc(utc_now()),
        }
    )


@app.get("/api/slots")
def get_slots():
    lot = current_lot()
    zone = site_zone(lot["timezone"])
    now = utc_now()

    conn = get_db_connection()
    try:
        bookings = bookings_by_slot(conn)
        active = active_reservations(conn, zone, now)
        upcoming = upcoming_reservations(conn, zone, now)
        tags = eventlog.watchlist_map(conn)
    finally:
        conn.close()

    slots = []
    for bay in lot["bays"]:
        slot = bay["id"]
        booking = bookings.get(slot)
        held = active.get(slot)
        reservation = upcoming.get(slot) or held

        occupied = booking is not None or held is not None
        vehicle = ""
        source = ""
        vehicle_type = None

        if booking is not None:
            vehicle = booking["vehicle_number"]
            source = "Immediate Booking"
            vehicle_type = booking["vehicle_type"]
        elif held is not None:
            vehicle = held["vehicle_number"]
            source = "Active Reservation"

        started = parse_db_utc(booking["booking_time"]) if booking is not None else None
        occupied_for = (
            max(0, int((now - started).total_seconds() // 60)) if started else None
        )

        slots.append(
            {
                "id": slot,
                "label": bay["label"],
                "tier": bay["tier"],
                "occupied": occupied,
                "vehicle": vehicle,
                "source": source,
                "vehicle_type": vehicle_type,
                "reservation": serialise_reservation(reservation, zone) if reservation else None,
                "reserved": reservation is not None,
                "booking_time": iso_utc(booking["booking_time"]) if booking else None,
                "occupied_for_minutes": occupied_for,
                "watchlist_tag": tags.get(vehicle) if vehicle else None,
            }
        )

    return jsonify(slots)


# ---------------------------------------------------------------------------
# Immediate bookings
# ---------------------------------------------------------------------------


@app.post("/api/book")
def book_slot():
    data = request.get_json(silent=True) or {}
    vehicle = normalise_plate(data.get("vehicle"))

    if not vehicle:
        return jsonify({"message": "Enter a vehicle number as text, e.g. KA05HJ8821."}), 400

    if not plate_is_valid(vehicle):
        return jsonify({"message": "That is not a usable registration number."}), 400

    lot = current_lot()
    zone = site_zone(lot["timezone"])
    now = utc_now()

    conn = get_db_connection()
    try:
        conn.execute("BEGIN IMMEDIATE")

        existing = conn.execute(
            "SELECT id FROM bookings WHERE vehicle_number = ?", (vehicle,)
        ).fetchone()
        if existing:
            conn.rollback()
            return jsonify({"message": "This vehicle already has a booking."}), 400

        occupied = set(bookings_by_slot(conn))
        occupied |= set(active_reservations(conn, zone, now))

        requested = data.get("slot")
        available = None
        if requested not in (None, ""):
            try:
                wanted = int(requested)
            except (TypeError, ValueError):
                conn.rollback()
                return jsonify({"message": "That bay number is not valid."}), 400
            labels = {bay["id"] for bay in lot["bays"]}
            if wanted not in labels:
                conn.rollback()
                return jsonify({"message": "That bay does not exist in this lot."}), 400
            if wanted in occupied:
                conn.rollback()
                return jsonify({"message": "That bay is already taken."}), 409
            available = wanted

        if available is None:
            available = next(
                (bay["id"] for bay in lot["bays"] if bay["id"] not in occupied),
                None,
            )
        if available is None:
            conn.rollback()
            return jsonify({"message": "Parking is full."}), 400

        vehicle_type = str(data.get("vehicle_type") or "").strip().lower() or None
        if vehicle_type not in (None, "suv", "sedan", "hatchback", "ev"):
            vehicle_type = None

        conn.execute(
            "INSERT INTO bookings (vehicle_number, slot_number, vehicle_type) VALUES (?, ?, ?)",
            (vehicle, available, vehicle_type),
        )
        label = next((bay["label"] for bay in lot["bays"] if bay["id"] == available), str(available))
        actor = str(data.get("attendant_id") or "operator").strip()[:40] or "operator"
        eventlog.record_audit(
            conn,
            actor=actor,
            action="manual_entry",
            entity="bay",
            entity_id=available,
            after={"vehicle": vehicle, "slot_number": available, "vehicle_type": vehicle_type},
            reason="Manual entry",
        )
        conn.commit()
        return jsonify(
            {
                "message": f"{vehicle} parked in {label}.",
                "slot_number": available,
                "label": label,
                "vehicle": vehicle,
            }
        )

    except sqlite3.Error:
        conn.rollback()
        app.logger.exception("Immediate booking failed")
        return jsonify({"message": "Could not complete booking. Please try again."}), 500
    finally:
        conn.close()


@app.post("/api/cancel")
def cancel_booking():
    data = request.get_json(silent=True) or {}
    vehicle = normalise_plate(data.get("vehicle"))

    if not vehicle:
        return jsonify({"message": "Enter a vehicle number."}), 400

    conn = get_db_connection()
    try:
        conn.execute("BEGIN IMMEDIATE")
        booking = conn.execute(
            "SELECT * FROM bookings WHERE vehicle_number = ?", (vehicle,)
        ).fetchone()

        if booking is None:
            conn.rollback()
            return jsonify({"message": "No booking found for this vehicle."}), 404

        conn.execute(
            """
            INSERT INTO parking_history
            (vehicle_number, slot_number, booking_time, status, vehicle_type)
            VALUES (?, ?, ?, 'Cancelled', ?)
            """,
            (
                booking["vehicle_number"],
                booking["slot_number"],
                booking["booking_time"],
                booking["vehicle_type"],
            ),
        )
        conn.execute("DELETE FROM bookings WHERE vehicle_number = ?", (vehicle,))
        conn.commit()

        return jsonify({"message": f"Booking cancelled for {vehicle}."})

    except sqlite3.Error:
        conn.rollback()
        app.logger.exception("Immediate cancellation failed")
        return jsonify({"message": "Could not cancel booking."}), 500
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Reservations
# ---------------------------------------------------------------------------


def busy_slots(conn, date_value, entry, exit_time, zone, today_iso, now) -> set[int]:
    """Bays unavailable for a local window: overlapping holds + live bookings."""
    rows = conn.execute(
        """
        SELECT slot_number FROM reservations
        WHERE reservation_date = ? AND status = 'Confirmed'
          AND entry_time < ? AND exit_time > ?
        """,
        (date_value, exit_time, entry),
    ).fetchall()

    busy = {row["slot_number"] for row in rows}

    if date_value == today_iso:
        busy |= set(bookings_by_slot(conn))
        del now  # kept for signature clarity; bookings have no end time yet

    return busy


@app.post("/api/reservations/availability")
def check_reservation_availability():
    data = request.get_json(silent=True) or {}
    lot = current_lot()
    zone = site_zone(lot["timezone"])
    now = utc_now()

    date_value = str(data.get("date", ""))
    entry = str(data.get("entry_time", ""))
    exit_time = str(data.get("exit_time", ""))

    error = validate_window(date_value, entry, exit_time, zone)
    if error:
        return jsonify({"message": error}), 400

    conn = get_db_connection()
    try:
        busy = busy_slots(
            conn, date_value, entry, exit_time, zone, local_today(zone).isoformat(), now
        )
    finally:
        conn.close()

    available = [
        slot for slot in range(1, lot["total_slots"] + 1) if slot not in busy
    ]

    return jsonify(
        {
            "available_slots": available,
            "total_slots": lot["total_slots"],
            "message": (
                "Available slots found."
                if available
                else "No slots available for this time period."
            ),
        }
    )


@app.post("/api/reservations/book")
def create_reservation():
    data = request.get_json(silent=True) or {}
    lot = current_lot()
    zone = site_zone(lot["timezone"])

    vehicle = normalise_plate(data.get("vehicle"))
    date_value = str(data.get("date", ""))
    entry = str(data.get("entry_time", ""))
    exit_time = str(data.get("exit_time", ""))

    if not vehicle:
        return jsonify({"message": "Enter a vehicle number."}), 400

    error = validate_window(date_value, entry, exit_time, zone)
    if error:
        return jsonify({"message": error}), 400

    try:
        slot_number = int(data.get("slot_number"))
    except (ValueError, TypeError):
        return jsonify({"message": "Select a valid parking slot."}), 400

    if not 1 <= slot_number <= lot["total_slots"]:
        return jsonify({"message": "Invalid parking slot."}), 400

    conn = get_db_connection()
    try:
        conn.execute("BEGIN IMMEDIATE")

        conflict = conn.execute(
            """
            SELECT id FROM reservations
            WHERE reservation_date = ? AND slot_number = ? AND status = 'Confirmed'
              AND entry_time < ? AND exit_time > ?
            """,
            (date_value, slot_number, exit_time, entry),
        ).fetchone()
        if conflict:
            conn.rollback()
            return jsonify(
                {"message": "This slot is already reserved during that time."}
            ), 409

        if date_value == local_today(zone).isoformat():
            if slot_number in bookings_by_slot(conn):
                conn.rollback()
                return jsonify(
                    {
                        "message": "This slot is currently occupied by an immediate booking."
                    }
                ), 409

        conn.execute(
            """
            INSERT INTO reservations
            (vehicle_number, slot_number, reservation_date, entry_time, exit_time, status)
            VALUES (?, ?, ?, ?, ?, 'Confirmed')
            """,
            (vehicle, slot_number, date_value, entry, exit_time),
        )
        conn.commit()

        return jsonify(
            {
                "message": f"Reservation confirmed! Your slot is P{slot_number}.",
                "slot_number": slot_number,
            }
        )

    except sqlite3.Error:
        conn.rollback()
        app.logger.exception("Reservation failed")
        return jsonify({"message": "Could not complete reservation. Please try again."}), 500
    finally:
        conn.close()


@app.get("/api/reservations")
def get_reservations():
    lot = current_lot()
    zone = site_zone(lot["timezone"])

    status = request.args.get("status")
    date_from = request.args.get("from")
    date_to = request.args.get("to")

    where = []
    params: list = []
    if status:
        where.append("status = ?")
        params.append(status)
    if date_from:
        where.append("reservation_date >= ?")
        params.append(date_from)
    if date_to:
        where.append("reservation_date <= ?")
        params.append(date_to)

    clause = f"WHERE {' AND '.join(where)}" if where else ""

    conn = get_db_connection()
    try:
        rows = conn.execute(
            f"""
            SELECT * FROM reservations {clause}
            ORDER BY reservation_date DESC, entry_time DESC
            """,
            params,
        ).fetchall()
    finally:
        conn.close()

    return jsonify([serialise_reservation(row, zone) for row in rows])


@app.post("/api/reservations/cancel")
def cancel_reservation():
    data = request.get_json(silent=True) or {}

    try:
        reservation_id = int(data.get("reservation_id"))
    except (ValueError, TypeError):
        return jsonify({"message": "Invalid reservation ID."}), 400

    conn = get_db_connection()
    try:
        conn.execute("BEGIN IMMEDIATE")
        reservation = conn.execute(
            "SELECT * FROM reservations WHERE id = ? AND status = 'Confirmed'",
            (reservation_id,),
        ).fetchone()

        if reservation is None:
            conn.rollback()
            return jsonify({"message": "Reservation not found or already cancelled."}), 404

        conn.execute(
            "UPDATE reservations SET status = 'Cancelled' WHERE id = ?",
            (reservation_id,),
        )
        conn.commit()
        return jsonify({"message": "Reservation cancelled successfully."})

    except sqlite3.Error:
        conn.rollback()
        app.logger.exception("Reservation cancellation failed")
        return jsonify({"message": "Could not cancel reservation."}), 500
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Ledger (cursor paginated)
# ---------------------------------------------------------------------------


@app.get("/api/history")
def get_history():
    limit = min(max(int(request.args.get("limit", 50)), 1), 200)
    before = request.args.get("before", type=int)
    status = (request.args.get("status") or "all").lower()
    query = (request.args.get("q") or "").strip()
    use_regex = request.args.get("regex") in ("1", "true", "yes")
    slot = request.args.get("slot", type=int)
    offset = max(0, request.args.get("offset", type=int, default=0))
    sort = (request.args.get("sort") or "").strip().lower()
    direction = "ASC" if (request.args.get("dir") or "").lower() == "asc" else "DESC"
    sortable = {"id", "vehicle_number", "slot_number", "status", "booking_time", "exit_time"}

    where: list[str] = []
    params: list = []

    if before:
        where.append("id < ?")
        params.append(before)
    if status == "cancelled":
        where.append("status = 'Cancelled'")
    elif status == "completed":
        where.append("status <> 'Cancelled'")
    if slot:
        where.append("slot_number = ?")
        params.append(slot)

    if query:
        if use_regex and len(query) <= 80:
            # Operator convenience: validated Python regex, capped length.
            try:
                pattern = re.compile(query, re.IGNORECASE)
            except re.error:
                return jsonify({"message": "Invalid regular expression."}), 400
            where.append("vehicle_number LIKE ?")
            params.append("%")  # coarse SQL prefilter; refined in Python below
        else:
            where.append("UPPER(vehicle_number) LIKE ?")
            params.append(f"%{query.upper()}%")

    clause = f"WHERE {' AND '.join(where)}" if where else ""

    if sort in sortable:
        # NULLs sink to the bottom for both directions.
        order = f"({sort} IS NULL), {sort} {direction}, id DESC"
        page_limit = limit if not (query and use_regex) else 500
    else:
        order = "id DESC"
        page_limit = limit + 1 if not (query and use_regex) else 500

    conn = get_db_connection()
    try:
        rows = conn.execute(
            f"SELECT * FROM parking_history {clause} ORDER BY {order} LIMIT ? OFFSET ?",
            (*params, page_limit, 0 if (query and use_regex) else offset),
        ).fetchall()

        total = conn.execute(
            f"SELECT COUNT(*) AS n FROM parking_history {clause}", params
        ).fetchone()["n"]
    finally:
        conn.close()

    records = []
    for row in rows:
        if query and use_regex and not pattern.search(row["vehicle_number"]):
            continue
        records.append(
            {
                "id": row["id"],
                "vehicle_number": row["vehicle_number"],
                "slot_number": row["slot_number"],
                "vehicle_type": row["vehicle_type"],
                "status": row["status"],
                "booked_at": iso_utc(row["booking_time"]),
                "released_at": iso_utc(row["exit_time"]),
                "booked_at_local": local_iso(row["booking_time"]),
                "released_at_local": local_iso(row["exit_time"]),
            }
        )

    has_more = len(records) > limit
    page = records[:limit]
    cursor_mode = sort not in sortable

    return jsonify(
        {
            "records": page,
            "next_cursor": page[-1]["id"] if page and has_more and cursor_mode else None,
            "has_more": has_more,
            "total": total,
            "page_size": limit,
            "offset": 0 if cursor_mode else offset,
            "sorted_by": sort if not cursor_mode else "id",
            "direction": direction.lower(),
        }
    )


# ---------------------------------------------------------------------------
# Analytics + forecast
# ---------------------------------------------------------------------------


@app.get("/api/analytics")
def get_analytics():
    lot = current_lot()
    days = min(max(int(request.args.get("days", 7)), 1), 90)

    conn = get_db_connection()
    try:
        payload = analytics_engine.build_analytics(conn, lot, days=days)
    finally:
        conn.close()

    return jsonify(payload)


@app.get("/api/prediction")
def get_prediction():
    lot = current_lot()
    prediction = predict_parking_demand(
        db_path=DATABASE,
        timezone_name=lot["timezone"],
        capacity=lot["total_slots"],
    )

    if not isinstance(prediction, dict):
        return jsonify(
            {
                "success": False,
                "message": prediction,
                "capacity": lot["total_slots"],
                "timezone": lot["timezone"],
            }
        )

    return jsonify(
        {
            "success": True,
            "predicted_demand": prediction["hourly_predictions"],
            "peak_hour": prediction["peak_hour"],
            "peak_demand": prediction["peak_demand"],
            "peak_hour_formatted": prediction["peak_hour_formatted"],
            "demand_level": prediction["demand_level"],
            "quietest_hour": prediction["quietest_hour"],
            "quietest_hour_formatted": prediction["quietest_hour_formatted"],
            "recommendation": prediction["recommendation"],
            "sample_size": prediction["sample_size"],
            "capacity": prediction["capacity"],
            "timezone": prediction["timezone"],
        }
    )


# ---------------------------------------------------------------------------
# Camera scan
# ---------------------------------------------------------------------------


def _decode_image(payload):
    import base64 as _base64

    import cv2
    import numpy as np

    raw = payload.get("image") or ""
    if "," in raw:
        raw = raw.split(",", 1)[1]
    try:
        buf = np.frombuffer(_base64.b64decode(raw), dtype=np.uint8)
    except Exception:
        return None
    if buf.size == 0:
        return None
    return cv2.imdecode(buf, cv2.IMREAD_COLOR)


def _publish(event_row, conn=None) -> None:
    if event_row is None:
        return
    payload = eventlog.serialize_event(event_row)
    plate = payload.get("plate_normalized") or payload.get("plate_raw")

    if plate and conn is not None:
        payload["watchlist_tag"] = eventlog.tag_for(conn, plate)
    elif plate:
        watch_conn = get_db_connection()
        try:
            payload["watchlist_tag"] = eventlog.tag_for(watch_conn, plate)
        finally:
            watch_conn.close()

    eventlog.BROKER.publish({"type": "scan_event", "event": payload})


def _log_failure(conn, *, phase, reason, plate_raw=None, confidence=None, latency=None):
    event_id = eventlog.record_scan(
        conn,
        phase=phase,
        decision="Failed",
        plate_raw=plate_raw,
        confidence=confidence,
        latency_ms=latency,
        reason=reason,
    )
    row = eventlog.event_by_id(conn, event_id)
    if row:
        _publish(row, conn)


@app.post("/api/scan")
def scan_vehicle():
    data = request.get_json(silent=True) or {}
    phase = data.get("phase", "entry")
    actor = (data.get("attendant_id") or "").strip()[:40] or None

    if phase not in ("entry", "exit"):
        return jsonify({"message": "phase must be 'entry' or 'exit'."}), 400

    lot = current_lot()
    zone = site_zone(lot["timezone"])
    now = utc_now()

    conn = get_db_connection()
    try:
        # Pre-read path: an LPR camera that already has the text (Hikvision,
        # Dahua and Axis all can) pushes the plate instead of an image frame.
        pushed_plate = normalise_plate(data.get("plate"))
        if pushed_plate and not data.get("image"):
            if not plate_is_valid(pushed_plate):
                return jsonify({"message": "That plate is not a usable registration."}), 400
            try:
                confidence = float(data.get("confidence"))
            except (TypeError, ValueError):
                confidence = 0.9
            confidence = max(0.0, min(1.0, confidence))
            category = str(data.get("category") or "sedan").strip().lower()
            if category not in ("suv", "sedan", "hatchback"):
                category = "sedan"
            meta = {"source": "lpr-webhook", "gate": data.get("gate") or "gate-1"}
            if phase == "entry":
                return _scan_entry(
                    conn, lot, zone, now, pushed_plate, pushed_plate,
                    category, confidence, None, meta, actor,
                )
            return _scan_exit(
                conn, lot, pushed_plate, pushed_plate, category,
                confidence, None, meta, actor,
            )

        img = _decode_image(data)
        if img is None:
            _log_failure(conn, phase=phase, reason="unreadable_image")
            return jsonify({"message": "Could not read the attached photo."}), 400

        try:
            from ml_model.vision.config import VisionError
            from ml_model.vision.pipeline import process_frame
        except ImportError as exc:
            _log_failure(conn, phase=phase, reason="vision_unavailable")
            return jsonify(
                {
                    "message": "Vision dependencies are not installed. Run: pip install -r requirements.txt",
                    "detail": str(exc),
                }
            ), 503

        try:
            result = process_frame(img)
        except VisionError as exc:
            _log_failure(conn, phase=phase, reason=str(exc)[:200])
            return jsonify({"message": str(exc)}), 503
        except Exception:
            app.logger.exception("Camera scan failed")
            _log_failure(conn, phase=phase, reason="pipeline_exception")
            return jsonify({"message": "Scan failed. Please try again."}), 500

        vehicles = result.get("vehicles") or []

        if not vehicles:
            _log_failure(conn, phase=phase, reason="no_vehicle_detected")
            return jsonify(
                {
                    "message": "No vehicle detected. Move closer to the camera or improve the lighting."
                }
            ), 422

        chosen_index = data.get("vehicle_index")
        if len(vehicles) > 1 and chosen_index is None:
            candidates = []
            for index, candidate in enumerate(vehicles):
                plate_info = candidate.get("plate") or {}
                candidates.append(
                    {
                        "index": index,
                        "category": candidate.get("category"),
                        "plate": plate_info.get("text") or "",
                        "confidence": plate_info.get("confidence"),
                        "dims": candidate.get("dims"),
                    }
                )
            _log_failure(conn, phase=phase, reason="multiple_vehicles")
            return (
                jsonify(
                    {
                        "message": f"{len(vehicles)} vehicles in frame. Choose the one at the barrier.",
                        "needs_choice": True,
                        "candidates": candidates,
                    }
                ),
                409,
            )

        try:
            index = int(chosen_index) if chosen_index is not None else 0
        except (TypeError, ValueError):
            index = 0

        vehicle = vehicles[max(0, min(index, len(vehicles) - 1))]
        category = vehicle["category"]
        plate_info = vehicle["plate"] or {}
        plate_raw = plate_info.get("text", "") or ""
        confidence = plate_info.get("confidence")
        latency = result.get("timing_ms", {}).get("total")
        meta = {"dims": vehicle.get("dims"), "timing_ms": result.get("timing_ms")}

        if not plate_raw:
            _log_failure(
                conn,
                phase=phase,
                reason="plate_unreadable",
                confidence=confidence,
                latency=latency,
            )
            return jsonify(
                {
                    "message": "Vehicle seen, but the number plate could not be read. Retake the photo.",
                    "category": category,
                    "dims": vehicle["dims"],
                }
            ), 422

        plate = normalise_plate(plate_raw)

        if phase == "entry":
            return _scan_entry(conn, lot, zone, now, plate, plate_raw, category, confidence, latency, meta, actor)
        return _scan_exit(conn, lot, plate, plate_raw, category, confidence, latency, meta, actor)

    finally:
        conn.close()


def _scan_entry(conn, lot, zone, now, plate, plate_raw, category, confidence, latency, meta, actor):
    conn.execute("BEGIN IMMEDIATE")
    try:
        existing = conn.execute(
            "SELECT id FROM bookings WHERE vehicle_number = ?", (plate,)
        ).fetchone()
        if existing:
            conn.rollback()
            _log_failure(conn, phase="entry", reason="duplicate_plate", plate_raw=plate_raw, confidence=confidence, latency=latency)
            return jsonify({"message": f"{plate} already has an active booking."}), 400

        occupied = set(bookings_by_slot(conn)) | set(active_reservations(conn, zone, now))

        from ml_model.slot_allocation import allocate

        slot = allocate(
            category,
            occupied,
            tiers=lot["tiers"],
            total_slots=lot["total_slots"],
        )
        if slot is None:
            conn.rollback()
            _log_failure(conn, phase="entry", reason="no_fitting_bay", plate_raw=plate_raw, confidence=confidence, latency=latency)
            return jsonify({"message": f"No bay fits a {category} right now."}), 400

        conn.execute(
            """
            INSERT INTO bookings (vehicle_number, slot_number, vehicle_type)
            VALUES (?, ?, ?)
            """,
            (plate, slot, category),
        )
        conn.commit()
    except sqlite3.Error:
        conn.rollback()
        app.logger.exception("Scan booking failed")
        _log_failure(conn, phase="entry", reason="booking_exception", plate_raw=plate_raw)
        return jsonify({"message": "Could not complete the booking."}), 500

    event_id = eventlog.record_scan(
        conn,
        phase="entry",
        decision="Allocated",
        plate_raw=plate_raw,
        plate_normalized=plate,
        confidence=confidence,
        latency_ms=latency,
        slot_number=slot,
        category=category,
        actor=actor,
        meta=meta,
    )
    _publish(eventlog.event_by_id(conn, event_id), conn)

    return jsonify(
        {
            "message": f"{plate} ({category}) allocated to slot {slot}.",
            "phase": "entry",
            "plate": plate,
            "category": category,
            "slot": slot,
            "dims": meta.get("dims"),
            "confidence": confidence,
            "timing_ms": meta.get("timing_ms"),
            "event_id": event_id,
        }
    )


def _scan_exit(conn, lot, plate, plate_raw, category, confidence, latency, meta, actor):
    conn.execute("BEGIN IMMEDIATE")
    try:
        booking = conn.execute(
            "SELECT * FROM bookings WHERE vehicle_number = ?", (plate,)
        ).fetchone()
        if booking is None:
            conn.rollback()
            _log_failure(conn, phase="exit", reason="no_active_booking", plate_raw=plate_raw, confidence=confidence, latency=latency)
            return jsonify({"message": f"No active booking found for {plate}."}), 404

        conn.execute(
            """
            INSERT INTO parking_history
            (vehicle_number, slot_number, booking_time, status, vehicle_type)
            VALUES (?, ?, ?, 'Completed', ?)
            """,
            (
                booking["vehicle_number"],
                booking["slot_number"],
                booking["booking_time"],
                booking["vehicle_type"] or category,
            ),
        )
        conn.execute("DELETE FROM bookings WHERE id = ?", (booking["id"],))
        conn.commit()
        slot = booking["slot_number"]
    except sqlite3.Error:
        conn.rollback()
        app.logger.exception("Scan exit failed")
        _log_failure(conn, phase="exit", reason="exit_exception", plate_raw=plate_raw)
        return jsonify({"message": "Could not complete parking out."}), 500

    event_id = eventlog.record_scan(
        conn,
        phase="exit",
        decision="Freed",
        plate_raw=plate_raw,
        plate_normalized=plate,
        confidence=confidence,
        latency_ms=latency,
        slot_number=slot,
        category=category,
        actor=actor,
        meta=meta,
    )
    _publish(eventlog.event_by_id(conn, event_id), conn)

    return jsonify(
        {
            "message": f"{plate} parked out. Slot {slot} is free.",
            "phase": "exit",
            "plate": plate,
            "category": category,
            "slot": slot,
            "timing_ms": meta.get("timing_ms"),
            "event_id": event_id,
        }
    )


# ---------------------------------------------------------------------------
# Gate events + audit + live stream
# ---------------------------------------------------------------------------


@app.get("/api/events")
def get_events():
    conn = get_db_connection()
    try:
        payload = eventlog.query_events(
            conn,
            limit=request.args.get("limit", default=25, type=int),
            before=request.args.get("before", type=int),
            decision=request.args.get("decision"),
            phase=request.args.get("phase"),
            min_confidence=request.args.get("min_confidence", type=float),
            max_confidence=request.args.get("max_confidence", type=float),
            plate=request.args.get("plate"),
            review_only=request.args.get("review") in ("1", "true", "yes"),
            sort=(request.args.get("sort") or "").strip().lower() or None,
            direction=(request.args.get("dir") or "desc").lower(),
            offset=request.args.get("offset", default=0, type=int),
        )
        tags = eventlog.watchlist_map(conn)
    finally:
        conn.close()

    for event in payload["events"]:
        plate = event.get("plate_normalized") or event.get("plate_raw")
        event["watchlist_tag"] = tags.get(plate) if plate else None

    return jsonify(payload)


@app.get("/api/audit")
def get_audit():
    limit = min(max(int(request.args.get("limit", 20)), 1), 100)
    conn = get_db_connection()
    try:
        return jsonify({"entries": eventlog.recent_audit(conn, limit=limit)})
    finally:
        conn.close()


@app.post("/api/events/<int:event_id>/override")
def override_event(event_id):
    data = request.get_json(silent=True) or {}

    plate = normalise_plate(data.get("plate"))
    reason = (data.get("reason") or "").strip()[:120]
    attendant = (data.get("attendant_id") or "").strip()[:40]
    notes = (data.get("notes") or "").strip()[:400]
    apply_to_booking = bool(data.get("apply_to_booking", True))

    if not plate or not plate_is_valid(plate):
        return jsonify({"message": "Enter the corrected registration number."}), 400
    if not reason:
        return jsonify({"message": "Select a reason for the override."}), 400
    if not attendant:
        return jsonify({"message": "Attendant ID is required for an audited override."}), 400

    conn = get_db_connection()
    try:
        row = eventlog.event_by_id(conn, event_id)
        if row is None:
            return jsonify({"message": "Event not found."}), 404

        before = {
            "plate_normalized": row["plate_normalized"],
            "decision": row["decision"],
            "slot_number": row["slot_number"],
        }

        conn.execute(
            """
            UPDATE scan_events
            SET plate_normalized = ?, decision = 'Overridden',
                override_reason = ?, actor = ?
            WHERE id = ?
            """,
            (plate, reason, attendant, event_id),
        )

        booking_updated = False
        if apply_to_booking and row["slot_number"] is not None:
            current = conn.execute(
                "SELECT vehicle_number FROM bookings WHERE slot_number = ?",
                (row["slot_number"],),
            ).fetchone()
            if current and normalise_plate(current["vehicle_number"]) == normalise_plate(
                row["plate_normalized"] or ""
            ):
                clash = conn.execute(
                    "SELECT id FROM bookings WHERE vehicle_number = ? AND slot_number <> ?",
                    (plate, row["slot_number"]),
                ).fetchone()
                if clash is None:
                    conn.execute(
                        "UPDATE bookings SET vehicle_number = ? WHERE slot_number = ?",
                        (plate, row["slot_number"]),
                    )
                    booking_updated = True

        conn.commit()

        eventlog.record_audit(
            conn,
            actor=attendant,
            action="override_plate",
            entity="scan_event",
            entity_id=event_id,
            before=before,
            after={
                "plate_normalized": plate,
                "decision": "Overridden",
                "booking_updated": booking_updated,
            },
            reason=reason,
            notes=notes,
        )

        updated = eventlog.event_by_id(conn, event_id)
        _publish(updated, conn)

        return jsonify(
            {
                "message": f"Event #{event_id} corrected to {plate}.",
                "booking_updated": booking_updated,
                "event": eventlog.serialize_event(updated),
            }
        )
    except sqlite3.Error:
        conn.rollback()
        app.logger.exception("Event override failed")
        return jsonify({"message": "Could not record the override."}), 500
    finally:
        conn.close()


@app.post("/api/bays/<int:slot_id>/override")
def override_bay(slot_id):
    data = request.get_json(silent=True) or {}

    action = (data.get("action") or "").strip().lower()
    plate = normalise_plate(data.get("plate"))
    reason = (data.get("reason") or "").strip()[:120] or "Manual Entry"
    attendant = (data.get("attendant_id") or "").strip()[:40]
    notes = (data.get("notes") or "").strip()[:400]

    if action not in ("assign", "release", "reassign"):
        return jsonify({"message": "action must be assign, release or reassign."}), 400
    if not attendant:
        return jsonify({"message": "Attendant ID is required for an audited override."}), 400
    if action in ("assign", "reassign") and not plate_is_valid(plate):
        return jsonify({"message": "Enter a valid registration number."}), 400

    lot = current_lot()
    if not 1 <= slot_id <= lot["total_slots"]:
        return jsonify({"message": "Bay does not exist in this lot."}), 404

    zone = site_zone(lot["timezone"])
    now = utc_now()

    conn = get_db_connection()
    try:
        conn.execute("BEGIN IMMEDIATE")

        bookings = bookings_by_slot(conn)
        active = active_reservations(conn, zone, now)

        current_booking = bookings.get(slot_id)
        current_reservation = active.get(slot_id)

        if action == "assign" and (current_booking or current_reservation):
            conn.rollback()
            return jsonify(
                {"message": f"Bay P{slot_id:02d} is not empty. Release it or use reassign."}
            ), 409

        if action == "release" and not (current_booking or current_reservation):
            conn.rollback()
            return jsonify({"message": f"Bay P{slot_id:02d} is already empty."}), 409

        before = {
            "booking": dict(current_booking) if current_booking else None,
            "reservation_id": current_reservation["id"] if current_reservation else None,
        }

        if action == "release" and current_reservation is not None:
            conn.execute(
                "UPDATE reservations SET status = 'Cancelled' WHERE id = ?",
                (current_reservation["id"],),
            )

        if current_booking is not None and action in ("release", "reassign"):
            conn.execute(
                """
                INSERT INTO parking_history
                (vehicle_number, slot_number, booking_time, status, vehicle_type)
                VALUES (?, ?, ?, 'Cancelled', ?)
                """,
                (
                    current_booking["vehicle_number"],
                    current_booking["slot_number"],
                    current_booking["booking_time"],
                    current_booking["vehicle_type"],
                ),
            )
            conn.execute(
                "DELETE FROM bookings WHERE slot_number = ?", (slot_id,)
            )

        if action in ("assign", "reassign"):
            clash = conn.execute(
                "SELECT slot_number FROM bookings WHERE vehicle_number = ?", (plate,)
            ).fetchone()
            if clash:
                conn.rollback()
                return jsonify(
                    {
                        "message": f"{plate} is already parked in P{clash['slot_number']:02d}."
                    }
                ), 409

            conn.execute(
                "INSERT INTO bookings (vehicle_number, slot_number) VALUES (?, ?)",
                (plate, slot_id),
            )

        conn.commit()

        audit_id = eventlog.record_audit(
            conn,
            actor=attendant,
            action=f"bay_{action}",
            entity="bay",
            entity_id=slot_id,
            before=before,
            after={"action": action, "plate": plate or None, "slot_number": slot_id},
            reason=reason,
            notes=notes,
        )

        event_id = eventlog.record_scan(
            conn,
            phase="exit" if action == "release" else "entry",
            decision="Overridden",
            plate_raw=plate or (current_booking["vehicle_number"] if current_booking else None),
            plate_normalized=plate or (current_booking["vehicle_number"] if current_booking else None),
            slot_number=slot_id,
            actor=attendant,
            reason=None,
            meta={"override": action, "audit_id": audit_id},
        )
        event_row = eventlog.event_by_id(conn, event_id)
        if event_row:
            conn.execute(
                "UPDATE scan_events SET override_reason = ? WHERE id = ?",
                (reason, event_id),
            )
            conn.commit()
            event_row = eventlog.event_by_id(conn, event_id)
            _publish(event_row, conn)

        label = plate or (current_booking["vehicle_number"] if current_booking else "vehicle")
        return jsonify(
            {
                "message": f"Bay P{slot_id:02d} updated ({action}) for {label}.",
                "bay": slot_id,
                "action": action,
                "audit_id": audit_id,
                "event_id": event_id,
            }
        )

    except sqlite3.Error:
        conn.rollback()
        app.logger.exception("Bay override failed")
        return jsonify({"message": "Could not apply the override."}), 500
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Watchlist — tags that change how a plate is handled
# ---------------------------------------------------------------------------


@app.get("/api/watchlist")
def get_watchlist():
    conn = get_db_connection()
    try:
        return jsonify({"tags": list(eventlog.WATCHLIST_TAGS),
                        "entries": eventlog.list_watchlist(conn)})
    finally:
        conn.close()


@app.post("/api/watchlist")
def post_watchlist():
    data = request.get_json(silent=True) or {}
    plate = normalise_plate(data.get("plate"))
    tag = (data.get("tag") or "").strip()
    note = (data.get("note") or "").strip()[:200] or None
    attendant = (data.get("attendant_id") or "").strip()[:40]

    if not plate or not plate_is_valid(plate):
        return jsonify({"message": "Enter a valid registration number."}), 400
    if tag not in eventlog.WATCHLIST_TAGS:
        return jsonify({"message": "Choose one of: " + ", ".join(eventlog.WATCHLIST_TAGS)}), 400
    if not attendant:
        return jsonify({"message": "Attendant ID is required."}), 400

    conn = get_db_connection()
    try:
        previous = eventlog.tag_for(conn, plate)
        entry = eventlog.set_watch(conn, plate, tag, note)
        conn.commit()
        eventlog.record_audit(
            conn,
            actor=attendant,
            action="watchlist_set",
            entity="plate",
            entity_id=plate,
            before={"tag": previous},
            after={"tag": tag, "note": note},
        )
    finally:
        conn.close()

    return jsonify({"message": f"{plate} tagged {tag}.", "entry": entry})


@app.delete("/api/watchlist/<plate>")
def delete_watchlist(plate):
    cleaned = normalise_plate(plate)
    attendant = (request.args.get("attendant_id") or "").strip()[:40]

    conn = get_db_connection()
    try:
        removed = eventlog.clear_watch(conn, cleaned)
        if not removed:
            return jsonify({"message": "That plate is not on the watchlist."}), 404
        conn.commit()
        eventlog.record_audit(
            conn,
            actor=attendant or "console",
            action="watchlist_clear",
            entity="plate",
            entity_id=cleaned,
        )
    finally:
        conn.close()

    return jsonify({"message": f"{cleaned} removed from the watchlist."})


# ---------------------------------------------------------------------------
# Approve a low-confidence read without retyping the plate
# ---------------------------------------------------------------------------


@app.post("/api/events/<int:event_id>/approve")
def approve_event(event_id):
    data = request.get_json(silent=True) or {}
    attendant = (data.get("attendant_id") or "").strip()[:40]

    if not attendant:
        return jsonify({"message": "Attendant ID is required to approve a read."}), 400

    lot = current_lot()
    zone = site_zone(lot["timezone"])
    now = utc_now()

    conn = get_db_connection()
    try:
        row = eventlog.event_by_id(conn, event_id)
        if row is None:
            return jsonify({"message": "Event not found."}), 404
        if row["decision"] == "Overridden":
            return jsonify({"message": "This read was already corrected by hand."}), 409

        plate = row["plate_normalized"] or row["plate_raw"]
        if not plate or not plate_is_valid(plate):
            return (
                jsonify({"message": "No usable plate on this event. Override it instead."}),
                400,
            )

        phase = row["phase"]
        category = row["category"] or "unknown"
        slot_number = row["slot_number"]
        allocated = False
        before = {"decision": row["decision"], "slot_number": slot_number}

        conn.execute("BEGIN IMMEDIATE")
        try:
            if phase == "entry":
                existing = conn.execute(
                    "SELECT slot_number FROM bookings WHERE vehicle_number = ?", (plate,)
                ).fetchone()
                if existing is not None:
                    slot_number = existing["slot_number"]
                else:
                    occupied = set(bookings_by_slot(conn)) | set(
                        active_reservations(conn, zone, now)
                    )
                    from ml_model.slot_allocation import allocate

                    slot = allocate(
                        category,
                        occupied,
                        tiers=lot["tiers"],
                        total_slots=lot["total_slots"],
                    )
                    if slot is None:
                        conn.rollback()
                        return jsonify({"message": f"No bay fits a {category} right now."}), 409
                    conn.execute(
                        "INSERT INTO bookings (vehicle_number, slot_number, vehicle_type)"
                        " VALUES (?, ?, ?)",
                        (plate, slot, category),
                    )
                    slot_number = slot
                    allocated = True
                decision = "Allocated"
            else:
                booking = conn.execute(
                    "SELECT * FROM bookings WHERE vehicle_number = ?", (plate,)
                ).fetchone()
                if booking is not None:
                    conn.execute(
                        """
                        INSERT INTO parking_history
                        (vehicle_number, slot_number, booking_time, status, vehicle_type)
                        VALUES (?, ?, ?, 'Completed', ?)
                        """,
                        (
                            booking["vehicle_number"],
                            booking["slot_number"],
                            booking["booking_time"],
                            booking["vehicle_type"] or category,
                        ),
                    )
                    conn.execute("DELETE FROM bookings WHERE id = ?", (booking["id"],))
                    slot_number = booking["slot_number"]
                decision = "Freed"

            conn.execute(
                """
                UPDATE scan_events
                SET decision = ?, slot_number = ?, actor = ?, override_reason = 'Approved'
                WHERE id = ?
                """,
                (decision, slot_number, attendant, event_id),
            )
            conn.commit()
        except sqlite3.Error:
            conn.rollback()
            app.logger.exception("Approve failed")
            return jsonify({"message": "Could not approve this read."}), 500

        eventlog.record_audit(
            conn,
            actor=attendant,
            action="approve_event",
            entity="scan_event",
            entity_id=event_id,
            before=before,
            after={"decision": decision, "slot_number": slot_number},
            reason="Confidence approved",
        )

        updated = eventlog.event_by_id(conn, event_id)
        _publish(updated, conn)
        payload = eventlog.serialize_event(updated)
        payload["watchlist_tag"] = eventlog.tag_for(conn, plate)

        return jsonify(
            {
                "message": f"Event #{event_id} approved as {decision}.",
                "allocated": allocated,
                "event": payload,
            }
        )
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Move a parked vehicle between bays (no cancel / re-book dance)
# ---------------------------------------------------------------------------


@app.post("/api/bays/<int:slot_id>/move")
def move_bay(slot_id):
    data = request.get_json(silent=True) or {}
    attendant = (data.get("attendant_id") or "").strip()[:40]
    target = data.get("target_slot")

    if not attendant:
        return jsonify({"message": "Attendant ID is required to move a vehicle."}), 400
    try:
        target = int(target)
    except (TypeError, ValueError):
        return jsonify({"message": "Choose a destination bay."}), 400
    if target == slot_id:
        return jsonify({"message": "Pick a different destination bay."}), 400

    lot = current_lot()
    if not (1 <= slot_id <= lot["total_slots"]) or not (
        1 <= target <= lot["total_slots"]
    ):
        return jsonify({"message": "That bay does not exist in this lot."}), 404

    zone = site_zone(lot["timezone"])
    now = utc_now()

    conn = get_db_connection()
    booking = None
    audit_id = None
    try:
        conn.execute("BEGIN IMMEDIATE")
        booking = conn.execute(
            "SELECT * FROM bookings WHERE slot_number = ?", (slot_id,)
        ).fetchone()
        if booking is None:
            conn.rollback()
            return jsonify({"message": f"Bay P{slot_id:02d} holds no vehicle to move."}), 409

        taken = conn.execute(
            "SELECT 1 FROM bookings WHERE slot_number = ?", (target,)
        ).fetchone()
        held = active_reservations(conn, zone, now)
        if taken is not None or target in held:
            conn.rollback()
            return jsonify({"message": f"Bay P{target:02d} is not free."}), 409

        category = booking["vehicle_type"] or "unknown"
        required = CATEGORY_TIER.get(category, "medium")
        describe = "an unidentified vehicle" if category == "unknown" else f"a {category}"
        destination_tier = lot["tiers"].get(target, "small")

        if TIER_RANK.get(destination_tier, 0) < TIER_RANK.get(required, 0):
            conn.rollback()
            return (
                jsonify(
                    {
                        "message": (
                            f"P{target:02d} is a {destination_tier} bay; {describe} "
                            f"needs {required} or larger."
                        )
                    }
                ),
                409,
            )

        conn.execute(
            "UPDATE bookings SET slot_number = ? WHERE id = ?", (target, booking["id"])
        )
        conn.commit()

        audit_id = eventlog.record_audit(
            conn,
            actor=attendant,
            action="bay_move",
            entity="booking",
            entity_id=booking["id"],
            before={"slot_number": slot_id},
            after={"slot_number": target},
            reason="Operator move",
        )
    except sqlite3.Error:
        conn.rollback()
        app.logger.exception("Bay move failed")
        return jsonify({"message": "Could not move that vehicle."}), 500
    except Exception:
        # Any other error must still release the write lock, or every
        # subsequent request blocks on this transaction.
        conn.rollback()
        app.logger.exception("Bay move failed")
        return jsonify({"message": "Could not move that vehicle."}), 500
    finally:
        conn.close()

    eventlog.BROKER.publish(
        {"type": "bay_update", "from": slot_id, "to": target, "plate": booking["vehicle_number"]}
    )

    return jsonify(
        {
            "message": f"{booking['vehicle_number']} moved to P{target:02d}.",
            "from": slot_id,
            "to": target,
            "audit_id": audit_id,
        }
    )


# ---------------------------------------------------------------------------
# Shift handover + maintenance
# ---------------------------------------------------------------------------


@app.get("/api/shift/handover")
def shift_handover():
    hours = min(max(int(request.args.get("hours", 8)), 1), 24)
    lot = current_lot()
    zone = site_zone(lot["timezone"])
    now = utc_now()
    since = (now - timedelta(hours=hours)).strftime(DB_FORMAT)

    conn = get_db_connection()
    try:
        counts = {
            row["decision"]: row["n"]
            for row in conn.execute(
                "SELECT decision, COUNT(*) AS n FROM scan_events WHERE created_at >= ?"
                " GROUP BY decision",
                (since,),
            ).fetchall()
        }
        total_scans = conn.execute(
            "SELECT COUNT(*) AS n FROM scan_events WHERE created_at >= ?", (since,)
        ).fetchone()["n"]
        overrides = conn.execute(
            "SELECT COUNT(*) AS n FROM audit_log WHERE created_at >= ?"
            " AND action IN ('override_plate', 'bay_assign', 'bay_release', 'bay_move')",
            (since,),
        ).fetchone()["n"]
        low_confidence = conn.execute(
            "SELECT COUNT(*) AS n FROM scan_events WHERE created_at >= ?"
            " AND confidence IS NOT NULL AND confidence < ?",
            (since, eventlog.REVIEW_CONFIDENCE),
        ).fetchone()["n"]
        median_dwell = analytics_engine.build_analytics(conn, lot, days=1)["dwell"][
            "median_minutes"
        ]
        active_now = active_reservations(conn, zone, now)
        booked_slots = {row["slot_number"] for row in bookings_by_slot(conn).values()}
        # Union, not sum: a reservation on an occupied bay is still one bay.
        occupied_now = len(booked_slots | set(active_now))
        alerts = [
            dict(row)
            for row in conn.execute(
                "SELECT plate, tag FROM plate_watchlist WHERE tag = 'Alert'"
            ).fetchall()
        ]
    finally:
        conn.close()

    return jsonify(
        {
            "generated_at": iso_utc(now),
            "generated_at_local": local_iso(now),
            "window_hours": hours,
            "lot": {"name": lot["name"], "total_slots": lot["total_slots"]},
            "scans": total_scans,
            "allocated": counts.get("Allocated", 0),
            "freed": counts.get("Freed", 0),
            "failed": counts.get("Failed", 0),
            "overridden": counts.get("Overridden", 0),
            "overrides": overrides,
            "low_confidence": low_confidence,
            "median_dwell_minutes": median_dwell,
            "occupied_now": occupied_now,
            "available_now": max(0, lot["total_slots"] - occupied_now),
            "alerts_on_watchlist": len(alerts),
        }
    )


@app.post("/api/admin/maintenance")
def run_maintenance():
    days = request.args.get("days", type=int) or RETENTION_DAYS
    days = min(max(days, 1), 3650)
    cutoff = (utc_now() - timedelta(days=days)).strftime(DB_FORMAT)

    conn = get_db_connection()
    try:
        removed_events = conn.execute(
            "DELETE FROM scan_events WHERE created_at < ?", (cutoff,)
        ).rowcount
        # Only rows outside the window are pruned: a stay that ended
        # yesterday stays, even if it was cancelled.
        removed_history = conn.execute(
            "DELETE FROM parking_history"
            " WHERE (status = 'Cancelled' AND COALESCE(exit_time, booking_time) < ?)"
            "    OR (exit_time IS NOT NULL AND exit_time < ?)",
            (cutoff, cutoff),
        ).rowcount
        conn.commit()
        conn.execute("PRAGMA optimize")
        conn.execute("VACUUM")
    except sqlite3.Error:
        app.logger.exception("Maintenance failed")
        return jsonify({"message": "Maintenance failed."}), 500
    finally:
        conn.close()

    return jsonify(
        {
            "message": f"Pruned data older than {days} days.",
            "retention_days": days,
            "cutoff_utc": cutoff,
            "removed_scan_events": removed_events,
            "removed_history": removed_history,
            "vacuumed": True,
        }
    )


@app.get("/api/events/stream")
def stream_events():
    """SSE fan-out. Short-lived by design so sync workers can serve it too."""
    max_seconds = min(
        max(request.args.get("max_seconds", default=STREAM_MAX_SECONDS, type=int), 1),
        120,
    )

    def generate():
        inbox = eventlog.BROKER.subscribe()
        try:
            yield "retry: 3000\n\n"
            yield "event: hello\n"
            yield "data: " + json.dumps(
                {
                    "type": "hello",
                    "server_time": iso_utc(utc_now()),
                    "subscribers": eventlog.BROKER.subscriber_count,
                }
            ) + "\n\n"

            deadline = time.monotonic() + max_seconds
            last_beat = time.monotonic()

            while time.monotonic() < deadline:
                try:
                    payload = inbox.get(timeout=1.0)
                except queue.Empty:
                    if time.monotonic() - last_beat >= STREAM_HEARTBEAT_SECONDS:
                        last_beat = time.monotonic()
                        yield ": keep-alive\n\n"
                    continue

                yield "event: scan\ndata: " + json.dumps(payload) + "\n\n"
                last_beat = time.monotonic()
        except GeneratorExit:
            return
        finally:
            eventlog.BROKER.unsubscribe(inbox)

    return Response(
        stream_with_context(generate()),
        headers={
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


# ---------------------------------------------------------------------------
# Gate simulator — exercises the console with no camera and no weights
# ---------------------------------------------------------------------------

SIMULATED_SCANS = {
    "clean": {
        "phase": "entry",
        "decision": "Allocated",
        "plate_normalized": "KA01AB1234",
        "confidence": 0.98,
        "category": "sedan",
        "latency_ms": 190.0,
    },
    "borderline": {
        "phase": "entry",
        "decision": "Allocated",
        "plate_normalized": "MH12DE4432",
        "confidence": 0.58,
        "category": "suv",
        "latency_ms": 245.0,
    },
    "failed": {
        "phase": "entry",
        "decision": "Failed",
        "plate_raw": "TN09BQ",
        "confidence": 0.31,
        "reason": "plate_unreadable",
        "category": "hatchback",
        "latency_ms": 320.0,
    },
    "multi": {
        "phase": "entry",
        "decision": "Allocated",
        "plate_normalized": "KA05HJ8821",
        "confidence": 0.83,
        "category": "sedan",
        "latency_ms": 410.0,
        "meta": {"candidates": 3, "chosen": 1, "simulated": True},
    },
}


@app.post("/api/dev/simulate")
def simulate_scan():
    """Record a synthetic gate event so the console can be exercised headless.

    Deliberately event-only: a debug endpoint must never mutate bay inventory.
    """
    data = request.get_json(silent=True) or {}
    scenario = (data.get("scenario") or "clean").strip().lower()
    preset = SIMULATED_SCANS.get(scenario)

    if preset is None:
        return (
            jsonify({"message": "Unknown scenario. Use: " + ", ".join(SIMULATED_SCANS)}),
            400,
        )

    conn = get_db_connection()
    try:
        meta = dict(preset.get("meta") or {})
        meta["simulated"] = True
        meta["scenario"] = scenario

        event_id = eventlog.record_scan(
            conn,
            phase=preset["phase"],
            decision=preset["decision"],
            plate_raw=preset.get("plate_raw"),
            plate_normalized=preset.get("plate_normalized"),
            confidence=preset.get("confidence"),
            latency_ms=preset.get("latency_ms"),
            reason=preset.get("reason"),
            category=preset.get("category"),
            actor="SIMULATOR",
            meta=meta,
        )
        conn.commit()
        row = eventlog.event_by_id(conn, event_id)
        _publish(row, conn)
        payload = eventlog.serialize_event(row)
    finally:
        conn.close()

    return jsonify({"message": f"Simulated {scenario} scan.", "event": payload})


# ---------------------------------------------------------------------------
# Health
# ---------------------------------------------------------------------------


@app.get("/healthz")
def healthz():
    checks: dict[str, str] = {}
    payload_lot = None
    status_code = 200

    try:
        conn = get_db_connection()
        conn.execute("SELECT 1").fetchone()
        lot = lot_config.read_lot(conn)
        counts = {
            "bookings": conn.execute("SELECT COUNT(*) AS n FROM bookings").fetchone()["n"],
            "reservations": conn.execute(
                "SELECT COUNT(*) AS n FROM reservations"
            ).fetchone()["n"],
            "history": conn.execute(
                "SELECT COUNT(*) AS n FROM parking_history"
            ).fetchone()["n"],
            "scan_events": conn.execute(
                "SELECT COUNT(*) AS n FROM scan_events"
            ).fetchone()["n"],
        }
        conn.close()
        checks["database"] = "ok"
        payload_lot = {"name": lot["name"], "total_slots": lot["total_slots"]}
    except (sqlite3.Error, OSError) as exc:
        checks["database"] = f"error: {exc}"
        status_code = 503
        counts = {}

    try:
        from ml_model.vision.config import DETECTOR_PATH, PLATE_OCR_PATH

        weights = os.path.exists(DETECTOR_PATH) and os.path.exists(PLATE_OCR_PATH)
    except Exception:
        weights = False

    return (
        jsonify(
            {
                "status": "ok" if status_code == 200 else "degraded",
                "version": API_VERSION,
                "time_utc": iso_utc(utc_now()),
                "checks": checks,
                "lot": payload_lot,
                "counts": counts,
                "vision": {"weights_present": weights},
                "live": {"sse_subscribers": eventlog.BROKER.subscriber_count},
            }
        ),
        status_code,
    )


# ---------------------------------------------------------------------------
# Error handling
# ---------------------------------------------------------------------------


@app.errorhandler(413)
def payload_too_large(_error):
    return (
        jsonify({"message": "Upload too large. The limit is 16 MB."}),
        413,
    )


@app.errorhandler(404)
def not_found(error):
    if request.path.startswith("/api/"):
        return jsonify({"message": "Not found."}), 404
    return error, 404


@app.errorhandler(500)
def server_error(error):
    return jsonify({"message": "Internal error."}), 500


create_tables()

# A brand-new site can start deliberately blank: "/" then lands on /setup
# instead of an invented 12-bay lot.
if os.environ.get("PARKPULSE_BLANK_START") == "1":
    _blank = get_db_connection()
    try:
        setup_data.reset_site(_blank)
    finally:
        _blank.close()



# ---------------------------------------------------------------------------
# Zones, setup wizard and the demo site
# ---------------------------------------------------------------------------


def zone_states(conn, lot, now) -> dict[int, dict]:
    """Per-bay operational state, shared by /api/zones and the 2D plan."""
    zone = site_zone(lot["timezone"])
    bookings = bookings_by_slot(conn)
    active = active_reservations(conn, zone, now)
    upcoming = upcoming_reservations(conn, zone, now)
    tags = eventlog.watchlist_map(conn)

    states: dict[int, dict] = {}
    for bay in lot["bays"]:
        slot = bay["id"]
        booking = bookings.get(slot)
        held = active.get(slot)
        reservation = upcoming.get(slot) or held

        vehicle = ""
        vehicle_type = None
        if booking is not None:
            vehicle = booking["vehicle_number"]
            vehicle_type = booking["vehicle_type"]
        elif held is not None:
            vehicle = held["vehicle_number"]

        started = parse_db_utc(booking["booking_time"]) if booking is not None else None
        occupied_for = (
            max(0, int((now - started).total_seconds() // 60)) if started else None
        )

        if booking is not None or held is not None:
            status = "occupied"
        elif reservation is not None:
            status = "reserved"
        else:
            status = "vacant"

        states[slot] = {
            "status": status,
            "occupied": status == "occupied",
            "reserved": status == "reserved",
            "vehicle": vehicle,
            "vehicle_type": vehicle_type,
            "occupied_for_minutes": occupied_for,
            "reservation": serialise_reservation(reservation, zone) if reservation else None,
            "watchlist_tag": tags.get(vehicle) if vehicle else None,
        }
    return states


@app.get("/api/setup/status")
def setup_status():
    conn = get_db_connection()
    try:
        lot = lot_config.read_lot(conn)
        return jsonify(
            {
                "configured": lot_config.configured(conn),
                "zones": len(lot["zones"]),
                "bays": lot["total_slots"],
                "lot_name": lot["name"],
                "timezone": lot["timezone"],
                "layout_types": list(lot_config.LAYOUT_TYPES),
                "gate_types": list(lot_config.GATE_TYPES),
                "tiers": list(lot_config.TIER_ORDER),
            }
        )
    finally:
        conn.close()


@app.get("/api/zones")
def get_zones():
    now = utc_now()
    conn = get_db_connection()
    try:
        lot = lot_config.read_lot(conn)
        states = zone_states(conn, lot, now)
        rows = []
        for zone in lot["zones"]:
            bays = [bay for bay in lot["bays"] if bay["zone_id"] == zone["id"]]
            occupied = sum(1 for bay in bays if states[bay["id"]]["occupied"])
            reserved = sum(1 for bay in bays if states[bay["id"]]["reserved"])
            bay_count = len(bays)
            rows.append(
                {
                    "id": zone["id"],
                    "name": zone["name"],
                    "layout_type": zone["layout_type"],
                    "gate_type": zone["gate_type"],
                    "bay_count": bay_count,
                    "occupied": occupied,
                    "reserved": reserved,
                    "available": bay_count - occupied,
                    "occupancy_ratio": round(occupied / bay_count, 3) if bay_count else 0.0,
                }
            )
        return jsonify(
            {
                "lot_name": lot["name"],
                "timezone": lot["timezone"],
                "total_slots": lot["total_slots"],
                "zones": rows,
                "updated_at": iso_utc(now),
            }
        )
    finally:
        conn.close()


@app.get("/api/zones/<int:zone_id>/layout")
def get_zone_layout(zone_id: int):
    now = utc_now()
    conn = get_db_connection()
    try:
        lot = lot_config.read_lot(conn)
        zone = next((z for z in lot["zones"] if z["id"] == zone_id), None)
        if zone is None:
            return jsonify({"message": "Zone not found."}), 404

        bays = [bay for bay in lot["bays"] if bay["zone_id"] == zone_id]
        states = zone_states(conn, lot, now)
        plan = layout_engine.zone_plan(zone, bays)

        cells = []
        for cell in plan["cells"]:
            bay = next((b for b in bays if b["id"] == cell["bay_id"]), None)
            if bay is None:
                continue
            state = states[bay["id"]]
            cells.append(
                {
                    **cell,
                    "zone_id": zone_id,
                    "status": state["status"],
                    "occupied": state["occupied"],
                    "reserved": state["reserved"],
                    "vehicle": state["vehicle"],
                    "vehicle_type": state["vehicle_type"],
                    "occupied_for_minutes": state["occupied_for_minutes"],
                    "reservation": state["reservation"],
                    "watchlist_tag": state["watchlist_tag"],
                }
            )

        occupied = sum(1 for cell in cells if cell["occupied"])
        return jsonify(
            {
                "zone": zone,
                "lot": {"name": lot["name"], "timezone": lot["timezone"]},
                "plan": {
                    "layout_type": plan["layout_type"],
                    "gate_type": plan["gate_type"],
                    "grid": plan["grid"],
                    "lanes": plan["lanes"],
                    "turnaround": plan["turnaround"],
                    "gates": plan["gates"],
                },
                "bays": cells,
                "summary": {
                    "bay_count": len(cells),
                    "occupied": occupied,
                    "reserved": sum(1 for cell in cells if cell["reserved"]),
                    "available": len(cells) - occupied,
                    "occupancy_ratio": round(occupied / len(cells), 3) if cells else 0.0,
                },
                "server_time": iso_utc(now),
            }
        )
    finally:
        conn.close()


@app.post("/api/setup/wizard")
def setup_wizard():
    payload = request.get_json(silent=True) or {}
    try:
        spec = setup_data.validate_wizard(payload)
    except ValueError as error:
        return jsonify({"message": str(error)}), 400

    conn = get_db_connection()
    try:
        lot = setup_data.apply_wizard(conn, spec)
    except ValueError as error:
        conn.rollback()
        return jsonify({"message": str(error)}), 400
    except sqlite3.Error:
        conn.rollback()
        app.logger.exception("Setup wizard failed")
        return jsonify({"message": "Could not save that layout."}), 500
    finally:
        conn.close()

    return jsonify(
        {
            "ok": True,
            "message": f"Saved {len(spec['zones'])} zone(s) and {lot['total_slots']} bays.",
            "lot": {"name": lot["name"], "total_slots": lot["total_slots"], "timezone": lot["timezone"]},
            "zones": lot["zones"],
        }
    )


@app.post("/api/setup/reset")
def setup_reset():
    conn = get_db_connection()
    try:
        setup_data.reset_site(conn)
    except sqlite3.Error:
        conn.rollback()
        app.logger.exception("Reset failed")
        return jsonify({"message": "Could not reset the lot."}), 500
    finally:
        conn.close()
    return jsonify({"ok": True, "message": "Lot cleared. Define your zones."})


@app.post("/api/setup/demo")
def setup_demo():
    conn = get_db_connection()
    try:
        lot = setup_data.seed_demo(conn)
    except (ValueError, sqlite3.Error):
        conn.rollback()
        app.logger.exception("Demo seed failed")
        return jsonify({"message": "Could not load the demo lot."}), 500
    finally:
        conn.close()

    return jsonify(
        {
            "ok": True,
            "message": f"Demo lot loaded: {len(lot['zones'])} zones, {lot['total_slots']} bays.",
            "lot": {"name": lot["name"], "total_slots": lot["total_slots"], "timezone": lot["timezone"]},
            "zones": lot["zones"],
        }
    )


# ---------------------------------------------------------------------------
# Hardware hub: outbound testers for cameras and gate relays
# ---------------------------------------------------------------------------

HARDWARE_TIMEOUT = 6.0
HARDWARE_MAX_BYTES = 2_500_000


def guard_outbound(url: str):
    """Allow LAN gear, refuse anything pointing back inside this process."""
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https"):
        raise ValueError("Use an http:// or https:// URL.")
    if not parsed.hostname:
        raise ValueError("That URL has no host.")
    try:
        infos = socket.getaddrinfo(parsed.hostname, None)
    except socket.gaierror:
        raise ValueError("That hostname did not resolve on this network.")
    for info in infos:
        address = ipaddress.ip_address(info[4][0])
        if address.is_loopback or address.is_link_local or address.is_multicast or address.is_unspecified:
            raise ValueError("That address points back at the server — use the camera's LAN IP.")
    return parsed


@app.post("/api/hardware/test/camera")
def hardware_test_camera():
    payload = request.get_json(silent=True) or {}
    url = str(payload.get("url") or "").strip()
    if not url:
        return jsonify({"message": "Paste the camera snapshot URL."}), 400
    try:
        guard_outbound(url)
    except ValueError as error:
        return jsonify({"message": str(error)}), 400

    started = time.monotonic()
    try:
        request_obj = urllib.request.Request(url, headers={"User-Agent": "ParkPulse/1.0"})
        with urllib.request.urlopen(request_obj, timeout=HARDWARE_TIMEOUT) as response:
            content_type = response.headers.get("Content-Type", "")
            body = response.read(HARDWARE_MAX_BYTES + 1)
            status = response.status
    except Exception as error:  # noqa: BLE001 - surfaced to the operator verbatim
        return (
            jsonify(
                {
                    "ok": False,
                    "message": f"Camera did not answer: {error}",
                    "elapsed_ms": round((time.monotonic() - started) * 1000, 1),
                }
            ),
            502,
        )

    elapsed = round((time.monotonic() - started) * 1000, 1)
    if len(body) > HARDWARE_MAX_BYTES:
        return jsonify({"ok": False, "message": "Snapshot is larger than 2.5 MB.", "elapsed_ms": elapsed}), 502
    if not content_type.startswith("image/"):
        return (
            jsonify(
                {
                    "ok": False,
                    "message": f"That URL returned {content_type or 'no content type'}, not an image.",
                    "elapsed_ms": elapsed,
                }
            ),
            502,
        )

    encoded = base64.b64encode(body).decode("ascii")
    return jsonify(
        {
            "ok": True,
            "status": status,
            "content_type": content_type,
            "bytes": len(body),
            "elapsed_ms": elapsed,
            "data_url": f"data:{content_type};base64,{encoded}",
        }
    )


@app.post("/api/hardware/test/relay")
def hardware_test_relay():
    payload = request.get_json(silent=True) or {}
    url = str(payload.get("url") or "").strip()
    if not url:
        return jsonify({"message": "Paste the relay webhook URL."}), 400
    try:
        guard_outbound(url)
    except ValueError as error:
        return jsonify({"message": str(error)}), 400

    body = json.dumps(
        {"source": "parkpulse", "action": "test_pulse", "sent_at": iso_utc(utc_now())}
    ).encode("utf-8")

    started = time.monotonic()
    try:
        request_obj = urllib.request.Request(
            url, data=body, headers={"Content-Type": "application/json"}, method="POST"
        )
        with urllib.request.urlopen(request_obj, timeout=HARDWARE_TIMEOUT) as response:
            status = response.status
            reply = response.read(1024).decode("utf-8", "replace")
    except Exception as error:  # noqa: BLE001
        return (
            jsonify(
                {
                    "ok": False,
                    "message": f"Relay did not answer: {error}",
                    "elapsed_ms": round((time.monotonic() - started) * 1000, 1),
                }
            ),
            502,
        )

    return jsonify(
        {
            "ok": True,
            "status": status,
            "elapsed_ms": round((time.monotonic() - started) * 1000, 1),
            "reply": reply[:400],
        }
    )


if __name__ == "__main__":
    # Never expose the Werkzeug debugger by accident: opt in explicitly.
    is_debug = os.environ.get("FLASK_DEBUG", "0") == "1"
    # Bind all interfaces by default so the sandbox preview proxy can reach it.
    host = os.environ.get("PARKPULSE_HOST", "0.0.0.0")
    port = int(os.environ.get("PARKPULSE_PORT", os.environ.get("PORT", "5000")))
    app.run(host=host, port=port, debug=is_debug, threaded=True)
