"""Gate events, the audit trail, and the live stream broker.

Every camera decision is persisted here — including failures — so OCR accuracy
is measurable rather than anecdotal. Human corrections land in ``audit_log``
with actor, reason and before/after snapshots.

Only derived metadata is stored: never the image itself.
"""

from __future__ import annotations

import json
import queue
import sqlite3
import threading

from timeutil import iso_utc, local_iso, parse_db_utc

DECISIONS = ("Allocated", "Freed", "Failed", "Overridden")
PHASES = ("entry", "exit")
MAX_PAGE_SIZE = 100
DEFAULT_PAGE_SIZE = 25

REVIEW_CONFIDENCE = 0.70  # below this a scan is queued for human triage


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS scan_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            phase TEXT NOT NULL,
            gate TEXT NOT NULL DEFAULT 'gate-1',
            plate_raw TEXT,
            plate_normalized TEXT,
            confidence REAL,
            latency_ms REAL,
            decision TEXT NOT NULL,
            reason TEXT,
            slot_number INTEGER,
            category TEXT,
            actor TEXT,
            override_reason TEXT,
            meta TEXT
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS audit_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            actor TEXT,
            action TEXT NOT NULL,
            entity TEXT NOT NULL,
            entity_id TEXT,
            before_json TEXT,
            after_json TEXT,
            reason TEXT,
            notes TEXT
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_scan_events_created ON scan_events(id DESC)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_scan_events_confidence ON scan_events(confidence)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_scan_events_decision ON scan_events(decision)"
    )
    ensure_watchlist(conn)
    conn.commit()


# --- Writes ------------------------------------------------------------


WATCHLIST_TAGS = ("VIP", "Staff", "Contractor", "Alert")


