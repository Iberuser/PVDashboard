import os
import sys
import gzip
import math
import time
import sqlite3
import logging
import argparse
import threading
import subprocess
from contextlib import closing
from datetime import datetime, timedelta
from flask import Flask, g, jsonify, render_template, request, make_response
from pymodbus.client import ModbusTcpClient
from config import (
    BASE_DIR, DB_TELEMETRY, DB_HOURLY, TELEMETRY_COLUMNS, HOURLY_COLUMNS, POLL_INTERVAL,
    PV_SUM_SQL, PV_STRINGS, INVERTER_TYPE, STARTUP_INVERTER_SETTINGS, DEFAULT_STRING_ORIENTATION,
    string_orientations, setup_logging
)
from database import init_telemetry_database, init_hourly_database
from i18n import TRANSLATIONS, resolve_language, t
from inverters import PROFILES, create_profile
import settings as app_settings
import inverter_detection
import modbus_worker
import charts

setup_logging()
logger = logging.getLogger(__name__)

template_dir = os.path.join(BASE_DIR, 'templates') if os.path.exists(os.path.join(BASE_DIR, 'templates')) else BASE_DIR
app = Flask(__name__, template_folder=template_dir)
app.jinja_env.globals['t'] = t

DEFAULT_FLASK_PORT = 5000
# Exit code used to ask systemd for a restart (requires Restart=on-failure or Restart=always in the unit)
SYSTEMD_RESTART_EXIT_CODE = 3
RESTART_DELAY_SECONDS = 0.5
PENDING_DATABASE_RESET_KEY = "pending_database_reset"

# The app runs in setup mode (no polling) while required settings are missing at startup
SETUP_MODE = bool(app_settings.missing_required(app_settings.load()))

TIMESTAMP_FORMAT = "%Y-%m-%d %H:%M:%S"
HOUR_BUCKET_SQL = "strftime('%Y-%m-%dT%H:00', timestamp)"
NOWCAST_LOOKBACK_MIN_DEFAULT = 30

EMPTY_GRID_TOTALS = {
    'grid_out_kwh': 0,
    'grid_in_kwh': 0,
    'self_consumed_kwh': 0,
    'earnings': 0,
    'expenses': 0,
    'savings': 0,
}
EMPTY_DAILY_STATS = {
    'pv_kwh': 0, 'load_kwh': 0, 'grid_in_kwh': 0, 'grid_out_kwh': 0,
    'self_sufficiency_pct': 0, 'self_consumption_pct': 0,
}
EMPTY_TOTAL_STATS = {'pv_kwh': 0, 'self_sufficiency_pct': 0, 'self_consumption_pct': 0, 'battery_cycles': None}


def positive_part_sql(expression):
    """SQL expression that clamps negative values of `expression` to 0."""
    return f"CASE WHEN {expression} > 0 THEN {expression} ELSE 0 END"


@app.before_request
def set_request_language():
    """Uses the configured language, or for "auto" the best match of the browser's Accept-Language header."""
    g.language = resolve_language(app_settings.get('locale', 'language'), request.accept_languages)


