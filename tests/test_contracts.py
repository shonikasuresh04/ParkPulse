"""Contract tests for the operational-console backend.

Run from the repo root:  python -m pytest tests/ -q

Every test gets its own throwaway SQLite file via PARKPULSE_DB, so the
developer's working database is never touched.
"""

import importlib
import os
import sqlite3
import sys
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from timeutil import db_now  # noqa: E402

IST = ZoneInfo("Asia/Kolkata")


@pytest.fixture()
def appmod(tmp_path, monkeypatch):
    """Fresh app module + empty schema backed by a temp database."""
    monkeypatch.setenv("PARKPULSE_DB", str(tmp_path / "test.db"))
    for name in ("app", "events", "analytics", "lot_config", "layout", "setup_data", "timeutil"):
        sys.modules.pop(name, None)
    module = importlib.import_module("app")
    module.create_tables()
    return module


@pytest.fixture()
def client(appmod):
    return appmod.app.test_client()


@pytest.fixture()
def conn(appmod):
    connection = appmod.get_db_connection()
    yield connection
    connection.close()


def _utc(local_dt: datetime) -> str:
    return local_dt.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


# --------------------------------------------------------------------------- #
# lot configuration: no hardcoded bay count
# --------------------------------------------------------------------------- #

def test_default_lot_is_seeded_from_config(client):
    lot = client.get("/api/lot").get_json()
    assert lot["name"] == "Lot A"
    assert lot["total_slots"] == 12
    assert len(lot["bays"]) == 12
    assert sum(lot["tier_counts"].values()) == lot["total_slots"]


def test_slot_count_follows_database_not_a_constant(appmod, client):
    import lot_config

    conn = appmod.get_db_connection()
    try:
        lot_config.write_lot(conn, name="Lot B", total_slots=6,
                             timezone_name="Asia/Kolkata")
        conn.commit()
        lot = lot_config.read_lot(conn)
        assert lot["total_slots"] == 6
        assert [b["id"] for b in lot["bays"]] == list(range(1, 7))
        assert "/api/lot" and client.get("/api/lot").get_json()["total_slots"] == 6
    finally:
        conn.close()


def test_allocation_accepts_supplied_tiers():
    from ml_model import slot_allocation

    tiers = {1: "small", 2: "medium", 3: "large", 4: "large"}
    assert slot_allocation.allocate("suv", set(), tiers=tiers, total_slots=4) == 3
    assert slot_allocation.allocate("suv", {3, 4}, tiers=tiers, total_slots=4) is None
    # a small car may escalate to a bigger tier, never the reverse
    assert slot_allocation.allocate("hatchback", {1}, tiers=tiers, total_slots=4) == 2
    assert slot_allocation.allocate("sedan", set(), tiers=tiers, total_slots=4) == 2


# --------------------------------------------------------------------------- #
# scan events: UTC storage, local rendering, cursor pagination, filters
# --------------------------------------------------------------------------- #

def test_scan_events_store_utc_and_render_local(appmod, conn):
    import events

    event_id = events.record_scan(
        conn, phase="entry", decision="Allocated", plate_normalized="KA02MN1234",
        confidence=0.93, latency_ms=180.0, slot_number=3, category="sedan",
    )
    conn.commit()

    row = events.event_by_id(conn, event_id)
    payload = events.serialize_event(row)

    assert payload["created_at"].endswith("Z")
    assert payload["created_at_local"].endswith("+05:30")
    stored = conn.execute(
        "SELECT created_at FROM scan_events WHERE id = ?", (event_id,)
    ).fetchone()[0]
    assert stored.endswith("Z") is False  # sqlite keeps the canonical UTC form


def test_events_pagination_walks_without_duplicates(appmod, conn):
    import events

    ids = [
        events.record_scan(
            conn, phase="entry", decision="Allocated", plate_normalized=f"KA02MN{i:04d}",
            confidence=0.9,
        )
        for i in range(5)
    ]
    conn.commit()

    first = events.query_events(conn, limit=2)
    assert [e["id"] for e in first["events"]] == [ids[4], ids[3]]
    assert first["has_more"] is True

    second = events.query_events(conn, limit=2, before=first["next_cursor"])
    assert [e["id"] for e in second["events"]] == [ids[2], ids[1]]
    assert second["has_more"] is True

    third = events.query_events(conn, limit=2, before=second["next_cursor"])
    assert [e["id"] for e in third["events"]] == [ids[0]]
    assert third["has_more"] is False
    assert third["next_cursor"] is None


