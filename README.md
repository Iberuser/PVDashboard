# PV Monitoring Dashboard

Real-time solar inverter monitoring system via Modbus TCP. Supports various inverters.

## Features

- **Real-time monitoring** - Live data from solar inverter (PV power, battery SoC, grid power, load)
- **Hourly statistics** - Cumulative energy data (kWh) with bar charts
- **Database persistence** - SQLite storage for all telemetry data
- **Logging & Resilience** - Rotating log files for debugging and monitoring and automatic Modbus reconnection handling
- **Web dashboard** - Clean, dark-themed UI with tabbed interface
- **Historical charts** - Telemetry visualization with Plotly (scatter/line charts)
- **Production Forecast** - Based on historic data and weather forecasts

<img width="990" height="684" alt="Screenshot 2026-12-11 143134" src="https://github.com/user-attachments/assets/33bb18e1-8c5a-4bb3-a7ad-2ffc1a5782e4" />

## Limitations

- Supports only 2 inverters at the moment (see Inverter Profiles below). However, new profiles can be added in a modular
  way.
- Requires direct access to the inverters TCP Modbus interface.
- Uses "DWD ICON SEAMLESS" as weather model. Works globally but may be inaccurate.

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
├── inverters/              # Inverter profiles: one file per inverter + shared base
├── tests/                  # Unit tests (python -m unittest discover -s tests)
├── database.py             # Database operations
├── modbus_worker.py        # Background polling (live + hourly)
├── charts.py               # Chart data retrieval
├── importer.py             # Standalone telemetry importer
├── import-hourly.py        # Hourly cumulative data importer
├── requirements.txt        # Python dependencies
├── .env.example            # Environment variable template
├── static/                 # Frontend: app.js entry point, style.css, modules/ (one JS module per feature)
├── templates/              # HTML template
└── pv.db, pv_hourly.db, pv_monitor.log   # Auto-created at runtime
```

## Configuration

All settings are read from environment variables (see `.env.example`). You can set them in a `.env` file, export them in
your shell, or pass them to Docker.

| Variable                 | Default           | Description                                                                         |
|--------------------------|-------------------|-------------------------------------------------------------------------------------|
| `INVERTER_TYPE`          | `foxess_h3smart`  | Inverter profile, currently `foxess_h3smart` or `fronius_gen24` (not tested yet)    |
| `INVERTER_IP`            | `192.168.1.100`   | IP address of your inverter                                                         |
| `MODBUS_PORT`            | `502`             | Modbus TCP port                                                                     |
| `MODBUS_UNIT_ID`         | profile default   | Modbus device ID (FoxESS: `247`, Fronius: `1`)                                      |
| `MODBUS_METER_UNIT_ID`   | `200`             | Smart Meter device ID (Fronius only)                                                |
| `POLL_INTERVAL`          | `1`               | Data polling interval in seconds                                                    |
| `LANGUAGE`               | `en`              | UI language (`en`, `de`)                                                            |
| `GRID_OUT_OFFSET`        | `0`               | Cumulative grid-export counter baseline (kWh)                                       |
| `GRID_IN_OFFSET`         | `0`               | Cumulative grid-import counter baseline (kWh)                                       |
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
- Optimized and tested on a Raspberry Pi Zero 2
- Database values are stored as-is (no unit conversion on write)
- Hourly counters are stored as integers in 0.1 kWh (e.g. `40549` = 4054.9 kWh); each profile converts its native unit

## Inverter Profiles

- **FoxESS H3 Smart**: holding registers 37xxx/39xxx, unit id 247.
  Links: [A Foxess documentation](https://de.scribd.com/document/850567736/FoxESS-Modbus-Protocol-20240815-V1-05-02-00-1-2), [Another Register Map](https://tippvomtibb.de/mediawiki/FOX_ESS_Photovoltaik-Anlage#MinimalMODBUS)
- **Fronius Gen24 (not tested yet)**: SunSpec over Modbus TCP. In the inverter web UI (Kommunikation → Modbus) enable
  "Modbus Server über TCP" (port 502), set the SunSpec model type to **float** and the meter address to 200, and leave
  inverter control disabled. A battery is required (model 160 with four modules). Model addresses are discovered on
  connect, with the standard float layout as fallback. House load and the lifetime load counter are derived (PV +
  battery − grid) and include inverter losses. The FoxESS-only counters
  `total_power_output` and `total_power_enter` are not recorded.
  Links: [Register Map](https://industrialmonitordirect.com/de/blogs/knowledgebase/fronius-gen24-modbus-tcp-battery-control-register-map-and-setup#section-2)
- ***Submissions for new inverter models are welcome***

## License

MIT — use at your own risk.
