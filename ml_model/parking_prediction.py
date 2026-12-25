"""Parking demand forecast.

Linear regression over the hour of day, fitted on booking history that has
been cleaned first:

  * cancelled stays are excluded — they are not demand;
  * hours are the *site's local* hours, not UTC, because the shape of a day is
    a local phenomenon;
  * demand levels scale with the lot's actual capacity instead of a fixed 12.

The model is honest about its own limits: with too little data it returns a
plain-language reason instead of a fake number.
"""

from __future__ import annotations

import os
import sqlite3

import numpy as np
import pandas as pd
from sklearn.linear_model import LinearRegression

from timeutil import DEFAULT_TIMEZONE, parse_db_utc, site_zone

MIN_RECORDS = 5
MIN_DISTINCT_HOURS = 2


def _db_path(db_path: str | None) -> str:
    if db_path:
        return db_path
    base = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    return os.path.join(base, "database", "parking.db")


def _load_hours(db_path: str, zone) -> list[int]:
    """Non-cancelled booking start hours, converted UTC -> site-local."""
    query = """
        SELECT booking_time FROM bookings
        WHERE booking_time IS NOT NULL

        UNION ALL

        SELECT booking_time FROM parking_history
        WHERE booking_time IS NOT NULL
          AND status <> 'Cancelled'
    """

    conn = sqlite3.connect(db_path)
    try:
        rows = conn.execute(query).fetchall()
    finally:
        conn.close()

    hours: list[int] = []
    for (raw,) in rows:
        stamp = parse_db_utc(raw)
        if stamp is not None:
            hours.append(stamp.astimezone(zone).hour)
    return hours


def predict_parking_demand(
    db_path: str | None = None,
    timezone_name: str | None = None,
    capacity: int = 12,
) -> dict | str:
    zone = site_zone(timezone_name or DEFAULT_TIMEZONE)
    database = _db_path(db_path)

    try:
        hours = _load_hours(database, zone)
    except sqlite3.Error as exc:
        return f"Prediction error: {exc}"

    if len(hours) < MIN_RECORDS:
        return (
            f"Not enough booking data. Only {len(hours)} records were found. "
            f"At least {MIN_RECORDS} are required."
        )

    if len(set(hours)) < MIN_DISTINCT_HOURS:
        return (
            "Bookings from at least two different hours are required to model the day."
        )

    frame = pd.DataFrame({"hour": hours})
    counts = frame.groupby("hour").size().reindex(range(24), fill_value=0)

    training = pd.DataFrame({"hour": range(24), "bookings": counts.values})
    training["hour_sin"] = np.sin(2 * np.pi * training["hour"] / 24)
    training["hour_cos"] = np.cos(2 * np.pi * training["hour"] / 24)

    model = LinearRegression()
    model.fit(training[["hour_sin", "hour_cos"]], training["bookings"])

    future = pd.DataFrame({"hour": range(24)})
    future["hour_sin"] = np.sin(2 * np.pi * future["hour"] / 24)
    future["hour_cos"] = np.cos(2 * np.pi * future["hour"] / 24)

    predictions = model.predict(future[["hour_sin", "hour_cos"]])

    results = {
        int(hour): round(max(0.0, float(value)), 2)
        for hour, value in zip(range(24), predictions)
    }

    values = list(results.values())
    if max(values) - min(values) < 0.05:
        return (
            "The available records do not show a clear hourly demand pattern yet. "
            "More varied booking records are needed."
        )

    peak_hour = max(results, key=results.get)
    peak_demand = results[peak_hour]
    quietest_hour = min(results, key=results.get)

    capacity = max(1, int(capacity or 12))
    ratio = peak_demand / capacity

    if ratio < 0.34:
        demand_level = "Low"
    elif ratio < 0.67:
        demand_level = "Medium"
    else:
        demand_level = "High"

    peak_label = f"{peak_hour:02d}:00"
    quiet_label = f"{quietest_hour:02d}:00"

    recommendation = (
        f"Based on historical arrival patterns, {quiet_label} has the lowest "
        f"estimated demand. Predicted peak is around {peak_label} at "
        f"{peak_demand:.1f} arrivals against {capacity} bays."
    )

    return {
        "hourly_predictions": results,
        "peak_hour": peak_hour,
        "peak_demand": round(peak_demand, 2),
        "peak_hour_formatted": peak_label,
        "demand_level": demand_level,
        "quietest_hour": quietest_hour,
        "quietest_hour_formatted": quiet_label,
        "recommendation": recommendation,
        "sample_size": len(hours),
        "capacity": capacity,
        "timezone": str(getattr(zone, "key", timezone_name or DEFAULT_TIMEZONE)),
    }


if __name__ == "__main__":
    result = predict_parking_demand()

    print("\nPARKPULSE — DEMAND FORECAST")
    print("--------------------------")

    if isinstance(result, dict):
        for hour, demand in result["hourly_predictions"].items():
            print(f"{hour:02d}:00 — {demand:.2f} predicted arrivals")
        print("--------------------------")
        print("Peak hour:      ", result["peak_hour_formatted"])
        print("Peak demand:    ", result["peak_demand"])
        print("Demand level:   ", result["demand_level"])
        print("Quietest hour:  ", result["quietest_hour_formatted"])
        print("Samples:        ", result["sample_size"])
        print("Recommendation: ", result["recommendation"])
    else:
        print(result)