def test_events_confidence_and_decision_filters(appmod, conn):
    import events

    events.record_scan(conn, phase="entry", decision="Allocated",
                       plate_normalized="KA02MN1111", confidence=0.95)
    events.record_scan(conn, phase="entry", decision="Failed",
                       plate_raw="TN09BQ", confidence=0.42, reason="plate_unreadable")
    events.record_scan(conn, phase="entry", decision="Overridden",
                       plate_normalized="MH12DE4432", confidence=0.61)
    conn.commit()

    low = events.query_events(conn, max_confidence=0.70)
    assert [e["confidence"] for e in low["events"]] == [0.61, 0.42]
    # Confidence filters are factual: a correct read can still be low-confidence.
    # Whether it belongs in the review queue is a separate, resolved-aware call.
    by_confidence = {e["confidence"]: e["needs_review"] for e in low["events"]}
    assert by_confidence[0.42] is True
    assert by_confidence[0.61] is False  # already overridden by a human

    failed = events.query_events(conn, decision="Failed")
    assert len(failed["events"]) == 1
    assert failed["events"][0]["reason"] == "plate_unreadable"

    review = events.query_events(conn, review_only=True)
    assert [e["decision"] for e in review["events"]] == ["Failed"]


def test_events_endpoint_is_paginated(client):
    body = client.get("/api/events?limit=2").get_json()
    assert set(body) >= {"events", "next_cursor", "has_more", "page_size"}
    assert body["page_size"] == 2


# --------------------------------------------------------------------------- #
# audited overrides
# --------------------------------------------------------------------------- #

def test_event_override_requires_attendant_and_reason(client, conn, appmod):
    import events

    event_id = events.record_scan(
        conn, phase="entry", decision="Allocated",
        plate_raw="MH12DE443", plate_normalized="MH12DE443", confidence=0.58,
    )
    conn.commit()

    missing = client.post(f"/api/events/{event_id}/override",
                          json={"plate": "MH12DE4432", "reason": "Misread"})
    assert missing.status_code == 400

    bad_plate = client.post(
        f"/api/events/{event_id}/override",
        json={"plate": "!!", "reason": "Misread", "attendant_id": "ATT-07"},
    )
    assert bad_plate.status_code == 400

    ok = client.post(
        f"/api/events/{event_id}/override",
        json={"plate": "MH12DE4432", "reason": "Misread",
              "attendant_id": "ATT-07", "notes": "Boot obscured digit"},
    )
    assert ok.status_code == 200
    body = ok.get_json()
    assert body["event"]["plate_normalized"] == "MH12DE4432"
    assert body["event"]["decision"] == "Overridden"

    audit = client.get("/api/audit?limit=5").get_json()["entries"]
    assert audit[0]["action"] == "override_plate"
    assert audit[0]["actor"] == "ATT-07"
    assert audit[0]["reason"] == "Misread"


def test_bay_override_assign_release_and_validation(client):
    too_high = client.post("/api/bays/999/override",
                           json={"action": "assign", "plate": "KA02MN1234",
                                 "attendant_id": "ATT-07"})
    assert too_high.status_code == 404

    no_attendant = client.post("/api/bays/2/override",
                               json={"action": "assign", "plate": "KA02MN1234"})
    assert no_attendant.status_code == 400

    assigned = client.post("/api/bays/2/override",
                           json={"action": "assign", "plate": "ka 02 mn 1234",
                                 "attendant_id": "ATT-07"})
    assert assigned.status_code == 200
    slots = {s["id"]: s for s in client.get("/api/slots").get_json()}
    assert slots[2]["occupied"] is True
    assert slots[2]["vehicle"] == "KA02MN1234"

    again = client.post("/api/bays/2/override",
                        json={"action": "assign", "plate": "KA02MN9999",
                              "attendant_id": "ATT-07"})
    assert again.status_code == 409

    released = client.post("/api/bays/2/override",
                           json={"action": "release", "attendant_id": "ATT-07",
                                 "notes": "Barrier stuck"})
    assert released.status_code == 200
    slots = {s["id"]: s for s in client.get("/api/slots").get_json()}
    assert slots[2]["occupied"] is False


# --------------------------------------------------------------------------- #
# history pagination contract
# --------------------------------------------------------------------------- #

def test_history_returns_paged_object(client, conn):
    for i in range(5):
        conn.execute(
            "INSERT INTO parking_history (vehicle_number, slot_number, booking_time,"
            " exit_time, status) VALUES (?,?,?,?,?)",
            (f"KA02MN{i:04d}", (i % 12) + 1,
             db_now().replace("Z", ""), db_now().replace("Z", ""), "Completed"),
        )
    conn.commit()

    body = client.get("/api/history?limit=2").get_json()
    assert set(body) >= {"records", "next_cursor", "has_more", "total", "page_size"}
    assert body["total"] == 5
    assert len(body["records"]) == 2
    assert body["has_more"] is True

    page2 = client.get(f"/api/history?limit=2&before={body['next_cursor']}").get_json()
    assert len(page2["records"]) == 2
    ids = {r["id"] for r in body["records"]} & {r["id"] for r in page2["records"]}
    assert ids == set()


def test_history_plate_search_is_substring(client, conn):
    for plate in ("KA02MN1234", "MH12DE4432"):
        conn.execute(
            "INSERT INTO parking_history (vehicle_number, slot_number, booking_time,"
            " exit_time, status) VALUES (?,?,?,?,?)",
            (plate, 1, db_now().replace("Z", ""), db_now().replace("Z", ""), "Completed"),
        )
    conn.commit()

    body = client.get("/api/history?q=DE44").get_json()
    assert body["total"] == 1
    assert body["records"][0]["vehicle_number"] == "MH12DE4432"


