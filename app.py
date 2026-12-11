import os
import gzip
import math
import sqlite3
import logging
import threading
from contextlib import closing
from datetime import datetime, timedelta
from flask import Flask, jsonify, render_template, request, make_response
from config import (
    BASE_DIR, DB_TELEMETRY, DB_HOURLY, TELEMETRY_COLUMNS, HOURLY_COLUMNS, GRID_OUT_OFFSET, GRID_IN_OFFSET,
    BATTERY_CAPACITY_KWH, BATTERY_ROUNDTRIP_EFFICIENCY, WEATHER_LAT, WEATHER_LON, FLASK_PORT, POLL_INTERVAL,
    PV_SUM_SQL, PV_STRINGS, PV_STRING_ORIENTATIONS, setup_logging
)
from database import init_telemetry_database, init_hourly_database
import modbus_worker
import charts

setup_logging()
logger = logging.getLogger(__name__)

template_dir = os.path.join(BASE_DIR, 'templates') if os.path.exists(os.path.join(BASE_DIR, 'templates')) else BASE_DIR
app = Flask(__name__, template_folder=template_dir)

TIMESTAMP_FORMAT = "%Y-%m-%d %H:%M:%S"
HOUR_BUCKET_SQL = "strftime('%Y-%m-%dT%H:00', timestamp)"
NOWCAST_LOOKBACK_MIN_DEFAULT = 30

EMPTY_GRID_TOTALS = {
    'grid_out_kwh': 0,
    'grid_in_kwh': 0,
    'self_consumed_kwh': 0,
    'earnings_eur': 0,
    'expenses_eur': 0,
    'savings_eur': 0,
}
EMPTY_DAILY_STATS = {
    'pv_kwh': 0, 'load_kwh': 0, 'grid_in_kwh': 0, 'grid_out_kwh': 0,
    'self_sufficiency_pct': 0, 'self_consumption_pct': 0,
}
EMPTY_TOTAL_STATS = {'pv_kwh': 0, 'self_sufficiency_pct': 0, 'self_consumption_pct': 0, 'battery_cycles': None}


def positive_part_sql(expression):
    """SQL expression that clamps negative values of `expression` to 0."""
    return f"CASE WHEN {expression} > 0 THEN {expression} ELSE 0 END"


@app.route('/')
def index():
    return render_template(
        'index.html',
        weather_location={'lat': WEATHER_LAT, 'lon': WEATHER_LON},
        battery_capacity_kwh=BATTERY_CAPACITY_KWH,
        battery_roundtrip_efficiency=BATTERY_ROUNDTRIP_EFFICIENCY,
        pv_string_orientations=PV_STRING_ORIENTATIONS,
    )


@app.route('/api/live')
def get_live_data():
    return jsonify(modbus_worker.latest_data)


@app.route('/api/data/telemetry')
def data_telemetry():
    days = None if request.args.get('range') == 'all' else 1
    raw = charts.get_telemetry_data(days, request.args.get('last', type=int))
    # Gzip compress the response for Pi's slow connection
    raw_bytes = raw if isinstance(raw, bytes) else raw.encode('utf-8')
    compressed = gzip.compress(raw_bytes, compresslevel=6)
    response = make_response(compressed)
    response.headers['Content-Encoding'] = 'gzip'
    response.headers['Content-Type'] = 'application/json'
    return response


@app.route('/api/data/hourly')
def data_hourly():
    raw = charts.get_hourly_data()
    response = make_response(raw)
    response.headers['Content-Type'] = 'application/json'
    response.headers['Cache-Control'] = 'public, max-age=3600'
    return response


@app.route('/api/grid_totals') # TODO srinken fallback
def get_grid_totals():
    """
    Lifetime grid totals (kWh) and the derived money values from the latest hourly counter snapshot.
    The configured GRID_*_OFFSET baselines are subtracted. Returns all zeros without data or on errors.
    """
    try:
        with closing(sqlite3.connect(DB_HOURLY, timeout=5)) as connection:
            row = connection.execute(
                "SELECT total_power_of_feeder_network, total_power_taken, total_power_load "
                "FROM telemetry ORDER BY timestamp DESC LIMIT 1"
            ).fetchone()
    except Exception as error:
        logger.error(f"Failed to fetch grid totals: {error}")
        return jsonify(EMPTY_GRID_TOTALS)

    if not row:
        return jsonify(EMPTY_GRID_TOTALS)

    grid_out_raw, grid_in_raw, total_load_raw = row
    grid_out = grid_out_raw / 10 - GRID_OUT_OFFSET if grid_out_raw else 0
    grid_in = grid_in_raw / 10 - GRID_IN_OFFSET if grid_in_raw else 0
    total_load = total_load_raw / 10 if total_load_raw else 0
    self_consumed = total_load - grid_in

    return jsonify({
        'grid_out_kwh': round(grid_out, 1),
        'grid_in_kwh': round(grid_in, 1),
        'self_consumed_kwh': round(self_consumed, 1),
        'earnings_eur': round(grid_out * 0.08, 2),
        'expenses_eur': round(grid_in * 0.30, 2),
        'savings_eur': round(self_consumed * 0.30, 2),
    })


