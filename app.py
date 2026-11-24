import os
import gzip
import logging
import threading
from flask import Flask, jsonify, render_template, request, make_response
from config import BASE_DIR, DB_TELEMETRY, DB_HOURLY, REGISTERS, HOURLY_REGISTERS, GRID_OUT_OFFSET, GRID_IN_OFFSET, BATTERY_CAPACITY_KWH, BATTERY_ROUNDTRIP_EFFICIENCY, WEATHER_LAT, WEATHER_LON, FLASK_PORT, PV_SUM_SQL, setup_logging
from database import init_telemetry_database, init_hourly_database
import modbus_worker
import charts

setup_logging()
logger = logging.getLogger(__name__)

template_dir = os.path.join(BASE_DIR, 'templates') if os.path.exists(os.path.join(BASE_DIR, 'templates')) else BASE_DIR
app = Flask(__name__, template_folder=template_dir)


@app.route('/')
def index():
    return render_template('index.html', weather_location={'lat': WEATHER_LAT, 'lon': WEATHER_LON}, battery_capacity_kwh=BATTERY_CAPACITY_KWH, battery_roundtrip_efficiency=BATTERY_ROUNDTRIP_EFFICIENCY)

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
    import sqlite3
    try:
        conn = sqlite3.connect(DB_HOURLY, timeout=5)
        try:
            cursor = conn.cursor()
            cursor.execute("SELECT total_power_of_feeder_network, total_power_taken, total_power_load FROM telemetry ORDER BY timestamp DESC LIMIT 1")
            row = cursor.fetchone()
        finally:
            conn.close()
        
        if row:
            grid_out = row[0] / 10 - GRID_OUT_OFFSET if row[0] else 0
            grid_in = row[1] / 10 - GRID_IN_OFFSET if row[1] else 0
            total_load = row[2] / 10 if row[2] else 0
            self_consumed = total_load - grid_in
            return jsonify({
                'grid_out_kwh': round(grid_out, 1),
                'grid_in_kwh': round(grid_in, 1),
                'self_consumed_kwh': round(self_consumed, 1),
                'earnings_eur': round(grid_out * 0.08, 2),
                'expenses_eur': round(grid_in * 0.30, 2),
                'savings_eur': round(self_consumed * 0.30, 2)
            })
        else:
            return jsonify({
                'grid_out_kwh': 0,
                'grid_in_kwh': 0,
                'self_consumed_kwh': 0,
                'earnings_eur': 0,
                'expenses_eur': 0,
                'savings_eur': 0
            })
    except Exception as e:
        logger.error(f"Failed to fetch grid totals: {e}")
        return jsonify({
            'grid_out_kwh': 0,
            'grid_in_kwh': 0,
            'self_consumed_kwh': 0,
            'earnings_eur': 0,
            'expenses_eur': 0,
            'savings_eur': 0
        })


@app.route('/api/daily_stats')
def daily_stats():
    """Compute today's energy totals and efficiency rates from telemetry."""
    import sqlite3
    from datetime import datetime
    try:
        today = datetime.now().strftime("%Y-%m-%d")
        conn = sqlite3.connect(DB_TELEMETRY, timeout=5)
        try:
            cursor = conn.cursor()
            # Average power (W) over N samples × sample interval ≈ energy
            # Each row is ~POLL_INTERVAL seconds apart; SUM(W) * interval / 3600 = Wh
            # We use the count to derive total time: count * interval / 3600
            cursor.execute(f"""
                SELECT
                    COUNT(*) as cnt,
                    COALESCE(SUM(CASE WHEN {PV_SUM_SQL} > 0 THEN {PV_SUM_SQL} ELSE 0 END), 0) as sum_pv,
                    COALESCE(SUM(CASE WHEN load_combined_power > 0 THEN load_combined_power ELSE 0 END), 0) as sum_load,
                    COALESCE(SUM(CASE WHEN meter_power < 0 THEN ABS(meter_power) ELSE 0 END), 0) as sum_grid_in,
                    COALESCE(SUM(CASE WHEN meter_power > 0 THEN meter_power ELSE 0 END), 0) as sum_grid_out
                FROM telemetry
                WHERE timestamp >= ?
            """, (today,))
            row = cursor.fetchone()
        finally:
            conn.close()

        if row and row[0] > 0:
            from config import POLL_INTERVAL
            interval_h = POLL_INTERVAL / 3600.0
            cnt = row[0]
            pv_kwh = round(row[1] * interval_h / 1000, 2)
            load_kwh = round(row[2] * interval_h / 1000, 2)
            grid_in_kwh = round(row[3] * interval_h / 1000, 2)
            grid_out_kwh = round(row[4] * interval_h / 1000, 2)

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
        else:
            return jsonify({
                'pv_kwh': 0, 'load_kwh': 0, 'grid_in_kwh': 0, 'grid_out_kwh': 0,
                'self_sufficiency_pct': 0, 'self_consumption_pct': 0,
            })
    except Exception as e:
        logger.error(f"Failed to compute daily stats: {e}")
        return jsonify({
            'pv_kwh': 0, 'load_kwh': 0, 'grid_in_kwh': 0, 'grid_out_kwh': 0,
            'self_sufficiency_pct': 0, 'self_consumption_pct': 0,
        })