def test_history_sorting_switches_to_offset_paging(client, conn):
    for slot in (3, 1, 2):
        conn.execute(
            "INSERT INTO parking_history (vehicle_number, slot_number, booking_time,"
            " exit_time, status) VALUES (?,?,?,?,?)",
            (f"KA02MN00{slot}", slot, db_now().replace("Z", ""),
             db_now().replace("Z", ""), "Completed"),
        )
    conn.commit()

    body = client.get("/api/history?sort=slot_number&dir=asc&limit=2").get_json()
    assert [r["slot_number"] for r in body["records"]] == [1, 2]
    assert body["sorted_by"] == "slot_number"
    assert body["total"] == 3
    assert body["next_cursor"] is None

    page2 = client.get("/api/history?sort=slot_number&dir=asc&limit=2&offset=2").get_json()
    assert [r["slot_number"] for r in page2["records"]] == [3]


def test_events_sort_by_confidence(appmod, conn):
    import events

    for confidence in (0.42, 0.91, 0.61):
        events.record_scan(conn, phase="entry", decision="Allocated",
                           plate_normalized="KA02MN1234", confidence=confidence)
    conn.commit()

    body = events.query_events(conn, sort="confidence", direction="asc", limit=10)
    assert [e["confidence"] for e in body["events"]] == [0.42, 0.61, 0.91]
    assert body["total"] == 3
    assert body["sorted_by"] == "confidence"


# --------------------------------------------------------------------------- #
# analytics: entries and exits are separate, in site-local hours
# --------------------------------------------------------------------------- #

def test_analytics_separates_entry_and_exit_hours(appmod, conn):
    import analytics
    import lot_config
    from timeutil import utc_now

    # The hourly curve is the trailing 24 hours, so build times relative to now.
    now_local = utc_now().astimezone(IST).replace(minute=0, second=0, microsecond=0)
    entry_local = now_local - timedelta(hours=3)
    exit_local = now_local - timedelta(hours=1)

    conn.execute(
        "INSERT INTO parking_history (vehicle_number, slot_number, booking_time,"
        " exit_time, status) VALUES (?,?,?,?,?)",
        ("KA02MN1234", 1, _utc(entry_local), _utc(exit_local), "Completed"),
    )
    conn.commit()

    lot = lot_config.read_lot(conn)
    payload = analytics.build_analytics(conn, lot, days=7)

    hourly = payload["hourly"]
    assert hourly["window_hours"] == 24
    assert hourly["labels"][-1] == f"{now_local.hour:02d}:00"
    entry_index = hourly["labels"].index(f"{entry_local.hour:02d}:00")
    exit_index = hourly["labels"].index(f"{exit_local.hour:02d}:00")

    assert hourly["entries"][entry_index] == 1
    assert hourly["entries"][exit_index] == 0
    assert hourly["exits"][exit_index] == 1
    assert hourly["exits"][entry_index] == 0
    assert len(hourly["labels"]) == 24


def test_dwell_buckets_and_turnover(appmod, conn):
    import analytics
    import lot_config

    start = datetime(2026, 12, 20, 9, 0, tzinfo=IST)
    for minutes, plate in ((20, "KA02MN1001"), (75, "KA02MN1002"), (300, "KA02MN1003")):
        conn.execute(
            "INSERT INTO parking_history (vehicle_number, slot_number, booking_time,"
            " exit_time, status) VALUES (?,?,?,?,?)",
            (plate, 1, _utc(start), _utc(start + timedelta(minutes=minutes)), "Completed"),
        )
    conn.commit()

    payload = analytics.build_analytics(conn, lot_config.read_lot(conn), days=7)
    buckets = {b["label"]: b["count"] for b in payload["dwell"]["buckets"]}
    assert buckets["<1h"] == 1
    assert buckets["1–2h"] == 1
    assert buckets["4–8h"] == 1
    assert payload["dwell"]["samples"] == 3
    assert payload["dwell"]["median_minutes"] == 75
    assert payload["turnover"]["per_bay_24h"] >= 0


def test_analytics_has_no_revenue_fields(client):
    payload = client.get("/api/analytics").get_json()
    text = repr(payload).lower()
    assert "revenue" not in text
    assert "price" not in text
    assert payload["timezone"] == "Asia/Kolkata"


# --------------------------------------------------------------------------- #
# prediction: cancelled stays are not demand, hours are local
# --------------------------------------------------------------------------- #

