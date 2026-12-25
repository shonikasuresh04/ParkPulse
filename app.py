"""ParkPulse — operator console backend.

Operating rules encoded here:
  * Storage and API timestamps are UTC; the browser renders site-local time.
  * Lot geometry (bay count, tiers, timezone) comes from SQLite, never constants.
  * Every camera decision is persisted as a scan event, failures included.
  * Human corrections are audited with actor + reason.
"""

from __future__ import annotations

import json
import os
import queue
import re
import sqlite3
import time
from datetime import date, datetime, timedelta

from flask import (
    Flask,
    Response,
    abort,
    jsonify,
    render_template,
    request,
    stream_with_context,
)

import analytics as analytics_engine
import events as eventlog
import lot_config
from ml_model.parking_prediction import predict_parking_demand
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
    "parking": "Lot monitor",
    "analytics": "Analytics",
    "events": "Gate review",
    "history": "History",
}


# ---------------------------------------------------------------------------
# Database
# ---------------------------------------------------------------------------


def get_db_connection():
    conn = sqlite3.connect(DATABASE, timeout=10)
    conn.row_factory = sqlite3.Row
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
    return re.sub(r"\s+", "", str(value or "")).upper()[:PLATE_MAX_LENGTH]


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


@app.route("/")
def home():
    return render_template(
        "index.html", view="dashboard", title=VIEW_TITLES["dashboard"]
    )


@app.route("/<view_name>")
def view_page(view_name):
    if view_name not in VIEW_TITLES:
        abort(404)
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
        return jsonify({"message": "Enter a vehicle number."}), 400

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

        available = next(
            (slot for slot in range(1, lot["total_slots"] + 1) if slot not in occupied),
            None,
        )
        if available is None:
            conn.rollback()
            return jsonify({"message": "Parking is full."}), 400

        conn.execute(
            "INSERT INTO bookings (vehicle_number, slot_number) VALUES (?, ?)",
            (vehicle, available),
        )
        conn.commit()
        return jsonify(
            {
                "message": f"Booking successful! Your slot is {available}.",
                "slot_number": available,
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


def _publish(event_row) -> None:
    eventlog.BROKER.publish(
        {"type": "scan_event", "event": eventlog.serialize_event(event_row)}
    )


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
        _publish(row)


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

        if not result["vehicles"]:
            _log_failure(conn, phase=phase, reason="no_vehicle_detected")
            return jsonify(
                {
                    "message": "No vehicle detected. Move closer to the camera or improve the lighting."
                }
            ), 422

        vehicle = result["vehicles"][0]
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
    _publish(eventlog.event_by_id(conn, event_id))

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
    _publish(eventlog.event_by_id(conn, event_id))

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
        )
    finally:
        conn.close()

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
        _publish(updated)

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
            _publish(event_row)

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


if __name__ == "__main__":
    app.run(debug=True, threaded=True)
