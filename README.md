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

# Run the dashboard
python app.py
```

Open `http://<your-pi-ip>:5000`. On the first start the settings tab opens automatically and marks the required fields
(inverter IP and location). After saving, the app restarts and starts polling.

### Running as a systemd service

Restarts triggered from the settings tab exit the process and rely on systemd to start it again:

```ini
# /etc/systemd/system/pv-dashboard.service
[Unit]
Description=PV Monitoring Dashboard
After=network-online.target

[Service]
WorkingDirectory=/path/to/PV
ExecStart=/usr/bin/python3 app.py --port 5000
Restart=always
User=pi

[Install]
WantedBy=multi-user.target
```

Without systemd (e.g. started from a terminal) the app replaces its own process instead.

## Project Structure

```
PV/
├── app.py                  # Flask web application
├── config.py               # Paths, inverter profile and logging setup
├── settings.py             # Settings schema, validation and settings.json storage
├── modbus_client.py        # Unified Modbus reading logic
├── inverters/              # Inverter profiles: one file per inverter + shared base
├── tests/                  # Unit tests (python -m unittest discover -s tests)
├── database.py             # Database operations
├── modbus_worker.py        # Background polling (live + hourly)
├── charts.py               # Chart data retrieval
├── importer.py             # Standalone telemetry importer
├── import-hourly.py        # Hourly cumulative data importer
├── requirements.txt        # Python dependencies
├── static/                 # Frontend: app.js entry point, style.css, modules/ (one JS module per feature)
├── templates/              # HTML template
└── pv.db, pv_hourly.db, pv_monitor.log, settings.json   # Auto-created at runtime
```

## Configuration

All settings are edited in the settings tab and stored in `settings.json` (git-ignored). Only the HTTP port is set at
startup: `python app.py --port 8080`, or the `FLASK_PORT` environment variable (default `5000`).

| Section    | Settings                                                                                         | Applied       |
|------------|--------------------------------------------------------------------------------------------------|---------------|
| Inverter   | Type (`foxess_h3smart`, `fronius_gen24`), IP, Modbus port, unit ID, meter unit ID, poll interval | After restart |
| Battery    | Usable capacity (kWh), round-trip efficiency                                                     | Immediately   |
| Grid       | Export / import counter offsets (kWh), can be taken from the current counters                    | Immediately   |
| Location   | Latitude / longitude for the weather forecast                                                    | Immediately   |
| PV strings | Tilt / azimuth per string (azimuth 0 = south, -90 = east, 90 = west)                             | Immediately   |
| Tariffs    | Import price and feed-in tariff per kWh, in the currency of the configured currency symbol       | Immediately   |
| Language & Units | Language, number format, temperature / precipitation unit and currency symbol ("auto" follows the browser) | After reload |

Changes that need a restart show a "restart now" button. Changing the inverter type archives the current databases as
`pv_<old type>_<timestamp>.db` / `pv_hourly_<old type>_<timestamp>.db` and starts a new history.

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