def test_prediction_ignores_cancelled_bookings(appmod, conn):
    import lot_config
    from ml_model import parking_prediction

    base = datetime(2026, 12, 18, 0, 0, tzinfo=IST)
    for hour in (8, 9, 10, 17, 18, 19):
        conn.execute(
            "INSERT INTO parking_history (vehicle_number, slot_number, booking_time,"
            " exit_time, status) VALUES (?,?,?,?,?)",
            ("KA02MN1234", 1, _utc(base + timedelta(hours=hour)),
             _utc(base + timedelta(hours=hour, minutes=30)), "Completed"),
        )
    for hour in (2, 3, 4, 5, 6, 7):
        conn.execute(
            "INSERT INTO parking_history (vehicle_number, slot_number, booking_time,"
            " exit_time, status) VALUES (?,?,?,?,?)",
            ("KA02MN9999", 2, _utc(base + timedelta(hours=hour)),
             _utc(base + timedelta(hours=hour, minutes=30)), "Cancelled"),
        )
    conn.commit()

    lot = lot_config.read_lot(conn)
    result = parking_prediction.predict_parking_demand(
        db_path=appmod.DATABASE,
        timezone_name=lot["timezone"],
        capacity=lot["total_slots"],
    )

    assert isinstance(result, dict), result
    assert result["sample_size"] == 6           # cancelled rows excluded
    assert result["capacity"] == lot["total_slots"]
    busy = sum(result["hourly_predictions"][h] for h in (8, 9, 10, 17, 18, 19)) / 6
    quiet = sum(result["hourly_predictions"][h] for h in (2, 3, 4, 5, 6, 7)) / 6
    assert busy > quiet
    assert 0 <= result["peak_hour"] <= 23


def test_prediction_admits_when_data_is_thin(appmod):
    from ml_model import parking_prediction

    result = parking_prediction.predict_parking_demand(db_path=appmod.DATABASE)
    assert isinstance(result, str)
    assert "not enough" in result.lower()


def test_prediction_endpoint_shape(client):
    body = client.get("/api/prediction").get_json()
    assert "available" in body or "unavailable" in body or "message" in body


# --------------------------------------------------------------------------- #
# pilot hardening
# --------------------------------------------------------------------------- #

def test_healthz_reports_database_and_lot(client):
    body = client.get("/healthz").get_json()
    assert body["status"] == "ok"
    assert body["checks"]["database"] == "ok"
    assert body["version"] == "2.0.0"
    assert body["lot"]["total_slots"] == 12


def test_content_length_cap_is_16mb(appmod):
    assert appmod.app.config["MAX_CONTENT_LENGTH"] == 16 * 1024 * 1024


def test_unknown_route_returns_json_404(client):
    response = client.get("/api/nope")
    assert response.status_code == 404
    assert response.get_json()["message"]


# --------------------------------------------------------------------------- #
# Step 4: watchlist, approve, move, handover, maintenance, simulator
# --------------------------------------------------------------------------- #

def test_watchlist_tag_round_trip_and_slot_annotation(appmod, client, conn):
    created = client.post(
        "/api/watchlist",
        json={"plate": "ka 02 mn 1234", "tag": "VIP", "attendant_id": "ATT-07"},
    )
    assert created.status_code == 200
    assert created.get_json()["entry"]["tag"] == "VIP"

    bad = client.post(
        "/api/watchlist",
        json={"plate": "KA02MN1234", "tag": "Nope", "attendant_id": "ATT-07"},
    )
    assert bad.status_code == 400

    conn.execute(
        "INSERT INTO bookings (vehicle_number, slot_number, vehicle_type) VALUES (?,?,?)",
        ("KA02MN1234", 3, "sedan"),
    )
    conn.commit()

    slots = {slot["id"]: slot for slot in client.get("/api/slots").get_json()}
    assert slots[3]["watchlist_tag"] == "VIP"
    assert slots[3]["occupied_for_minutes"] is not None

    listing = client.get("/api/watchlist").get_json()
    assert listing["tags"] == ["VIP", "Staff", "Contractor", "Alert"]
    assert listing["entries"][0]["plate"] == "KA02MN1234"

    removed = client.delete("/api/watchlist/KA02MN1234?attendant_id=ATT-07")
    assert removed.status_code == 200
    assert client.delete("/api/watchlist/KA02MN1234").status_code == 404


def test_events_expose_watchlist_tag(appmod, client, conn):
    import events

    client.post("/api/watchlist", json={"plate": "MH12DE4432", "tag": "Alert", "attendant_id": "ATT-07"})
    events.record_scan(conn, phase="entry", decision="Allocated",
                       plate_normalized="MH12DE4432", confidence=0.55)
    conn.commit()

    payload = client.get("/api/events?limit=5").get_json()
    assert payload["events"][0]["watchlist_tag"] == "Alert"