@app.route('/')
def index():
    current = app_settings.load()
    location = current['location']
    return render_template(
        'index.html',
        language=g.language,
        translations=TRANSLATIONS[g.language],
        locale_settings=current['locale'],
        currency_symbol=current['locale']['currency_symbol'] or app_settings.DEFAULT_CURRENCY_SYMBOL,
        weather_location={'lat': location['lat'], 'lon': location['lon']} if location['lat'] is not None else None,
        battery_capacity_kwh=current['battery']['capacity_kwh'],
        battery_roundtrip_efficiency=current['battery']['roundtrip_efficiency'] / 100,
        pv_string_orientations=string_orientations(current['pv']['string_orientations']),
        setup_required=SETUP_MODE or bool(app_settings.missing_required(current)),
        settings_schema=app_settings.SCHEMA,
        settings_values=current,
        orientation_limits=app_settings.ORIENTATION_LIMITS,
        settings_state=settings_state(current),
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
    raw = charts.get_hourly_data(request.args.get('mode', 'hourly'))
    response = make_response(raw)
    response.headers['Content-Type'] = 'application/json'
    response.headers['Cache-Control'] = 'public, max-age=3600'
    return response


@app.route('/api/grid_totals') # TODO srinken fallback
def get_grid_totals():
    """
    Lifetime grid totals (kWh) and the derived money values from the latest hourly counter snapshot.
    The configured grid offset baselines are subtracted and the configured tariffs applied.
    Returns all zeros without data or on errors.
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

    current = app_settings.load()
    import_price = current['tariffs']['import_price_per_kwh']
    export_price = current['tariffs']['export_price_per_kwh']

    grid_out_raw, grid_in_raw, total_load_raw = row
    grid_out = grid_out_raw / 10 - current['grid']['out_offset_kwh'] if grid_out_raw else 0
    grid_in = grid_in_raw / 10 - current['grid']['in_offset_kwh'] if grid_in_raw else 0
    total_load = total_load_raw / 10 if total_load_raw else 0
    self_consumed = total_load - grid_in

    return jsonify({
        'grid_out_kwh': round(grid_out, 1),
        'grid_in_kwh': round(grid_in, 1),
        'self_consumed_kwh': round(self_consumed, 1),
        'earnings': round(grid_out * export_price, 2),
        'expenses': round(grid_in * import_price, 2),
        'savings': round(self_consumed * import_price, 2),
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

    current = app_settings.load()
    battery_capacity_kwh = current['battery']['capacity_kwh']

    pv, discharge, grid_out, grid_in, load = [(value or 0) / 10 for value in row]
    grid_out -= current['grid']['out_offset_kwh']
    grid_in -= current['grid']['in_offset_kwh']

    return jsonify({
        'pv_kwh': round(pv, 1),
        'self_sufficiency_pct': max(0, round((load - grid_in) / load * 100, 1)) if load > 0 else 0,
        'self_consumption_pct': max(0, round((pv - grid_out) / pv * 100, 1)) if pv > 0 else 0,
        'battery_cycles': round(discharge / battery_capacity_kwh, 1) if battery_capacity_kwh > 0 else None,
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


def database_has_data():
    """
    True if the telemetry or hourly database contains at least one row.
    Missing files, missing tables and read errors count as "no data".
    """
    for database_path in (DB_TELEMETRY, DB_HOURLY):
        if not os.path.exists(database_path):
            continue
        try:
            with closing(sqlite3.connect(database_path, timeout=5)) as connection:
                if connection.execute("SELECT 1 FROM telemetry LIMIT 1").fetchone():
                    return True
        except sqlite3.Error:
            continue
    return False


def telemetry_columns():
    """
    Returns the column names of the telemetry table in the telemetry database.
    Returns an empty list if the database or table does not exist or cannot be read.
    """
    if not os.path.exists(DB_TELEMETRY):
        return []
    try:
        with closing(sqlite3.connect(DB_TELEMETRY, timeout=5)) as connection:
            return [row[1] for row in connection.execute("PRAGMA table_info(telemetry)")]
    except sqlite3.Error:
        return []


def restart_required(current):
    """
    True if the running process does not reflect `current`: still in setup mode, inverter settings changed
    or a different set of PV strings is enabled.
    """
    if SETUP_MODE or current['inverter'] != STARTUP_INVERTER_SETTINGS:
        return True
    enabled_strings = app_settings.enabled_string_keys(
        PROFILES[INVERTER_TYPE].AVAILABLE_STRING_KEYS, current['pv']['string_orientations']
    )
    return enabled_strings != tuple(PV_STRINGS)


def orientation_rows(current):
    """
    Returns one {'key', 'tilt', 'azimuth', 'enabled'} dict per available PV input of the stored inverter type,
    i.e. the initial rows of the PV input table. Inputs without a stored entry get DEFAULT_STRING_ORIENTATION;
    'enabled' follows settings.enabled_string_keys().
    """
    available = PROFILES[current['inverter']['type']].AVAILABLE_STRING_KEYS
    stored = current['pv']['string_orientations']
    enabled = app_settings.enabled_string_keys(available, stored)
    rows = string_orientations(stored, available, available)
    for row in rows:
        row['enabled'] = row['key'] in enabled
    return rows


def settings_state(current):
    """
    Returns the state the settings form script needs besides the rendered values:
    - missing required fields and whether a restart is pending,
    - the running inverter type (a different selected type archives the databases),
    - per inverter type its display name, PV string keys and default unit ids,
    - the initial PV input rows and the default orientation for further inputs,
    - whether the databases hold data (a type change then archives them) and the existing telemetry
      columns (enabling a PV input without a column adds one).
    """
    tilt, azimuth = DEFAULT_STRING_ORIENTATION
    return {
        'missing': app_settings.missing_required(current),
        'restart_required': restart_required(current),
        'running_inverter_type': INVERTER_TYPE,
        'inverter_types': {
            name: {
                'label': profile.DISPLAY_NAME,
                'string_keys': list(profile.AVAILABLE_STRING_KEYS),
                'default_unit_id': profile.DEFAULT_UNIT_ID,
                'default_meter_unit_id': profile.DEFAULT_METER_UNIT_ID,
            }
            for name, profile in PROFILES.items()
        },
        'orientation_rows': orientation_rows(current),
        'default_orientation': {'tilt': tilt, 'azimuth': azimuth},
        'database_has_data': database_has_data(),
        'telemetry_columns': telemetry_columns(),
    }


@app.route('/api/settings', methods=['GET'])
def get_settings():
    current = app_settings.load()
    return jsonify({'settings': current, **settings_state(current)})


@app.route('/api/settings', methods=['POST'])
def save_settings():
    """
    Validates and stores the posted settings. Body: {'settings': {section: {field: value}},
    'confirm_inverter_change': bool}. Sections or fields not posted keep their stored value.

    Responses:
    - 400 {'errors': {'section.field': message}} if any value is invalid (nothing is stored).
    - 409 {'confirm_required': 'inverter_type'} if the inverter type differs from the running one, the
      databases hold data and the change was not confirmed (nothing is stored).
    - 200 {'settings', 'missing', 'restart_required'} otherwise.
    Special cases:
    - A confirmed type change marks the databases for archiving on the next startup; switching back to the
      running type before restarting clears that mark again.
    """
    body = request.get_json(silent=True) or {}
    clean, errors = app_settings.validate_settings(body.get('settings'), base_settings=app_settings.load())
    if errors:
        return jsonify({'errors': errors}), 400

    new_type = clean['inverter']['type']
    if new_type == INVERTER_TYPE:
        app_settings.set_internal(PENDING_DATABASE_RESET_KEY, None)
    elif database_has_data():
        if not body.get('confirm_inverter_change'):
            return jsonify({'confirm_required': 'inverter_type'}), 409
        app_settings.set_internal(PENDING_DATABASE_RESET_KEY, INVERTER_TYPE)

    app_settings.save(clean)
    logger.info("Settings saved")
    return jsonify({
        'settings': clean,
        'missing': app_settings.missing_required(clean),
        'restart_required': restart_required(clean),
    })


@app.route('/api/settings/test-connection', methods=['POST'])
def test_connection():
    """
    Tries to connect to an inverter with the posted inverter settings (body: {'inverter': {...}}, missing
    fields fall back to the stored ones) and reads one live sample.

    Returns {'ok': bool, 'message': str, 'sample': dict | None}; invalid input returns 400 with 'errors'.
    The running poller is not affected.
    """
    body = request.get_json(silent=True) or {}
    clean, errors = app_settings.validate_settings({'inverter': body.get('inverter') or {}},
                                                   base_settings=app_settings.load())
    if errors:
        return jsonify({'errors': errors}), 400

    inverter_settings = clean['inverter']
    if not inverter_settings['ip']:
        return jsonify({'errors': {'inverter.ip': t('error.required')}}), 400

    profile = create_profile(inverter_settings['type'], inverter_settings['unit_id'], inverter_settings['meter_unit_id'])
    client = ModbusTcpClient(inverter_settings['ip'], port=inverter_settings['port'], timeout=3, retries=1)
    try:
        if not client.connect():
            return jsonify({'ok': False, 'message': t('connection.failed'), 'sample': None})
        profile.prepare(client)
        sample = profile.read_live(client)
    except Exception as error:
        logger.warning(f"Connection test failed: {error}")
        return jsonify({'ok': False, 'message': t('connection.error', error=error), 'sample': None})
    finally:
        client.close()

    failed = [key for key, value in sample.items() if value is None]
    if failed:
        return jsonify({'ok': False, 'message': t('connection.read_errors', fields=', '.join(failed)),
                        'sample': sample})
    return jsonify({'ok': True, 'message': t('connection.success'), 'sample': sample})


@app.route('/api/settings/detect-inverter', methods=['POST'])
def detect_inverter():
    """
    Scans the local /24 network for an inverter of the posted type (body: {'type': str}) in its default
    configuration. Nothing is stored.

    Returns {'ok': bool, 'message': str, 'inverter': {'ip', 'port', 'unit_id', 'meter_unit_id'} | None};
    an unknown type returns 400 with 'errors'.
    """
    body = request.get_json(silent=True) or {}
    profile_class = PROFILES.get(body.get('type'))
    if profile_class is None:
        return jsonify({'errors': {'inverter.type': t('error.unknown_type')}}), 400

    try:
        detected = inverter_detection.detect_inverter(profile_class)
    except OSError as error:
        logger.warning(f"Inverter detection failed: {error}")
        return jsonify({'ok': False, 'message': t('detection.network_error', error=error), 'inverter': None})

    if detected is None:
        return jsonify({'ok': False, 'message': t('detection.not_found', name=profile_class.DISPLAY_NAME),
                        'inverter': None})
    return jsonify({'ok': True, 'message': t('detection.found', name=profile_class.DISPLAY_NAME), 'inverter': detected})


@app.route('/api/settings/grid-counters')
def grid_counters():
    """
    Returns the latest stored lifetime grid counters in kWh, for using them as grid offsets:
    {'grid_out_kwh', 'grid_in_kwh', 'timestamp'}. Returns 404 without hourly data.
    """
    try:
        with closing(sqlite3.connect(DB_HOURLY, timeout=5)) as connection:
            row = connection.execute(
                "SELECT timestamp, total_power_of_feeder_network, total_power_taken "
                "FROM telemetry ORDER BY timestamp DESC LIMIT 1"
            ).fetchone()
    except sqlite3.Error as error:
        logger.error(f"Failed to fetch grid counters: {error}")
        row = None

    if not row:
        return jsonify({'error': t('grid_counters.none')}), 404

    timestamp, grid_out_raw, grid_in_raw = row
    return jsonify({
        'grid_out_kwh': round((grid_out_raw or 0) / 10, 1),
        'grid_in_kwh': round((grid_in_raw or 0) / 10, 1),
        'timestamp': timestamp,
    })


def restart_process():
    """
    Replaces the running process with a fresh one using the same command line.

    Special cases:
    - Under systemd (INVOCATION_ID is set) the process exits with SYSTEMD_RESTART_EXIT_CODE and systemd
      starts it again; this needs Restart=on-failure or Restart=always in the unit.
    - On Windows os.execv does not quote arguments, so a new process is spawned and this one exits.
    """
    logger.info("Restarting application")
    logging.shutdown()

    if os.environ.get('INVOCATION_ID'):
        os._exit(SYSTEMD_RESTART_EXIT_CODE)

    if os.name == 'nt':
        subprocess.Popen([sys.executable] + sys.argv)
        os._exit(0)

    os.execv(sys.executable, [sys.executable] + sys.argv)


@app.route('/api/restart', methods=['POST'])
def restart():
    """Restarts the application shortly after responding, so the response still reaches the client."""
    def delayed_restart():
        time.sleep(RESTART_DELAY_SECONDS)
        restart_process()

    threading.Thread(target=delayed_restart, daemon=True).start()
    return jsonify({'ok': True})


def archive_databases_if_pending():
    """
    Renames the telemetry and hourly databases (including WAL/SHM files) to
    '<name>_<old inverter type>_<timestamp>.db' if a confirmed inverter type change is pending,
    so fresh databases with the new profile's columns are created afterwards. Clears the pending mark.
    Must run before the databases are opened.
    """
    old_type = app_settings.get_internal(PENDING_DATABASE_RESET_KEY)
    if not old_type:
        return

    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    for database_path in (DB_TELEMETRY, DB_HOURLY):
        root, extension = os.path.splitext(database_path)
        backup_path = f"{root}_{old_type}_{stamp}{extension}"
        for suffix in ("", "-wal", "-shm"):
            if os.path.exists(database_path + suffix):
                os.replace(database_path + suffix, backup_path + suffix)
        logger.info(f"Archived {database_path} to {backup_path}")

    app_settings.set_internal(PENDING_DATABASE_RESET_KEY, None)


def parse_arguments():
    """Parses the command line; --port falls back to the FLASK_PORT environment variable, then 5000."""
    parser = argparse.ArgumentParser(description="PV Monitoring Dashboard")
    parser.add_argument('--port', type=int, default=int(os.environ.get('FLASK_PORT', DEFAULT_FLASK_PORT)),
                        help="HTTP port (default: $FLASK_PORT or 5000)")
    return parser.parse_args()


if __name__ == '__main__':
    arguments = parse_arguments()
    logger.info("Initializing PV Monitoring Dashboard")

    if SETUP_MODE:
        logger.warning("Required settings missing, starting in setup mode without polling. "
                       f"Open the dashboard to complete the setup: {', '.join(app_settings.missing_required(app_settings.load()))}")
    else:
        archive_databases_if_pending()
        init_telemetry_database(DB_TELEMETRY, TELEMETRY_COLUMNS)
        init_hourly_database(DB_HOURLY, HOURLY_COLUMNS)

        threading.Thread(target=modbus_worker.poll_modbus_loop, daemon=True).start()
        threading.Thread(target=modbus_worker.poll_hourly_loop, daemon=True).start()

    logger.info(f"Dashboard running on http://0.0.0.0:{arguments.port}")
    app.run(host='0.0.0.0', port=arguments.port, debug=False, threaded=True)