@app.route('/api/daily_stats')
def daily_stats():
    """
    Today's energy totals (kWh) and efficiency rates (%) from the raw telemetry.
    Rates are clamped to >= 0 and are 0 when the respective base energy is 0.
    Returns all zeros without data or on errors.
    """
    today = datetime.now().strftime("%Y-%m-%d")
    try:
        with closing(sqlite3.connect(DB_TELEMETRY, timeout=5)) as connection:
            # Average power (W) over N samples × sample interval ≈ energy
            # Each row is ~POLL_INTERVAL seconds apart; SUM(W) * interval / 3600 = Wh
            # We use the count to derive total time: count * interval / 3600
            row = connection.execute(f"""
                SELECT
                    COUNT(*) as cnt,
                    COALESCE(SUM({positive_part_sql(PV_SUM_SQL)}), 0) as sum_pv,
                    COALESCE(SUM({positive_part_sql('load_combined_power')}), 0) as sum_load,
                    COALESCE(SUM(CASE WHEN meter_power < 0 THEN ABS(meter_power) ELSE 0 END), 0) as sum_grid_in,
                    COALESCE(SUM({positive_part_sql('meter_power')}), 0) as sum_grid_out
                FROM telemetry
                WHERE timestamp >= ?
            """, (today,)).fetchone()
    except Exception as error:
        logger.error(f"Failed to compute daily stats: {error}")
        return jsonify(EMPTY_DAILY_STATS)

    if not row or row[0] == 0:
        return jsonify(EMPTY_DAILY_STATS)

    interval_hours = POLL_INTERVAL / 3600.0
    pv_kwh = round(row[1] * interval_hours / 1000, 2)
    load_kwh = round(row[2] * interval_hours / 1000, 2)
    grid_in_kwh = round(row[3] * interval_hours / 1000, 2)
    grid_out_kwh = round(row[4] * interval_hours / 1000, 2)

    # Self-sufficiency: how much of load is NOT from grid = (load - grid_in) / load
    self_sufficiency = round((load_kwh - grid_in_kwh) / load_kwh * 100, 1) if load_kwh > 0 else 0
    # Self-consumption: how much PV is used on-site = (pv - grid_out) / pv
    self_consumption = round((pv_kwh - grid_out_kwh) / pv_kwh * 100, 1) if pv_kwh > 0 else 0

    return jsonify({
        'pv_kwh': pv_kwh,
        'load_kwh': load_kwh,
        'grid_in_kwh': grid_in_kwh,
        'grid_out_kwh': grid_out_kwh,
        'self_sufficiency_pct': max(0, self_sufficiency),
        'self_consumption_pct': max(0, self_consumption),
    })


@app.route('/api/total_stats')
def total_stats():
    """
    Lifetime totals from the latest hourly counter snapshot.
    Rates are clamped to >= 0; battery cycles are None if no battery capacity is configured.
    Returns empty defaults without data or on errors.
    """
    try:
        with closing(sqlite3.connect(DB_HOURLY, timeout=5)) as connection:
            row = connection.execute(
                "SELECT pv_total_power, total_discharge_power, total_power_of_feeder_network, "
                "total_power_taken, total_power_load FROM telemetry ORDER BY timestamp DESC LIMIT 1"
            ).fetchone()
    except Exception as error:
        logger.error(f"Failed to compute total stats: {error}")
        return jsonify(EMPTY_TOTAL_STATS)

    if not row:
        return jsonify(EMPTY_TOTAL_STATS)

    pv, discharge, grid_out, grid_in, load = [(value or 0) / 10 for value in row]
    grid_out -= GRID_OUT_OFFSET
    grid_in -= GRID_IN_OFFSET

    return jsonify({
        'pv_kwh': round(pv, 1),
        'self_sufficiency_pct': max(0, round((load - grid_in) / load * 100, 1)) if load > 0 else 0,
        'self_consumption_pct': max(0, round((pv - grid_out) / pv * 100, 1)) if pv > 0 else 0,
        'battery_cycles': round(discharge / BATTERY_CAPACITY_KWH, 1) if BATTERY_CAPACITY_KWH > 0 else None,
    })