def test_approve_event_allocates_a_bay(appmod, client, conn):
    import events

    event_id = events.record_scan(
        conn, phase="entry", decision="Failed", plate_raw="KA02MN7777",
        plate_normalized="KA02MN7777", confidence=0.48, category="sedan",
        reason="plate_unreadable",
    )
    conn.commit()

    missing_id = client.post(f"/api/events/{event_id}/approve", json={})
    assert missing_id.status_code == 400

    approved = client.post(
        f"/api/events/{event_id}/approve", json={"attendant_id": "ATT-07"}
    )
    assert approved.status_code == 200
    body = approved.get_json()
    assert body["event"]["decision"] == "Allocated"
    assert body["allocated"] is True

    slots = {slot["id"]: slot for slot in client.get("/api/slots").get_json()}
    assert slots[body["event"]["slot_number"]]["vehicle"] == "KA02MN7777"

    audit = client.get("/api/audit?limit=1").get_json()["entries"][0]
    assert audit["action"] == "approve_event"

    again = client.post(
        f"/api/events/{event_id}/approve", json={"attendant_id": "ATT-07"}
    )
    assert again.status_code == 200  # idempotent: already allocated to that plate


def test_move_bay_respects_tiers(appmod, client, conn):
    lot = client.get("/api/lot").get_json()
    large = next(bay["id"] for bay in lot["bays"] if bay["tier"] == "large")
    small = next(bay["id"] for bay in lot["bays"] if bay["tier"] == "small")
    medium_free = next(
        bay["id"]
        for bay in lot["bays"]
        if bay["tier"] in ("medium", "large") and bay["id"] != large
    )

    conn.execute(
        "INSERT INTO bookings (vehicle_number, slot_number, vehicle_type) VALUES (?,?,?)",
        ("KA02MN8888", large, "suv"),
    )
    conn.commit()

    too_small = client.post(
        f"/api/bays/{large}/move",
        json={"target_slot": small, "attendant_id": "ATT-07"},
    )
    assert too_small.status_code == 409
    assert "needs large" in too_small.get_json()["message"]

    moved = client.post(
        f"/api/bays/{large}/move",
        json={"target_slot": medium_free, "attendant_id": "ATT-07"},
    )
    assert moved.status_code == 200

    slots = {slot["id"]: slot for slot in client.get("/api/slots").get_json()}
    assert slots[large]["occupied"] is False
    assert slots[medium_free]["vehicle"] == "KA02MN8888"

    audit = client.get("/api/audit?limit=1").get_json()["entries"][0]
    assert audit["action"] == "bay_move"


def test_handover_reports_shift_telemetry(client):
    payload = client.get("/api/shift/handover").get_json()
    assert set(payload) >= {
        "scans", "allocated", "overridden", "median_dwell_minutes",
        "occupied_now", "available_now", "lot",
    }
    assert payload["lot"]["total_slots"] == 12
    assert 0 <= payload["occupied_now"] <= 12


def test_maintenance_keeps_recent_rows(appmod, client, conn):
    from datetime import datetime, timedelta, timezone as _tz

    recent = datetime.now(timezone.utc) - timedelta(hours=2)
    old = datetime.now(timezone.utc) - timedelta(days=45)

    conn.execute(
        "INSERT INTO parking_history (vehicle_number, slot_number, booking_time, exit_time, status)"
        " VALUES (?,?,?,?,?)",
        ("KA02MNOLD1", 1, old.strftime("%Y-%m-%d %H:%M:%S"),
         old.strftime("%Y-%m-%d %H:%M:%S"), "Completed"),
    )
    conn.execute(
        "INSERT INTO parking_history (vehicle_number, slot_number, booking_time, exit_time, status)"
        " VALUES (?,?,?,?,?)",
        ("KA02MNOLD2", 2, old.strftime("%Y-%m-%d %H:%M:%S"), None, "Cancelled"),
    )
    conn.execute(
        "INSERT INTO parking_history (vehicle_number, slot_number, booking_time, exit_time, status)"
        " VALUES (?,?,?,?,?)",
        ("KA02MNNEW1", 3, recent.strftime("%Y-%m-%d %H:%M:%S"), None, "Cancelled"),
    )
    conn.commit()

    result = client.post("/api/admin/maintenance?days=30").get_json()
    assert result["retention_days"] == 30
    assert result["removed_history"] == 2
    assert result["vacuumed"] is True

    remaining = {
        row[0]
        for row in conn.execute("SELECT vehicle_number FROM parking_history").fetchall()
    }
    assert "KA02MNNEW1" in remaining
    assert "KA02MNOLD1" not in remaining
    assert "KA02MNOLD2" not in remaining


def test_simulated_scans_are_tagged_and_published(appmod, client):
    import events

    for scenario in ("clean", "borderline", "failed", "multi"):
        response = client.post("/api/dev/simulate", json={"scenario": scenario})
        assert response.status_code == 200
        event = response.get_json()["event"]
        assert event["actor"] == "SIMULATOR"
        assert event["meta"]["scenario"] == scenario

    assert client.post("/api/dev/simulate", json={"scenario": "nope"}).status_code == 400

    queue = client.get("/api/events?review=1&limit=10").get_json()["events"]
    assert any(event["confidence"] is not None and event["confidence"] < 0.7 for event in queue)


def test_bays_have_no_hardcoded_twelve(appmod):
    import inspect

    source = inspect.getsource(appmod)
    assert "TOTAL_SLOTS" not in source


# --------------------------------------------------------------------------- #
# Punch list regressions
# --------------------------------------------------------------------------- #

