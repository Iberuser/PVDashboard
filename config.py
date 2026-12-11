import os
import logging
from logging.handlers import RotatingFileHandler
from dotenv import load_dotenv
from inverters import create_profile

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
load_dotenv(os.path.join(BASE_DIR, ".env"))


def optional_int_env(name):
    """Returns the environment variable `name` as int, or None if it is unset or empty."""
    value = os.environ.get(name, '').strip()
    return int(value) if value else None


INVERTER_TYPE = os.environ.get('INVERTER_TYPE', 'foxess_h3smart')
INVERTER_IP = os.environ.get('INVERTER_IP', '192.168.1.100')
PORT = int(os.environ.get('MODBUS_PORT', '502'))
INVERTER = create_profile(INVERTER_TYPE, optional_int_env('MODBUS_UNIT_ID'), optional_int_env('MODBUS_METER_UNIT_ID'))
POLL_INTERVAL = int(os.environ.get('POLL_INTERVAL', '1'))
FLASK_PORT = int(os.environ.get('FLASK_PORT', '5000'))

GRID_OUT_OFFSET = float(os.environ.get('GRID_OUT_OFFSET', '0'))
GRID_IN_OFFSET = float(os.environ.get('GRID_IN_OFFSET', '0'))
BATTERY_CAPACITY_KWH = float(os.environ.get('BATTERY_CAPACITY_KWH', '0'))
BATTERY_ROUNDTRIP_EFFICIENCY = float(os.environ.get('BATTERY_ROUNDTRIP_EFFICIENCY', '1.0'))
WEATHER_LAT = float(os.environ.get('WEATHER_LAT', '50.0000'))
WEATHER_LON = float(os.environ.get('WEATHER_LON', '7.000'))

DB_TELEMETRY = os.path.join(BASE_DIR, "pv.db")
DB_HOURLY = os.path.join(BASE_DIR, "pv_hourly.db")
LOG_FILE = os.path.join(BASE_DIR, "pv_monitor.log")

PV_STRINGS = INVERTER.STRING_KEYS
PV_SUM_SQL = "(" + " + ".join(f"COALESCE({k}, 0)" for k in PV_STRINGS) + ")"

DEFAULT_STRING_ORIENTATION = (30.0, 0.0)


def parse_string_orientations(raw_value, string_keys):
    """
    Parses PV string orientations from a "tilt/azimuth,tilt/azimuth" string (degrees, Open-Meteo convention:
    azimuth 0 = south, -90 = east, 90 = west), one entry per PV string in the order of string_keys.

    Returns a list of {'key', 'tilt', 'azimuth'} dicts with one entry per string key.
    Special cases:
    - Missing or malformed entries fall back to DEFAULT_STRING_ORIENTATION (a warning is logged).
    - Surplus entries beyond the number of strings are ignored.
    """
    entries = [entry.strip() for entry in (raw_value or "").split(",") if entry.strip()]
    orientations = []

    for index, string_key in enumerate(string_keys):
        tilt, azimuth = DEFAULT_STRING_ORIENTATION

        if index < len(entries):
            try:
                tilt_text, azimuth_text = entries[index].split("/")
                tilt, azimuth = float(tilt_text), float(azimuth_text)
            except ValueError:
                logging.getLogger(__name__).warning(
                    f"Invalid PV_STRING_ORIENTATIONS entry '{entries[index]}', using default {DEFAULT_STRING_ORIENTATION}"
                )

        orientations.append({"key": string_key, "tilt": tilt, "azimuth": azimuth})

    return orientations


PV_STRING_ORIENTATIONS = parse_string_orientations(os.environ.get('PV_STRING_ORIENTATIONS'), list(PV_STRINGS))

TELEMETRY_COLUMNS = INVERTER.live_keys
HOURLY_COLUMNS = INVERTER.HOURLY_KEYS


def setup_logging(log_level=logging.INFO):
    """
    Configures logging to both file and console.
    Log file rotates at 5MB, keeps 3 backup files.
    """
    logger = logging.getLogger()
    logger.setLevel(log_level)
    
    if logger.handlers:
        return
    
    formatter = logging.Formatter(
        '%(asctime)s - %(name)s - %(levelname)s - %(message)s',
        datefmt='%Y-%m-%d %H:%M:%S'
    )
    
    file_handler = RotatingFileHandler(
        LOG_FILE,
        maxBytes=5*1024*1024,
        backupCount=3,
        encoding='utf-8'
    )
    file_handler.setLevel(log_level)
    file_handler.setFormatter(formatter)
    
    console_handler = logging.StreamHandler()
    console_handler.setLevel(logging.INFO)
    console_handler.setFormatter(formatter)
    
    logger.addHandler(file_handler)
    logger.addHandler(console_handler)