@app.route('/api/data/hourly_pv')
def hourly_pv():
    """
    Hourly averages for the last N days (query param `days`, default 5), starting at midnight N days ago.

    Returns {'t': ['YYYY-MM-DDTHH:00', ...], 'pv': [...], 'soc': [...], 'load': [...],
             'strings': {'pv1_power': [...], ...}}.
    Negative PV and load readings count as 0. Returns empty lists on errors.
    """
    days = request.args.get('days', 5, type=int)
    cutoff = (datetime.now() - timedelta(days=days)).strftime("%Y-%m-%d 00:00:00")
    string_keys = list(PV_STRINGS)
    empty = {'t': [], 'pv': [], 'soc': [], 'load': [], 'strings': {key: [] for key in string_keys}}

    string_columns = "".join(
        f", ROUND(AVG({positive_part_sql(f'COALESCE({key}, 0)')}))" for key in string_keys
    )
    try:
        with closing(sqlite3.connect(DB_TELEMETRY, timeout=5)) as connection:
            rows = connection.execute(f"""
                SELECT {HOUR_BUCKET_SQL} AS hour_bucket,
                       ROUND(AVG({positive_part_sql(PV_SUM_SQL)})),
                       ROUND(AVG(battery_soc), 1),
                       ROUND(AVG({positive_part_sql('load_combined_power')}))
                       {string_columns}
                FROM telemetry WHERE timestamp >= ?
                GROUP BY hour_bucket ORDER BY hour_bucket
            """, (cutoff,)).fetchall()
    except Exception as error:
        logger.error(f"Failed to fetch hourly pv: {error}")
        return jsonify(empty)

    return jsonify({
        't': [row[0] for row in rows],
        'pv': [row[1] for row in rows],
        'soc': [row[2] for row in rows],
        'load': [row[3] for row in rows],
        'strings': {key: [row[4 + index] for row in rows] for index, key in enumerate(string_keys)},
    })


@app.route('/api/nowcast')
def nowcast_window():
    """
    PV samples of the last N minutes (query param `minutes`, default 30) for the frontend nowcast.

    Returns {'buckets': [{'t': 'YYYY-MM-DDTHH:00', 'sum': summed W, 'count': samples}, ...], 'cv': float | None}.
    Samples are grouped by hour bucket, so the frontend can weight each hour's forecast with its sample count.
    'cv' is the coefficient of variation (std / mean) over all samples and measures short-term fluctuation.
    Special cases: negative PV counts as 0; 'cv' is None without samples or with a mean of 0;
    errors return an empty window.
    """
    minutes = request.args.get('minutes', NOWCAST_LOOKBACK_MIN_DEFAULT, type=int)
    cutoff = (datetime.now() - timedelta(minutes=minutes)).strftime(TIMESTAMP_FORMAT)
    empty = {'buckets': [], 'cv': None}

    try:
        with closing(sqlite3.connect(DB_TELEMETRY, timeout=5)) as connection:
            # timestamp is the primary key, so the range filter is an index search
            rows = connection.execute(f"""
                SELECT {HOUR_BUCKET_SQL} AS hour_bucket, SUM(pv), COUNT(*), SUM(pv * pv)
                FROM (SELECT timestamp, MAX({PV_SUM_SQL}, 0) AS pv FROM telemetry WHERE timestamp >= ?)
                GROUP BY hour_bucket ORDER BY hour_bucket
            """, (cutoff,)).fetchall()
    except Exception as error:
        logger.error(f"Failed to fetch nowcast window: {error}")
        return jsonify(empty)

    total_sum = sum(row[1] for row in rows)
    total_count = sum(row[2] for row in rows)
    total_squares = sum(row[3] for row in rows)

    coefficient_of_variation = None
    if total_count > 0 and total_sum > 0:
        mean = total_sum / total_count
        # Clamp tiny negative variances caused by floating point rounding
        variance = max(0.0, total_squares / total_count - mean * mean)
        coefficient_of_variation = round(math.sqrt(variance) / mean, 3)

    return jsonify({
        'buckets': [{'t': row[0], 'sum': row[1], 'count': row[2]} for row in rows],
        'cv': coefficient_of_variation,
    })


if __name__ == '__main__':
    logger.info("Initializing PV Monitoring Dashboard")

    init_telemetry_database(DB_TELEMETRY, TELEMETRY_COLUMNS)
    init_hourly_database(DB_HOURLY, HOURLY_COLUMNS)

    threading.Thread(target=modbus_worker.poll_modbus_loop, daemon=True).start()
    threading.Thread(target=modbus_worker.poll_hourly_loop, daemon=True).start()

    logger.info(f"Dashboard running on http://0.0.0.0:{FLASK_PORT}")
    app.run(host='0.0.0.0', port=FLASK_PORT, debug=False, threaded=True)