def test_overridden_event_leaves_review_queue(appmod, client, conn):
    import events
    from timeutil import utc_now  # noqa: F401  (keeps the fixture honest)

    event_id = events.record_scan(
        conn, phase="entry", decision="Allocated",
        plate_normalized="KA02MN1234", confidence=0.45, category="sedan",
    )
    conn.commit()

    def queue_ids():
        return [
            event["id"]
            for event in client.get("/api/events?review=1&limit=50").get_json()["events"]
        ]

    assert event_id in queue_ids()

    response = client.post(
        f"/api/events/{event_id}/override",
        json={"plate": "KA02MN1234", "reason": "Misread", "attendant_id": "ATT-07"},
    )
    assert response.status_code == 200
    assert response.get_json()["event"]["needs_review"] is False

    assert event_id not in queue_ids(), "a corrected read stayed in the triage queue"

    listed = client.get("/api/events?limit=50").get_json()["events"]
    stored = next(event for event in listed if event["id"] == event_id)
    assert stored["needs_review"] is False


def test_approved_event_leaves_review_queue(appmod, client, conn):
    import events

    event_id = events.record_scan(
        conn, phase="entry", decision="Failed",
        plate_raw="KA02MN5555", plate_normalized="KA02MN5555",
        confidence=0.45, category="sedan", reason="plate_unreadable",
    )
    conn.commit()

    def queue_ids():
        return [
            event["id"]
            for event in client.get("/api/events?review=1&limit=50").get_json()["events"]
        ]

    assert event_id in queue_ids()

    response = client.post(
        f"/api/events/{event_id}/approve", json={"attendant_id": "ATT-07"}
    )
    assert response.status_code == 200
    assert response.get_json()["event"]["needs_review"] is False
    assert event_id not in queue_ids(), "an approved read stayed in the triage queue"


def test_needs_review_treats_resolved_decisions_as_done(appmod, conn):
    import events

    for decision in ("Overridden", "Approved"):
        event_id = events.record_scan(
            conn, phase="entry", decision=decision,
            plate_normalized="KA02MN2222", confidence=0.2,
        )
        conn.commit()
        row = events.event_by_id(conn, event_id)
        assert events.needs_review(row) is False

    failed = events.record_scan(
        conn, phase="entry", decision="Failed",
        plate_raw="KA02MN3333", confidence=0.9, reason="plate_unreadable",
    )
    conn.commit()
    assert events.needs_review(events.event_by_id(conn, failed)) is True


def test_cancelled_stays_do_not_change_occupancy(appmod, conn):
    import analytics
    import lot_config
    from timeutil import utc_now

    now = utc_now()
    fmt = "%Y-%m-%d %H:%M:%S"

    conn.execute(
        "INSERT INTO parking_history (vehicle_number, slot_number, booking_time, exit_time, status)"
        " VALUES (?,?,?,?,?)",
        ("KA02MNBASE", 1, (now - timedelta(hours=6)).strftime(fmt),
         (now - timedelta(hours=4)).strftime(fmt), "Completed"),
    )
    conn.commit()

    lot = lot_config.read_lot(conn)
    before = analytics.build_analytics(conn, lot, days=7)

    for index in range(10):
        conn.execute(
            "INSERT INTO parking_history (vehicle_number, slot_number, booking_time, exit_time, status)"
            " VALUES (?,?,?,?,?)",
            (f"KA02MNCANC{index}", (index % 12) + 1,
             (now - timedelta(hours=3)).strftime(fmt), None, "Cancelled"),
        )
    conn.commit()

    after = analytics.build_analytics(conn, lot, days=7)

    assert after["hourly"]["utilisation"] == before["hourly"]["utilisation"]
    assert after["hourly"]["entries"] == before["hourly"]["entries"]
    assert after["hourly"]["exits"] == before["hourly"]["exits"]
    assert [tier["utilisation_24h"] for tier in after["tiers"]] == [
        tier["utilisation_24h"] for tier in before["tiers"]
    ]
    assert after["peak"] == before["peak"]
    assert after["dwell"]["samples"] == before["dwell"]["samples"]
    assert after["sessions"]["cancelled"] == before["sessions"]["cancelled"] + 10


def test_connection_uses_wal_and_busy_timeout(appmod):
    conn = appmod.get_db_connection()
    try:
        assert conn.execute("PRAGMA journal_mode").fetchone()[0].lower() == "wal"
        assert conn.execute("PRAGMA busy_timeout").fetchone()[0] == 10000
        assert conn.execute("PRAGMA synchronous").fetchone()[0] == 1  # NORMAL
    finally:
        conn.close()


def test_entrypoint_debug_is_opt_in(appmod):
    import inspect

    source = inspect.getsource(appmod)
    assert 'os.environ.get("FLASK_DEBUG", "0") == "1"' in source
    assert "app.run(debug=True" not in source
    # The dev entrypoint must bind all interfaces, or the preview proxy cannot reach it.
    assert 'os.environ.get("PARKPULSE_HOST", "0.0.0.0")' in source
    assert "app.run(host=host" in source


