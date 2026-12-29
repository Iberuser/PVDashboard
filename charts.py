import os
import sqlite3
import json
import logging
from datetime import datetime, timedelta
import orjson
import pandas as pd
from config import DB_TELEMETRY, DB_HOURLY, PV_SUM_SQL, PV_STRINGS

logger = logging.getLogger(__name__)


def get_telemetry_data(days=1, last=None):
    """Returns raw telemetry data as column-oriented JSON arrays, limited to the last `days` days (None = all)."""
    if not os.path.exists(DB_TELEMETRY):
        logger.warning(f"Telemetry database not found: {DB_TELEMETRY}")
        return json.dumps({})

    conn = None
    try:
        conn = sqlite3.connect(DB_TELEMETRY, timeout=5)
        cursor = conn.cursor()
        cutoff_date = (datetime.now() - timedelta(days=days)).strftime("%Y-%m-%d") if days else ""
        cols = f"timestamp, battery_soc, battery_power, meter_power, load_combined_power, {PV_SUM_SQL}, {', '.join(PV_STRINGS)}"
        if last:
            cursor.execute(f"SELECT {cols} FROM telemetry ORDER BY timestamp DESC LIMIT ?", (last,))
            rows = cursor.fetchall()[::-1]
        else:
            cursor.execute(f"SELECT {cols} FROM telemetry WHERE timestamp >= ? ORDER BY timestamp ASC", (cutoff_date,))
            rows = cursor.fetchall()

        if not rows:
            return json.dumps({})

        # Column-oriented format for minimal JSON size, orjson for fast serialization
        return orjson.dumps({
            "t": [r[0] for r in rows],
            "battery_soc": [r[1] or 0 for r in rows],
            "battery_power": [r[2] or 0 for r in rows],
            "meter_power": [r[3] or 0 for r in rows],
            "load_combined_power": [r[4] or 0 for r in rows],
            "pv_input_power": [r[5] or 0 for r in rows],
            "pv_strings": list(PV_STRINGS),
            **{k: [r[6 + i] for r in rows] for i, k in enumerate(PV_STRINGS)},
        })
    except Exception as e:
        logger.error(f"Error loading telemetry data: {e}")
        return orjson.dumps({})
    finally:
        if conn:
            conn.close()



# --- HOURLY DATA (processed, chart built client-side) ---
HOURLY_MODES = ("hourly", "monthly", "yearly")
GAP_TOLERANCE = pd.Timedelta(minutes=65)


def get_hourly_data(mode="hourly"):
    """
    Energy per column (kWh) as column-oriented JSON: {"labels": [...], "columns": [...], <column>: [...]}.

    Modes:
    - hourly: average per hour of day ("HH:00"); counter steps across gaps > 65 min are discarded,
      because they cannot be attributed to a single hour.
    - monthly: average monthly total per calendar month ("01".."12") across all years;
      months not fully covered by the data (first / current month) are excluded.
    - yearly: total per year ("YYYY") plus "partial": [bool] for years not fully covered.
    Gap steps are kept for monthly / yearly, since they are still real energy.
    Unknown modes fall back to hourly. Consumption / charging columns are returned negative.
    """
    if mode not in HOURLY_MODES:
        mode = "hourly"

    if not os.path.exists(DB_HOURLY):
        logger.warning(f"Hourly database not found: {DB_HOURLY}")
        return json.dumps({})

    try:
        conn = sqlite3.connect(DB_HOURLY, timeout=5)
        df = pd.read_sql_query("SELECT * FROM telemetry", conn)
        conn.close()

        if df.empty:
            logger.info("No hourly data available for chart")
            return json.dumps({})
    except Exception as e:
        logger.error(f"Error loading hourly data: {e}")
        return json.dumps({})


    # 2. Parse timestamps
    df["timestamp"] = pd.to_datetime(df["timestamp"])
    df = df.sort_values("timestamp").reset_index(drop=True)

    y_columns = [col for col in df.columns if col != "timestamp" and col != "total_power_output"]

    # 3. Scale counter values (integer to kWh)
    df_diff = df[y_columns] / 10.0

    # 4. Compute differences & time gaps on the CHRONOLOGICALLY sorted data
    time_diff = df["timestamp"].diff()
    df_diff = df_diff.diff()

    # 5. Discard offline periods (gap > 65 min), hourly mode only
    if mode == "hourly":
        df_diff.loc[time_diff > GAP_TOLERANCE, :] = pd.NA

    # Reassign timestamps & drop invalid rows
    df_diff["timestamp"] = df["timestamp"]
    df_diff = df_diff.dropna().reset_index(drop=True)

    first_timestamp = df["timestamp"].iloc[0]
    last_timestamp = df["timestamp"].iloc[-1]

    def fully_covered(period_index):
        return ((period_index.start_time >= first_timestamp - GAP_TOLERANCE)
                & (period_index.end_time <= last_timestamp + GAP_TOLERANCE))

    partial = None
    if mode == "monthly":
        monthly_totals = df_diff.groupby(df_diff["timestamp"].dt.to_period("M"))[y_columns].sum()
        monthly_totals = monthly_totals[fully_covered(monthly_totals.index)]
        df_avg = monthly_totals.groupby(monthly_totals.index.month).mean()
        labels = [f"{month:02d}" for month in df_avg.index]
    elif mode == "yearly":
        df_avg = df_diff.groupby(df_diff["timestamp"].dt.to_period("Y"))[y_columns].sum()
        partial = (~fully_covered(df_avg.index)).tolist()
        labels = [str(period.year) for period in df_avg.index]
    else:
        # 6. Only NOW group by hour of day (00:00 - 23:00) & average
        df_avg = df_diff.groupby(df_diff["timestamp"].dt.strftime('%H:00'))[y_columns].mean()
        labels = df_avg.index.tolist()

    # 7. Flip consumption / charging to negative
    negative_columns = [
        "total_charging_capacity",
        "total_power_of_feeder_network",
        "total_power_load",
        "total_power_enter"
    ]

    for col in negative_columns:
        if col in df_avg.columns:
            df_avg[col] = -df_avg[col].abs()

    df_avg[y_columns] = df_avg[y_columns].round(2)

    # Return column-oriented data + column list for client-side chart building
    result = {"labels": labels, "columns": y_columns}
    if partial is not None:
        result["partial"] = partial
    for col in y_columns:
        result[col] = df_avg[col].tolist()
    return json.dumps(result)
