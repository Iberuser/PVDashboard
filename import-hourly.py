import time
import logging
from datetime import datetime
from pymodbus.client import ModbusTcpClient
from pymodbus.exceptions import ModbusException
from config import INVERTER, INVERTER_IP, PORT, HOURLY_COLUMNS, DB_HOURLY, setup_logging
from database import init_hourly_database, save_telemetry

setup_logging()
logger = logging.getLogger(__name__)


def main():
    init_hourly_database(DB_HOURLY, HOURLY_COLUMNS)
    
    logger.info(f"Connecting to {INVERTER_IP}:{PORT}...")
    client = ModbusTcpClient(INVERTER_IP, port=PORT, timeout=3)
    if not client.connect():
        logger.error("Connection failed.")
        return

    logger.info("Successfully connected! Reading cumulative values...")
    timestamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    
    INVERTER.prepare(client)
    counters = INVERTER.read_counters(client)
    
    # Counters are integers in 0.1 kWh; failed reads are stored as 0
    scaled_data = {name: value if value is not None else 0 for name, value in counters.items()}
    
    current_data = {"timestamp": timestamp, **scaled_data}
    save_telemetry(DB_HOURLY, current_data)

    for name, val in scaled_data.items():
        logger.info(f"{name}: {val/10:,.1f} kWh")

    client.close()
    logger.info("Connection closed.")

if __name__ == "__main__":
    main()
