# FoxESS PV Monitoring Dashboard

Real-time solar inverter monitoring system for FoxESS inverters via Modbus TCP.

## Features

- **Real-time monitoring** - Live data from solar inverter (PV power, battery SoC, grid power, load)
- **Historical charts** - Telemetry visualization with Plotly (scatter/line charts)
- **Hourly statistics** - Cumulative energy data (kWh) with bar charts
- **Web dashboard** - Clean, dark-themed UI with tabbed interface
- **Database persistence** - SQLite storage for all telemetry data
- **Automatic reconnection** - Resilient Modbus connection handling
- **Logging** - Rotating log files for debugging and monitoring

## Tech Stack

- **Backend**: Flask, pymodbus, pandas, plotly
- **Frontend**: Vanilla JavaScript, Plotly.js, CSS Grid
- **Database**: SQLite
- **Hardware**: Raspberry Pi Zero 2 (or any Linux system)

## Installation

```bash
# Install dependencies
pip install -r requirements.txt

# Copy and edit environment configuration
cp .env.example .env
# Edit .env with your inverter IP, port, and calibration offsets

# Run the dashboard
python app.py
```

Access the dashboard at `http://<your-pi-ip>:5000`

## Project Structure

```
PV/
├── app.py                  # Flask web application
├── config.py               # Centralized configuration
├── modbus_client.py        # Unified Modbus reading logic
├── database.py             # Database operations
├── modbus_worker.py        # Background telemetry worker
├── charts.py               # Plotly chart generators
├── importer.py             # Standalone telemetry importer
├── import-hourly.py        # Hourly cumulative data importer
├── migrate_pv_db.py        # One-time migration: REAL → INTEGER    columns
├── requirements.txt        # Python dependencies
├── pv.db                   # Telemetry database (auto-created)
├── pv_hourly.db            # Hourly cumulative database (auto-created)
├── pv_monitor.log          # Application log (auto-created, rotates at 5MB)
├── .env.example            # Environment variable template
├── static/
│   ├── app.js              # Frontend entry point
│   ├── style.css           # Dashboard styling
│   └── modules/
│       ├── dashboard.js    # Live dashboard logic
│       └── tabNavigation.js # Tab switching & chart loading
└── templates/
    └── index.html          # Main HTML template
```

## Configuration

All settings are read from environment variables (see `.env.example`).
You can set them in a `.env` file, export them in your shell, or pass them to Docker.

| Variable | Default | Description |
|---|---|---|
| `INVERTER_IP` | `192.168.1.100` | IP address of your FoxESS inverter |
| `MODBUS_PORT` | `502` | Modbus TCP port |
| `MODBUS_UNIT_ID` | `247` | Modbus device ID |
| `POLL_INTERVAL` | `1` | Data polling interval in seconds |
| `GRID_OUT_OFFSET` | `0` | Cumulative grid-export counter baseline (kWh) |
| `GRID_IN_OFFSET` | `0` | Cumulative grid-import counter baseline (kWh) |
| `PV_STRING_ORIENTATIONS` | `30/0` per string | Panel `tilt/azimuth` per PV string for the forecast (azimuth 0 = south, -90 = east) |

## Database Schema

### Telemetry (pv.db)
Stores real-time sensor readings as integers (all values are whole numbers with 1.0 scaling):
- `timestamp` (TEXT PRIMARY KEY)
- `battery_soc` (INTEGER) - Battery state of charge (%)
- `battery_power` (INTEGER) - Battery power (W, positive = discharge, negative = charge)
- `meter_power` (INTEGER) - Grid power (W, positive = export, negative = import)
- `load_combined_power` (INTEGER) - House load (W)
- `pv_input_power` (INTEGER) - PV generation (W)

### Hourly (pv_hourly.db)
Stores cumulative energy counters (scaled as integers, divide by 10 for kWh):
- `timestamp` (TEXT PRIMARY KEY)
- `pv_total_power` (INTEGER) - Total PV production
- `total_charging_capacity` (INTEGER) - Total battery charging
- `total_discharge_power` (INTEGER) - Total battery discharge
- `total_power_of_feeder_network` (INTEGER) - Total grid export
- `total_power_taken` (INTEGER) - Total grid import
- `total_power_load` (INTEGER) - Total house consumption

## Usage

### Main Dashboard
```bash
python app.py
```
Runs the web dashboard with background telemetry collection.

### Standalone Telemetry Logger
```bash
python importer.py
```
Continuously logs telemetry data without the web interface.

### Hourly Data Snapshot
```bash
python import-hourly.py
```
Takes a one-time snapshot of cumulative energy counters. Run via cron for hourly tracking:
```bash
0 * * * * cd /path/to/PV && python import-hourly.py
```

## Logging

Logs are written to `pv_monitor.log` with automatic rotation:
- Max file size: 5MB
- Backup files: 3
- Format: `YYYY-MM-DD HH:MM:SS - module - LEVEL - message`

## Notes

- Designed for internal network use (no authentication)
- Optimized for Raspberry Pi Zero 2
- Database values are stored as-is (no unit conversion on write)
- Hourly counters are multiplied by 10 before storage to preserve one decimal place as integers

## Modbus Register Reference

[Document](https://de.scribd.com/document/850567736/FoxESS-Modbus-Protocol-20240815-V1-05-02-00-1-2)
[German version](https://tippvomtibb.de/mediawiki/FOX_ESS_Photovoltaik-Anlage#MinimalMODBUS)

## License

MIT — use at your own risk.
