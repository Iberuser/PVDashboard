import os
import sqlite3
import logging
from datetime import datetime, timedelta

logger = logging.getLogger(__name__)


def init_telemetry_database(db_path: str, column_names):
    """
    Initializes the telemetry database with proper schema.
    Columns missing in an existing table (e.g. a newly enabled PV string) are added; existing rows get NULL there.
    Columns no longer in column_names are kept, so the history of disabled strings is preserved.
    
    Args:
        db_path: Path to SQLite database file
        column_names: Iterable of value column names (one INTEGER column each)
    """
    conn = None
    try:
        conn = sqlite3.connect(db_path, timeout=5)
        conn.execute("PRAGMA journal_mode=WAL")
        cursor = conn.cursor()
        
        columns = ["timestamp TEXT PRIMARY KEY"]
        for column_name in column_names:
            columns.append(f"{column_name} INTEGER")
        
        query = f"CREATE TABLE IF NOT EXISTS telemetry ({', '.join(columns)})"
        cursor.execute(query)

        existing_columns = {row[1] for row in cursor.execute("PRAGMA table_info(telemetry)")}
        for column_name in column_names:
            if column_name not in existing_columns:
                cursor.execute(f"ALTER TABLE telemetry ADD COLUMN {column_name} INTEGER")
                logger.info(f"Added column '{column_name}' to '{db_path}'")
        conn.commit()
        logger.info(f"Database '{db_path}' initialized successfully")
    except Exception as e:
        logger.error(f"Failed to initialize database '{db_path}': {e}")
        raise
    finally:
        if conn:
            conn.close()


def init_hourly_database(db_path: str, column_names):
    """
    Initializes the hourly cumulative database with proper schema.
    
    Args:
        db_path: Path to SQLite database file
        column_names: Iterable of counter column names (one INTEGER column each)
    """
    conn = None
    try:
        conn = sqlite3.connect(db_path, timeout=5)
        conn.execute("PRAGMA journal_mode=WAL")
        cursor = conn.cursor()
        
        columns = ["timestamp TEXT PRIMARY KEY"]
        for column_name in column_names:
            columns.append(f"{column_name} INTEGER")
        
        query = f"CREATE TABLE IF NOT EXISTS telemetry ({', '.join(columns)})"
        cursor.execute(query)
        conn.commit()
        logger.info(f"Hourly database '{db_path}' initialized successfully")
    except Exception as e:
        logger.error(f"Failed to initialize hourly database '{db_path}': {e}")
        raise
    finally:
        if conn:
            conn.close()


def save_telemetry(db_path: str, data: dict):
    """
    Saves telemetry data to database.
    
    Args:
        db_path: Path to SQLite database file
        data: Dictionary containing timestamp and sensor values
    """
    conn = None
    try:
        conn = sqlite3.connect(db_path, timeout=5)
        cursor = conn.cursor()
        
        columns = ", ".join(data.keys())
        placeholders = ", ".join(["?"] * len(data))
        values = list(data.values())
        
        query = f"INSERT OR REPLACE INTO telemetry ({columns}) VALUES ({placeholders})"
        cursor.execute(query, values)
        
        conn.commit()
        logger.debug(f"Saved telemetry data to {db_path}")
    except Exception as e:
        logger.error(f"Failed to save data to '{db_path}': {e}")
    finally:
        if conn:
            conn.close()


def aggregate_old_telemetry(db_path: str, keep_recent_hours: int = 24):
    """
    Aggregates telemetry rows older than keep_recent_hours to 1-minute averages.
    Replaces the fine-grained rows with one averaged row per minute.
    """
    now = datetime.now()
    cutoff = (now - timedelta(hours=keep_recent_hours)).strftime("%Y-%m-%d %H:%M:%S")
    lower = (now - timedelta(hours=keep_recent_hours * 2)).strftime("%Y-%m-%d %H:%M:%S")
    conn = None
    try:
        conn = sqlite3.connect(db_path, timeout=10)
        cursor = conn.cursor()

        # Get column names (skip timestamp)
        cursor.execute("PRAGMA table_info(telemetry)")
        columns = [row[1] for row in cursor.fetchall() if row[1] != "timestamp"]

        if not columns:
            return

        avg_cols = ", ".join(f"ROUND(AVG({c})) AS {c}" for c in columns)
        minute_expr = "strftime('%Y-%m-%d %H:%M:00', timestamp)"

        # Build aggregated rows
        agg_query = f"""
            SELECT {minute_expr} AS timestamp, {avg_cols}
            FROM telemetry
            WHERE timestamp >= ? AND timestamp < ?
            GROUP BY {minute_expr}
        """

        cursor.execute(agg_query, (lower, cutoff))
        aggregated = cursor.fetchall()

        if not aggregated:
            return

        # Delete old fine-grained rows
        cursor.execute("DELETE FROM telemetry WHERE timestamp >= ? AND timestamp < ?", (lower, cutoff))

        # Insert aggregated rows
        placeholders = ", ".join(["?"] * (len(columns) + 1))
        col_names = "timestamp, " + ", ".join(columns)
        cursor.executemany(
            f"INSERT OR REPLACE INTO telemetry ({col_names}) VALUES ({placeholders})",
            aggregated
        )

        conn.commit()
        logger.info(f"Aggregation complete: {len(aggregated)} minute-rows replace old data (cutoff: {cutoff})")
    except Exception as e:
        logger.error(f"Failed to aggregate telemetry in '{db_path}': {e}")
    finally:
        if conn:
            conn.close()
