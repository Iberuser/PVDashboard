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
def get_hourly_data():
    """Returns processed hourly averages as column-oriented JSON."""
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


    # 2. Zeitstempel parsen
    df["timestamp"] = pd.to_datetime(df["timestamp"])
    df = df.sort_values("timestamp").reset_index(drop=True)

    y_columns = [col for col in df.columns if col != "timestamp" and col != "total_power_output"]

    # 3. Zählerwerte skalierten (Integer zu kWh)
    df_diff = df[y_columns] / 10.0

    # 4. Differenzen & Zeitabstände auf den CHRONOLOGISCHEN Daten berechnen
    time_diff = df["timestamp"].diff()
    df_diff = df_diff.diff()

    # 5. Offline-Zeiten (> 65 Min Lücke) verwerfen
    mask_gap = time_diff > pd.Timedelta(minutes=65)
    df_diff.loc[mask_gap, :] = pd.NA

    # Zeitstempel wieder zuweisen & ungültige Zeilen entfernen
    df_diff["timestamp"] = df["timestamp"]
    df_diff = df_diff.dropna().reset_index(drop=True)

    # 6. JETZT erst nach Uhrzeit (00:00 - 23:00) gruppieren & Durchschnitt bilden
    df_diff["hour"] = df_diff["timestamp"].dt.strftime('%H:00')
    df_avg = df_diff.groupby("hour")[y_columns].mean().reset_index()

    # 7. Verbraucher / Laden ins Minus drehen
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
    result = {"hours": df_avg["hour"].tolist(), "columns": y_columns}
    for col in y_columns:
        result[col] = df_avg[col].tolist()
    return json.dumps(result)
