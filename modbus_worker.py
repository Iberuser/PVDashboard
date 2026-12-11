import os
import glob
import time
import logging
from collections import deque
from datetime import datetime, timedelta
from pymodbus.client import ModbusTcpClient
from pymodbus.exceptions import ModbusException
from config import (
    INVERTER, INVERTER_IP, PORT, POLL_INTERVAL,
    PV_STRINGS, DB_TELEMETRY, DB_HOURLY, LOG_FILE
)
from database import save_telemetry, aggregate_old_telemetry

logger = logging.getLogger(__name__)

SNAPSHOT_LINES = 200
SNAPSHOT_KEEP = 20
MAX_FAILED_SAMPLES = 5


def snapshot_log(reason: str):
    """Save the tail of the current log file to a timestamped backup for post-mortem analysis."""
    try:
        if os.path.exists(LOG_FILE):
            ts = datetime.now().strftime("%Y%m%d_%H%M%S")
            dest = f"{LOG_FILE}.{ts}.{reason}"
            with open(LOG_FILE, "r", encoding="utf-8", errors="replace") as src:
                tail = deque(src, maxlen=SNAPSHOT_LINES)
            with open(dest, "w", encoding="utf-8") as out:
                out.writelines(tail)
            for old in sorted(glob.glob(f"{LOG_FILE}.*_*.*"))[:-SNAPSHOT_KEEP]:
                os.remove(old)
            logger.info(f"Log snapshot saved to {dest}")
    except Exception as e:
        logger.error(f"Failed to snapshot log: {e}")


latest_data = {
    "timestamp": "--:--:--",
    "battery_soc": 0,
    "battery_power": 0,
    "meter_power": 0,
    "load_combined_power": 0,
    "pv_input_power": 0,
    "connected": False
}


def poll_modbus_loop():
    """
    Endless background loop: polls live values from the inverter every POLL_INTERVAL seconds,
    publishes them in `latest_data` (for /api/live) and stores them in the telemetry database.

    Special cases:
    - Calls INVERTER.prepare() once per connection (e.g. SunSpec discovery).
    - Samples with any failed value are skipped entirely (not stored, latest_data unchanged);
      after MAX_FAILED_SAMPLES consecutive failures it reconnects.
    - Connection errors and unexpected exceptions close the client, set connected=False,
      write a log snapshot and reconnect.
    - If connecting fails, retries every 3 seconds.
    """
    global latest_data
    logger.info(f"Starting Modbus polling loop for {INVERTER_IP}:{PORT} ({type(INVERTER).__name__})")
    
    while True:
        client = ModbusTcpClient(INVERTER_IP, port=PORT, timeout=2, retries=1)
        if client.connect():
            logger.info("Successfully connected to inverter")
            failed_samples = 0
            prepared = False
            while True:
                try:
                    if not prepared:
                        INVERTER.prepare(client)
                        prepared = True
                    timestamp_full = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
                    timestamp_short = datetime.now().strftime("%H:%M:%S")
                    
                    sensor_data = INVERTER.read_live(client)
                    
                    failed = [k for k, v in sensor_data.items() if v is None]
                    if failed:
                        logger.warning(f"Skipping sample, failed reads: {', '.join(failed)}")
                        failed_samples += 1
                        if failed_samples >= MAX_FAILED_SAMPLES:
                            logger.warning(f"{failed_samples} consecutive failed samples, reconnecting")
                            snapshot_log("failed_samples")
                            latest_data["connected"] = False
                            break
                        time.sleep(POLL_INTERVAL)
                        continue
                    failed_samples = 0
                    
                    latest_data = {
                        "timestamp": timestamp_short,
                        "connected": True,
                        **sensor_data,
                        "pv_input_power": sum(sensor_data[k] for k in PV_STRINGS)
                    }
                    
                    db_data = {
                        "timestamp": timestamp_full,
                        **sensor_data
                    }
                    save_telemetry(DB_TELEMETRY, db_data)
                    
                    time.sleep(POLL_INTERVAL)
                except (ModbusException, IOError, OSError, ConnectionError) as e:
                    logger.warning(f"Connection interrupted: {e}")
                    snapshot_log("broken_pipe")
                    latest_data["connected"] = False
                    break
                except Exception as e:
                    logger.error(f"Unexpected error in polling loop: {e}")
                    snapshot_log("unexpected")
                    latest_data["connected"] = False
                    break
            client.close()
            logger.info("Connection closed, attempting reconnect...")
        else:
            logger.warning("Failed to connect to inverter, retrying in 3 seconds...")
            latest_data["connected"] = False
            time.sleep(3)


def _seconds_until_next_hour():
    """Returns seconds remaining until the next full hour."""
    now = datetime.now()
    next_hour = now.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)
    return (next_hour - now).total_seconds()


def poll_hourly_loop():
    """
    Background thread that reads cumulative energy counters at every full hour
    and saves them to the hourly database.
    """
    logger.info("Starting hourly data collection loop")
    
    while True:
        wait = _seconds_until_next_hour()
        logger.info(f"Hourly collection: sleeping {wait:.0f}s until next full hour")
        time.sleep(wait)
        
        try:
            client = ModbusTcpClient(INVERTER_IP, port=PORT, timeout=3)
            if client.connect():
                timestamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
                
                try:
                    INVERTER.prepare(client)
                    counters = INVERTER.read_counters(client)
                finally:
                    client.close()
                
                failed = [k for k, v in counters.items() if v is None]
                if failed:
                    logger.warning(f"Hourly snapshot skipped, failed reads: {', '.join(failed)}")
                else:
                    # Counters are integers in 0.1 kWh (see InverterProfile.read_counters)
                    db_data = {"timestamp": timestamp, **counters}
                    save_telemetry(DB_HOURLY, db_data)
                    
                    logger.info(f"Hourly snapshot saved: {', '.join(f'{k}={v/10:.1f} kWh' for k, v in counters.items())}")
            else:
                logger.warning("Hourly collection: failed to connect to inverter")
        except Exception as e:
            logger.error(f"Error in hourly collection: {e}")

        # Aggregate old telemetry data to 1-minute resolution
        try:
            aggregate_old_telemetry(DB_TELEMETRY)
        except Exception as e:
            logger.error(f"Error in telemetry aggregation: {e}")