def ensure_watchlist(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS plate_watchlist (
            plate TEXT PRIMARY KEY,
            tag TEXT NOT NULL,
            note TEXT,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
        """
    )


def watchlist_map(conn: sqlite3.Connection) -> dict[str, str]:
    try:
        rows = conn.execute("SELECT plate, tag FROM plate_watchlist").fetchall()
    except sqlite3.Error:
        return {}
    return {row["plate"]: row["tag"] for row in rows}


def tag_for(conn: sqlite3.Connection, plate: str | None) -> str | None:
    if not plate:
        return None
    try:
        row = conn.execute(
            "SELECT tag FROM plate_watchlist WHERE plate = ?", (plate,)
        ).fetchone()
    except sqlite3.Error:
        return None
    return row["tag"] if row else None


def set_watch(conn: sqlite3.Connection, plate: str, tag: str, note: str | None = None) -> dict:
    if tag not in WATCHLIST_TAGS:
        raise ValueError(f"tag must be one of {', '.join(WATCHLIST_TAGS)}")
    conn.execute(
        """
        INSERT INTO plate_watchlist (plate, tag, note)
        VALUES (?, ?, ?)
        ON CONFLICT(plate) DO UPDATE SET
            tag = excluded.tag,
            note = excluded.note,
            updated_at = CURRENT_TIMESTAMP
        """,
        (plate, tag, note),
    )
    row = conn.execute(
        "SELECT * FROM plate_watchlist WHERE plate = ?", (plate,)
    ).fetchone()
    return dict(row)


def clear_watch(conn: sqlite3.Connection, plate: str) -> bool:
    cursor = conn.execute("DELETE FROM plate_watchlist WHERE plate = ?", (plate,))
    return cursor.rowcount > 0


def list_watchlist(conn: sqlite3.Connection) -> list[dict]:
    try:
        rows = conn.execute(
            "SELECT * FROM plate_watchlist ORDER BY updated_at DESC, plate ASC"
        ).fetchall()
    except sqlite3.Error:
        return []
    return [dict(row) for row in rows]


def record_scan(
    conn: sqlite3.Connection,
    *,
    phase: str,
    decision: str,
    plate_raw: str | None = None,
    plate_normalized: str | None = None,
    confidence: float | None = None,
    latency_ms: float | None = None,
    reason: str | None = None,
    slot_number: int | None = None,
    category: str | None = None,
    actor: str | None = None,
    meta: dict | None = None,
) -> int:
    cursor = conn.execute(
        """
        INSERT INTO scan_events (
            phase, gate, plate_raw, plate_normalized, confidence, latency_ms,
            decision, reason, slot_number, category, actor, meta
        ) VALUES (?, 'gate-1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            phase,
            plate_raw,
            plate_normalized,
            confidence,
            latency_ms,
            decision,
            reason,
            slot_number,
            category,
            actor,
            json.dumps(meta, separators=(",", ":")) if meta else None,
        ),
    )
    conn.commit()
    return int(cursor.lastrowid)


def record_audit(
    conn: sqlite3.Connection,
    *,
    actor: str,
    action: str,
    entity: str,
    entity_id,
    before: dict | None = None,
    after: dict | None = None,
    reason: str | None = None,
    notes: str | None = None,
) -> int:
    cursor = conn.execute(
        """
        INSERT INTO audit_log (
            actor, action, entity, entity_id, before_json, after_json, reason, notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            actor,
            action,
            entity,
            str(entity_id) if entity_id is not None else None,
            json.dumps(before, separators=(",", ":")) if before is not None else None,
            json.dumps(after, separators=(",", ":")) if after is not None else None,
            reason,
            notes,
        ),
    )
    conn.commit()
    return int(cursor.lastrowid)


# --- Reads -------------------------------------------------------------


def serialize_event(row: sqlite3.Row) -> dict:
    """One wire shape for both the REST list and the SSE stream."""
    meta = None
    if row["meta"]:
        try:
            meta = json.loads(row["meta"])
        except (TypeError, ValueError):
            meta = None

    return {
        "id": row["id"],
        "created_at": iso_utc(row["created_at"]),
        "created_at_local": local_iso(row["created_at"]),
        "phase": row["phase"],
        "gate": row["gate"],
        "plate_raw": row["plate_raw"],
        "plate_normalized": row["plate_normalized"],
        "confidence": row["confidence"],
        "latency_ms": row["latency_ms"],
        "decision": row["decision"],
        "reason": row["reason"],
        "slot_number": row["slot_number"],
        "category": row["category"],
        "actor": row["actor"],
        "override_reason": row["override_reason"],
        "needs_review": needs_review(row),
        "meta": meta,
    }


# Decisions that mean a human has already settled the read. Confidence is no
# longer a reason to queue them again.
RESOLVED_DECISIONS = ("Overridden", "Approved")


def is_resolved(row) -> bool:
    """True once a human has corrected or approved this read."""
    if row["decision"] in RESOLVED_DECISIONS:
        return True
    # Approvals keep the original decision (Allocated/Freed) so the lot state
    # stays truthful; they are marked in override_reason instead.
    reason = (row["override_reason"] or "").strip().lower()
    return reason == "approved"


def needs_review(row: sqlite3.Row) -> bool:
    """A scan an attendant should look at: low confidence or a hard failure.

    Resolved reads are never queued — otherwise a corrected plate would sit in
    the queue forever and the queue could only grow.
    """
    if is_resolved(row):
        return False
    confidence = row["confidence"]
    if confidence is not None and confidence < REVIEW_CONFIDENCE:
        return True
    return row["decision"] == "Failed"


def query_events(
    conn: sqlite3.Connection,
    *,
    limit: int = DEFAULT_PAGE_SIZE,
    before: int | None = None,
    decision: str | None = None,
    phase: str | None = None,
    min_confidence: float | None = None,
    max_confidence: float | None = None,
    plate: str | None = None,
    review_only: bool = False,
    sort: str | None = None,
    direction: str = "desc",
    offset: int = 0,
) -> dict:
    """Newest first by default, cursor-paginated by id.

    Passing ``sort`` switches to offset pagination ordered by that column —
    the console needs to sort a triage queue by confidence, and a cursor on
    ``id`` cannot express that ordering.
    """
    size = max(1, min(int(limit or DEFAULT_PAGE_SIZE), MAX_PAGE_SIZE))

    where: list[str] = []
    params: list = []

    if before is not None:
        where.append("id < ?")
        params.append(int(before))
    if decision:
        where.append("decision = ?")
        params.append(decision)
    if phase:
        where.append("phase = ?")
        params.append(phase)
    if min_confidence is not None:
        where.append("COALESCE(confidence, 0) >= ?")
        params.append(float(min_confidence))
    if max_confidence is not None:
        where.append("COALESCE(confidence, 0) <= ?")
        params.append(float(max_confidence))
    if plate:
        where.append("UPPER(COALESCE(plate_normalized, plate_raw, '')) LIKE ?")
        params.append(f"%{plate.strip().upper()}%")
    if review_only:
        where.append(
            "(decision = 'Failed' OR (confidence IS NOT NULL AND confidence < ?))"
        )
        params.append(REVIEW_CONFIDENCE)
        where.append("decision NOT IN ('Overridden', 'Approved')")
        where.append("COALESCE(NULLIF(TRIM(override_reason), ''), '') <> 'Approved'")

    clause = f"WHERE {' AND '.join(where)}" if where else ""
    sortable = {"id", "created_at", "confidence", "latency_ms", "decision", "phase"}
    order = "id DESC"
    total = None
    start = 0

    if sort in sortable:
        arrow = "ASC" if str(direction).lower() == "asc" else "DESC"
        # NULLs always sink to the bottom, whatever the direction.
        order = f"({sort} IS NULL), {sort} {arrow}, id DESC"
        start = max(0, int(offset or 0))
        total = conn.execute(
            f"SELECT COUNT(*) AS n FROM scan_events {clause}", params
        ).fetchone()["n"]

    rows = conn.execute(
        f"SELECT * FROM scan_events {clause} ORDER BY {order} LIMIT ? OFFSET ?",
        (*params, size + 1, start),
    ).fetchall()

    has_more = len(rows) > size
    page = rows[:size]

    payload = {
        "events": [serialize_event(row) for row in page],
        "next_cursor": page[-1]["id"] if page and has_more and total is None else None,
        "has_more": has_more,
        "page_size": size,
        "offset": start,
        "sorted_by": sort if total is not None else "id",
        "review_confidence": REVIEW_CONFIDENCE,
    }
    if total is not None:
        payload["total"] = total
    return payload


def event_by_id(conn: sqlite3.Connection, event_id: int) -> sqlite3.Row | None:
    return conn.execute("SELECT * FROM scan_events WHERE id = ?", (event_id,)).fetchone()


def recent_audit(conn: sqlite3.Connection, limit: int = 20) -> list[dict]:
    rows = conn.execute(
        "SELECT * FROM audit_log ORDER BY id DESC LIMIT ?", (int(limit),)
    ).fetchall()

    out = []
    for row in rows:
        out.append(
            {
                "id": row["id"],
                "created_at": iso_utc(row["created_at"]),
                "created_at_local": local_iso(row["created_at"]),
                "actor": row["actor"],
                "action": row["action"],
                "entity": row["entity"],
                "entity_id": row["entity_id"],
                "reason": row["reason"],
                "notes": row["notes"],
                "before": _safe_json(row["before_json"]),
                "after": _safe_json(row["after_json"]),
            }
        )
    return out


def _safe_json(raw):
    if not raw:
        return None
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return None


# --- Live broker (SSE fan-out) -----------------------------------------


class Broker:
    """In-process fan-out for gate events.

    Deliberately simple: one process, one lock, bounded queues. A publisher
    never blocks on a slow subscriber — it drops the payload for that subscriber
    and the client's next poll/reconnect reconciles.
    """

    def __init__(self, max_queue: int = 64):
        self._subscribers: set[queue.Queue] = set()
        self._lock = threading.Lock()
        self._max_queue = max_queue

    def subscribe(self) -> queue.Queue:
        inbox: queue.Queue = queue.Queue(maxsize=self._max_queue)
        with self._lock:
            self._subscribers.add(inbox)
        return inbox

    def unsubscribe(self, inbox: queue.Queue) -> None:
        with self._lock:
            self._subscribers.discard(inbox)

    def publish(self, payload: dict) -> None:
        with self._lock:
            targets = list(self._subscribers)
        for inbox in targets:
            try:
                inbox.put_nowait(payload)
            except queue.Full:
                continue

    @property
    def subscriber_count(self) -> int:
        with self._lock:
            return len(self._subscribers)


BROKER = Broker()