# --------------------------------------------------------------------------- #
# Multi-zone site: zones, layouts, wizard, demo seeder
# --------------------------------------------------------------------------- #

def test_zones_roll_up_occupancy_per_zone(client):
    client.post("/api/setup/demo")
    payload = client.get("/api/zones").get_json()

    zones = payload["zones"]
    assert len(zones) == 2
    assert [zone["name"] for zone in zones] == ["Ground Plaza", "Rooftop Deck"]
    assert sum(zone["bay_count"] for zone in zones) == payload["total_slots"] == 16

    for zone in zones:
        assert zone["occupied"] + zone["available"] == zone["bay_count"]
        assert 0.0 <= zone["occupancy_ratio"] <= 1.0
    assert sum(zone["occupied"] for zone in zones) == 9


@pytest.mark.parametrize("layout_type", ["dual_row", "perimeter", "grid"])
def test_zone_layout_returns_geometry_for_every_layout(client, layout_type):
    saved = client.post(
        "/api/setup/wizard",
        json={
            "lot_name": "Test Yard",
            "timezone": "Asia/Kolkata",
            "zones": [
                {
                    "name": "Yard",
                    "layout_type": layout_type,
                    "gate_type": "separate",
                    "tiers": {"large": 2, "medium": 3, "small": 3, "ev": 1},
                }
            ],
        },
    )
    assert saved.status_code == 200, saved.get_json()

    zone_id = client.get("/api/zones").get_json()["zones"][0]["id"]
    layout = client.get(f"/api/zones/{zone_id}/layout").get_json()

    assert layout["plan"]["layout_type"] == layout_type
    assert layout["plan"]["grid"]["rows"] >= 1
    assert layout["plan"]["grid"]["cols"] >= 1
    assert len(layout["plan"]["gates"]) >= 1
    assert len(layout["bays"]) == 9
    for bay in layout["bays"]:
        assert bay["row"] >= 0 and bay["col"] >= 0
        assert bay["status"] in ("occupied", "vacant", "reserved")
    # Every bay gets a distinct grid cell.
    cells = {(bay["row"], bay["col"]) for bay in layout["bays"]}
    assert len(cells) == len(layout["bays"])


def test_demo_seed_fills_two_zones_nine_cars_and_history(client):
    response = client.post("/api/setup/demo")
    assert response.status_code == 200
    body = response.get_json()
    assert body["lot"]["total_slots"] == 16

    lot = client.get("/api/lot").get_json()
    assert len(lot["zones"]) == 2
    assert lot["total_slots"] == 16
    assert sum(lot["tier_counts"].values()) == 16

    slots = client.get("/api/slots").get_json()
    assert len(slots) == 16
    assert sum(1 for slot in slots if slot["occupied"]) == 9
    assert any(slot["reserved"] and not slot["occupied"] for slot in slots)
    assert any(slot["watchlist_tag"] == "Alert" for slot in slots)

    events = client.get("/api/events?limit=50").get_json()["events"]
    assert len(events) >= 10
    assert any(event["needs_review"] for event in events)

    history = client.get("/api/history?limit=50").get_json()
    assert history["total"] >= 10


def test_wizard_replaces_geometry_and_validates_input(client):
    bad_payloads = [
        {"zones": []},
        {"zones": [{"name": "", "tiers": {"small": 2}}]},
        {"zones": [{"name": "Empty", "tiers": {"small": 0}}]},
        {"zones": [{"name": "Odd", "layout_type": "honeycomb", "tiers": {"small": 2}}]},
        {"zones": [{"name": "Tz", "tiers": {"small": 2}}], "timezone": "Mars/Olympus"},
    ]
    for payload in bad_payloads:
        response = client.post("/api/setup/wizard", json=payload)
        assert response.status_code == 400, payload
        assert response.get_json()["message"]

    ok = client.post(
        "/api/setup/wizard",
        json={
            "lot_name": "Two Deck",
            "timezone": "Asia/Kolkata",
            "zones": [
                {"name": "Ground", "layout_type": "dual_row", "gate_type": "separate",
                 "tiers": {"large": 2, "medium": 2, "small": 2, "ev": 0}},
                {"name": "Roof", "layout_type": "perimeter", "gate_type": "combined",
                 "tiers": {"large": 0, "medium": 1, "small": 1, "ev": 2}},
            ],
        },
    )
    assert ok.status_code == 200, ok.get_json()

    lot = client.get("/api/lot").get_json()
    assert lot["total_slots"] == 10
    labels = [bay["label"] for bay in lot["bays"]]
    assert labels == ["G01", "G02", "G03", "G04", "G05", "G06", "R01", "R02", "R03", "R04"]
    assert lot["tier_counts"]["ev"] == 2


