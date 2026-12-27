import os
import logging
from logging.handlers import RotatingFileHandler
from inverters import PROFILES, create_profile
import settings

BASE_DIR = os.path.dirname(os.path.abspath(__file__))

# Inverter settings and enabled PV strings are read once at startup; changing them requires a restart
# (see settings.SCHEMA "restart")
_startup_settings = settings.load()
STARTUP_INVERTER_SETTINGS = _startup_settings["inverter"]
INVERTER_TYPE = STARTUP_INVERTER_SETTINGS["type"]
INVERTER_IP = STARTUP_INVERTER_SETTINGS["ip"]
PORT = STARTUP_INVERTER_SETTINGS["port"] or settings.DEFAULT_MODBUS_PORT
INVERTER = create_profile(
    INVERTER_TYPE,
    STARTUP_INVERTER_SETTINGS["unit_id"],
    STARTUP_INVERTER_SETTINGS["meter_unit_id"],
    settings.enabled_string_keys(PROFILES[INVERTER_TYPE].AVAILABLE_STRING_KEYS,
                                 _startup_settings["pv"]["string_orientations"]),
)
POLL_INTERVAL = STARTUP_INVERTER_SETTINGS["poll_interval"]

DB_TELEMETRY = os.path.join(BASE_DIR, "pv.db")
DB_HOURLY = os.path.join(BASE_DIR, "pv_hourly.db")
LOG_FILE = os.path.join(BASE_DIR, "pv_monitor.log")

PV_STRINGS = INVERTER.STRING_KEYS
PV_SUM_SQL = "(" + " + ".join(f"COALESCE({k}, 0)" for k in PV_STRINGS) + ")"

DEFAULT_STRING_ORIENTATION = (30.0, 0.0)


def string_orientations(stored_orientations, available_keys=INVERTER.AVAILABLE_STRING_KEYS, string_keys=PV_STRINGS):
    """
    Returns the orientation of every running PV string (string_keys), taken from the stored orientations
    (list of {'tilt', 'azimuth', 'enabled'} in degrees, Open-Meteo convention: azimuth 0 = south,
    -90 = east, 90 = west), which are matched to available_keys by position.

    Returns a list of {'key', 'tilt', 'azimuth'} dicts with exactly one entry per string key.
    Special cases:
    - Strings without a stored entry get DEFAULT_STRING_ORIENTATION.
    - Stored entries of inputs that are not running are ignored.
    """
    orientations = []
    for string_key in string_keys:
        index = available_keys.index(string_key)
        tilt, azimuth = DEFAULT_STRING_ORIENTATION
        if index < len(stored_orientations):
            tilt = stored_orientations[index]["tilt"]
            azimuth = stored_orientations[index]["azimuth"]
        orientations.append({"key": string_key, "tilt": tilt, "azimuth": azimuth})
    return orientations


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