@app.route('/api/total_stats')
def total_stats():
    """Lifetime totals from the latest hourly counter snapshot."""
    import sqlite3
    empty = {'pv_kwh': 0, 'self_sufficiency_pct': 0, 'self_consumption_pct': 0, 'battery_cycles': None}
    try:
        conn = sqlite3.connect(DB_HOURLY, timeout=5)
        try:
            row = conn.execute("SELECT pv_total_power, total_discharge_power, total_power_of_feeder_network, total_power_taken, total_power_load FROM telemetry ORDER BY timestamp DESC LIMIT 1").fetchone()
        finally:
            conn.close()
        if not row:
            return jsonify(empty)
        pv, discharge, grid_out, grid_in, load = [(v or 0) / 10 for v in row]
        grid_out -= GRID_OUT_OFFSET
        grid_in -= GRID_IN_OFFSET
        return jsonify({
            'pv_kwh': round(pv, 1),
            'self_sufficiency_pct': max(0, round((load - grid_in) / load * 100, 1)) if load > 0 else 0,
            'self_consumption_pct': max(0, round((pv - grid_out) / pv * 100, 1)) if pv > 0 else 0,
            'battery_cycles': round(discharge / BATTERY_CAPACITY_KWH, 1) if BATTERY_CAPACITY_KWH > 0 else None,
        })
    except Exception as e:
        logger.error(f"Failed to compute total stats: {e}")
        return jsonify(empty)


@app.route('/api/data/hourly_pv')
def hourly_pv():
    """Hourly averages of PV power and battery SoC for the last N days."""
    import sqlite3
    from datetime import datetime, timedelta
    days = request.args.get('days', 5, type=int)
    cutoff = (datetime.now() - timedelta(days=days)).strftime("%Y-%m-%d 00:00:00")
    try:
        conn = sqlite3.connect(DB_TELEMETRY, timeout=5)
        try:
            rows = conn.execute(f"""
                SELECT strftime('%Y-%m-%dT%H:00', timestamp) AS h,
                       ROUND(AVG(CASE WHEN {PV_SUM_SQL} > 0 THEN {PV_SUM_SQL} ELSE 0 END)),
                       ROUND(AVG(battery_soc), 1),
                       ROUND(AVG(CASE WHEN load_combined_power > 0 THEN load_combined_power ELSE 0 END))
                FROM telemetry WHERE timestamp >= ?
                GROUP BY h ORDER BY h
            """, (cutoff,)).fetchall()
        finally:
            conn.close()
        return jsonify({'t': [r[0] for r in rows], 'pv': [r[1] for r in rows], 'soc': [r[2] for r in rows], 'load': [r[3] for r in rows]})
    except Exception as e:
        logger.error(f"Failed to fetch hourly pv: {e}")
        return jsonify({'t': [], 'pv': [], 'soc': [], 'load': []})


if __name__ == '__main__':
    logger.info("Initializing PV Monitoring Dashboard")
    
    init_telemetry_database(DB_TELEMETRY, REGISTERS)
    init_hourly_database(DB_HOURLY, HOURLY_REGISTERS)
    
    threading.Thread(target=modbus_worker.poll_modbus_loop, daemon=True).start()
    threading.Thread(target=modbus_worker.poll_hourly_loop, daemon=True).start()
    
    logger.info(f"Dashboard running on http://0.0.0.0:{FLASK_PORT}")
    app.run(host='0.0.0.0', port=FLASK_PORT, debug=False, threaded=True)
