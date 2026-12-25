"""Time semantics for ParkPulse.

One rule, enforced here and nowhere else:

    The database stores UTC. The API emits UTC ISO-8601. The browser renders
    the site's local wall clock.

Reservation *windows* are different: they are authored by a human as a local
date + HH:MM. They stay as local wall clock in the DB and are converted to UTC
instants at the comparison point, so "18:00 today" always means 18:00 at the
gate, not 18:00 UTC.
"""

from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

DEFAULT_TIMEZONE = "Asia/Kolkata"
DB_FORMAT = "%Y-%m-%d %H:%M:%S"


def site_zone(name: str | None = None) -> ZoneInfo | timezone:
    """ZoneInfo for the site, falling back to UTC if tzdata is missing."""
    try:
        return ZoneInfo(name or DEFAULT_TIMEZONE)
    except (ZoneInfoNotFoundError, ValueError, TypeError):
        return timezone.utc


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def db_now() -> str:
    """Current UTC in the exact format SQLite's CURRENT_TIMESTAMP uses."""
    return utc_now().strftime(DB_FORMAT)


def parse_db_utc(value) -> datetime | None:
    """Parse a stored timestamp as UTC.

    Accepts SQLite's ``YYYY-MM-DD HH:MM:SS``, ISO-8601 with ``Z``, and ISO-8601
    with a numeric offset. Naive values are assumed to already be UTC, which is
    how every timestamp is written by this application.
    """
    if value is None:
        return None
    if isinstance(value, datetime):
        parsed = value
    else:
        text = str(value).strip()
        if not text:
            return None
        try:
            parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            return None

    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def iso_utc(value) -> str | None:
    """UTC ISO-8601 with a trailing Z, the only timestamp shape the API emits."""
    parsed = parse_db_utc(value)
    return parsed.strftime("%Y-%m-%dT%H:%M:%SZ") if parsed else None


def local_now(zone=None) -> datetime:
    return utc_now().astimezone(zone or site_zone())


def local_today(zone=None) -> date:
    return local_now(zone).date()


def parse_hhmm(value) -> time | None:
    """Strictly parse HH:MM (24h). Returns None on anything else."""
    if not isinstance(value, str):
        return None
    parts = value.strip().split(":")
    if len(parts) != 2:
        return None
    try:
        hours, minutes = int(parts[0]), int(parts[1])
    except ValueError:
        return None
    if not (0 <= hours <= 23 and 0 <= minutes <= 59):
        return None
    return time(hour=hours, minute=minutes)


def parse_local_date(value) -> date | None:
    if not isinstance(value, str):
        return None
    try:
        return date.fromisoformat(value.strip())
    except ValueError:
        return None


def local_wall_to_utc(day: date, clock: time, zone=None) -> datetime:
    """Attach the site's offset to a local date+time and return the UTC instant."""
    local = datetime.combine(day, clock).replace(tzinfo=zone or site_zone())
    return local.astimezone(timezone.utc)


def window_to_utc(date_str: str, entry_hhmm: str, exit_hhmm: str, zone=None):
    """Convert a reservation's local window to a ``(start_utc, end_utc)`` pair."""
    day = parse_local_date(date_str)
    start_clock = parse_hhmm(entry_hhmm)
    end_clock = parse_hhmm(exit_hhmm)
    if not day or not start_clock or not end_clock:
        return None, None
    start = local_wall_to_utc(day, start_clock, zone)
    end = local_wall_to_utc(day, end_clock, zone)
    return start, end


def local_hour(value) -> int | None:
    """UTC timestamp -> site-local hour of day (0-23)."""
    parsed = parse_db_utc(value)
    if not parsed:
        return None
    return parsed.astimezone(site_zone()).hour


def local_iso(value) -> str | None:
    """UTC timestamp rendered in site-local ISO-8601 with offset."""
    parsed = parse_db_utc(value)
    if not parsed:
        return None
    return parsed.astimezone(site_zone()).isoformat(timespec="seconds")


def minutes_between(start, end) -> float | None:
    a = parse_db_utc(start)
    b = parse_db_utc(end)
    if not a or not b:
        return None
    return (b - a).total_seconds() / 60.0


def utc_day_bounds(days_back: int, zone=None) -> tuple[datetime, datetime]:
    """UTC instants covering the last ``days_back`` local midnights through now."""
    local = local_now(zone)
    start_local = datetime.combine(
        local.date() - timedelta(days=days_back), time.min
    ).replace(tzinfo=local.tzinfo)
    return start_local.astimezone(timezone.utc), utc_now()


def hour_floor(value: datetime) -> datetime:
    return value.replace(minute=0, second=0, microsecond=0)