def test_manual_entry_parks_into_a_chosen_bay(client):
    client.post("/api/setup/demo")
    zone_id = client.get("/api/zones").get_json()["zones"][0]["id"]
    layout = client.get(f"/api/zones/{zone_id}/layout").get_json()
    vacant = next(bay for bay in layout["bays"] if bay["status"] == "vacant")

    parked = client.post(
        "/api/book",
        json={
            "vehicle": "KA09ZZ4321",
            "slot": vacant["bay_id"],
            "vehicle_type": "suv",
            "attendant_id": "ATT-07",
        },
    )
    assert parked.status_code == 200, parked.get_json()
    assert parked.get_json()["slot_number"] == vacant["bay_id"]

    slots = client.get("/api/slots").get_json()
    filled = next(slot for slot in slots if slot["id"] == vacant["bay_id"])
    assert filled["occupied"] is True
    assert filled["vehicle"] == "KA09ZZ4321"

    # The same bay cannot be double-booked, and a bay that does not exist is rejected.
    again = client.post("/api/book", json={"vehicle": "KA10YY1111", "slot": vacant["bay_id"]})
    assert again.status_code == 409
    ghost = client.post("/api/book", json={"vehicle": "KA10YY2222", "slot": 999})
    assert ghost.status_code == 400

    audit = client.get("/api/audit?limit=5").get_json()
    actions = [entry.get("action") for entry in audit.get("entries", [])]
    assert "manual_entry" in actions


def test_reset_leaves_site_unconfigured_and_redirects_home(client):
    client.post("/api/setup/demo")
    assert client.get("/api/setup/status").get_json()["configured"] is True

    reset = client.post("/api/setup/reset")
    assert reset.status_code == 200

    status = client.get("/api/setup/status").get_json()
    assert status["configured"] is False
    assert status["bays"] == 0

    redirect = client.get("/")
    assert redirect.status_code == 302
    assert redirect.headers["Location"].endswith("/setup")

    # /setup itself must stay reachable on an unconfigured site.
    assert client.get("/setup").status_code == 200


def test_hardware_testers_refuse_the_server_itself(client):
    camera = client.post("/api/hardware/test/camera", json={"url": "http://127.0.0.1:8000/snapshot.jpg"})
    assert camera.status_code == 400
    assert "server" in camera.get_json()["message"].lower()

    relay = client.post("/api/hardware/test/relay", json={"url": "http://localhost:8000/relay"})
    assert relay.status_code == 400

    missing = client.post("/api/hardware/test/camera", json={})
    assert missing.status_code == 400

def test_lpr_camera_can_push_a_plate_without_an_image(client):
    client.post("/api/setup/demo")

    pushed = client.post(
        "/api/scan",
        json={"plate": "ka 01 ab 9999", "phase": "entry", "confidence": 0.93, "category": "suv"},
    )
    assert pushed.status_code == 200, pushed.get_json()
    body = pushed.get_json()
    assert body.get("phase") == "entry"
    assert body.get("plate") == "KA01AB9999"

    slots = client.get("/api/slots").get_json()
    assert any(slot["vehicle"] == "KA01AB9999" for slot in slots)

    events = client.get("/api/events?limit=5").get_json()["events"]
    newest = events[0]
    assert newest["plate_normalized"] == "KA01AB9999"
    assert newest["needs_review"] is False

    # A low-confidence push still lands, but queued for a human.
    low = client.post(
        "/api/scan",
        json={"plate": "MH02CD1234", "phase": "entry", "confidence": 0.51},
    )
    assert low.status_code == 200
    queued = client.get("/api/events?review=1&limit=10").get_json()["events"]
    assert any(event["plate_normalized"] == "MH02CD1234" for event in queued)

    # Garbage plates are refused before anything is written.
    refused = client.post("/api/scan", json={"plate": "!!", "phase": "entry"})
    assert refused.status_code == 400

def test_book_refuses_a_nested_payload_without_writing_a_corrupt_plate(client):
    """Regression: the check-in sheet used to post {"vehicle": {...}}, and the
    server coerced the dict to text — parking a car under the plate
    "{'VEHICLE':". A non-string plate must be refused, never normalised."""
    client.post("/api/setup/demo")

    refused = client.post("/api/book", json={"vehicle": {"vehicle": "KA09ZZ4321"}})
    assert refused.status_code == 400
    assert "text" in refused.get_json()["message"].lower()

    slots = client.get("/api/slots").get_json()
    assert not any("{" in (slot.get("vehicle") or "") for slot in slots)

    printed = client.post("/api/book", json={"vehicle": "!!"})
    assert printed.status_code == 400

    # The shape the sheet actually sends still works, and lands in the named bay.
    target = next(slot for slot in slots if not slot["occupied"] and not slot["reserved"])
    booked = client.post(
        "/api/book",
        json={
            "vehicle": "KA09ZZ4321",
            "slot": target["id"],
            "vehicle_type": "sedan",
            "attendant_id": "ATT-07",
        },
    )
    assert booked.status_code == 200, booked.get_json()
    assert booked.get_json()["slot_number"] == target["id"]
    after = client.get("/api/slots").get_json()
    parked = next(slot for slot in after if slot["id"] == target["id"])
    assert parked["vehicle"] == "KA09ZZ4321"
