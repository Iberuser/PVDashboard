import time
import logging
from datetime import datetime
from pymodbus.client import ModbusTcpClient
from pymodbus.exceptions import ModbusException
from config import INVERTER_IP, PORT, UNIT_ID, HOURLY_REGISTERS, DB_HOURLY, setup_logging
from modbus_client import read_all_registers
from database import init_hourly_database, save_telemetry

setup_logging()
logger = logging.getLogger(__name__)


def main():
    init_hourly_database(DB_HOURLY, HOURLY_REGISTERS)
    
    logger.info(f"Connecting to {INVERTER_IP}:{PORT}...")
    client = ModbusTcpClient(INVERTER_IP, port=PORT, timeout=3)
    if not client.connect():
        logger.error("Connection failed.")
        return

    logger.info("Successfully connected! Reading cumulative values...")
    timestamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    
    sensor_data = read_all_registers(client, HOURLY_REGISTERS, UNIT_ID)
    
    scaled_data = {}
    for name, value in sensor_data.items():
        scaled_data[name] = int(value) if value is not None else 0 # scale by 10 for integer storage
    
    current_data = {"timestamp": timestamp, **scaled_data}
    save_telemetry(DB_HOURLY, current_data)

    for name, val in scaled_data.items():
        logger.info(f"{name}: {val/10:,.1f} kWh")

    client.close()
    logger.info("Connection closed.")

if __name__ == "__main__":
    main()
