
import sqlite3
import os
import pandas as pd
import numpy as np
from sklearn.linear_model import LinearRegression


def predict_parking_demand():

    base_path = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    database = os.path.join(base_path, "database", "parking.db")

    conn = None

    try:
        conn = sqlite3.connect(database)

        query = """
        SELECT booking_time FROM bookings
        WHERE booking_time IS NOT NULL

        UNION ALL

        SELECT booking_time FROM parking_history
        WHERE booking_time IS NOT NULL
        """

        df = pd.read_sql_query(query, conn)

        if len(df) < 5:
            return (
                f"Not enough booking data. "
                f"Only {len(df)} records were found. "
                f"At least 5 are required."
            )

        df["booking_time"] = pd.to_datetime(
            df["booking_time"], errors="coerce"
        )

        df = df.dropna(subset=["booking_time"])

        if len(df) < 5:
            return "Not enough valid booking records."

        df["hour"] = df["booking_time"].dt.hour

        hourly_counts = (
            df.groupby("hour")
            .size()
            .reindex(range(24), fill_value=0)
        )

        if (hourly_counts > 0).sum() < 2:
            return "Bookings from at least two different hours are required."

        training_data = pd.DataFrame({
            "hour": range(24),
            "bookings": hourly_counts.values
        })

        training_data["hour_sin"] = np.sin(
            2 * np.pi * training_data["hour"] / 24
        )

        training_data["hour_cos"] = np.cos(
            2 * np.pi * training_data["hour"] / 24
        )

        X = training_data[["hour_sin", "hour_cos"]]
        y = training_data["bookings"]

        model = LinearRegression()
        model.fit(X, y)

        future_hours = pd.DataFrame({
            "hour": range(24)
        })

        future_hours["hour_sin"] = np.sin(
            2 * np.pi * future_hours["hour"] / 24
        )

        future_hours["hour_cos"] = np.cos(
            2 * np.pi * future_hours["hour"] / 24
        )

        predictions = model.predict(
            future_hours[["hour_sin", "hour_cos"]]
        )

        results = {
            int(hour): round(max(0, float(prediction)), 2)
            for hour, prediction in zip(range(24), predictions)
        }

        prediction_values = list(results.values())

        if max(prediction_values) - min(prediction_values) < 0.05:
            return (
                "The available records do not show a clear hourly "
                "demand pattern yet. More varied booking records are needed."
            )

        peak_hour = max(results, key=results.get)
        peak_demand = results[peak_hour]

        quietest_hour = min(results, key=results.get)

        if peak_demand < 4:
            demand_level = "Low"
        elif peak_demand < 8:
            demand_level = "Medium"
        else:
            demand_level = "High"

        peak_hour_formatted = f"{peak_hour:02d}:00"
        quietest_hour_formatted = f"{quietest_hour:02d}:00"

        recommendation = (
            f"Based on historical booking patterns, "
            f"{quietest_hour_formatted} has the lowest estimated demand. "
            f"Predicted peak demand is around {peak_hour_formatted}."
        )

        return {
            "hourly_predictions": results,
            "peak_hour": peak_hour,
            "peak_demand": round(peak_demand, 2),
            "peak_hour_formatted": peak_hour_formatted,
            "demand_level": demand_level,
            "quietest_hour": quietest_hour,
            "quietest_hour_formatted": quietest_hour_formatted,
            "recommendation": recommendation
        }

    except Exception as e:
        return f"Prediction error: {e}"

    finally:
        if conn:
            conn.close()


if __name__ == "__main__":

    result = predict_parking_demand()

    print("\nPARKPULSE - SMART ML DEMAND PREDICTION")
    print("--------------------------------------")

    if isinstance(result, dict):

        for hour, demand in result["hourly_predictions"].items():
            print(f"{hour:02d}:00 - {demand:.2f} predicted bookings")

        print("--------------------------------------")
        print("Peak demand hour:", result["peak_hour_formatted"])
        print("Predicted demand:", result["peak_demand"])
        print("Demand level:", result["demand_level"])
        print("Quietest hour:", result["quietest_hour_formatted"])
        print("Recommendation:", result["recommendation"])

    else:
        print(result)
