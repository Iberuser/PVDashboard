import time
import logging
from datetime import datetime
from pymodbus.client import ModbusTcpClient
from pymodbus.exceptions import ModbusException
from config import INVERTER, INVERTER_IP, PORT, TELEMETRY_COLUMNS, PV_STRINGS, DB_TELEMETRY, setup_logging
from database import init_telemetry_database, save_telemetry

setup_logging()
logger = logging.getLogger(__name__)

# when using the frontend on data generated with this script, match this to the poll interval setting for correct calculations
POLLING_INTERVAL = 3


def main():
    init_telemetry_database(DB_TELEMETRY, TELEMETRY_COLUMNS)
    logger.info(f"Connecting to {INVERTER_IP}:{PORT}...")
    
    while True:
        client = ModbusTcpClient(INVERTER_IP, port=PORT, timeout=3)
        
        if not client.connect():
            logger.warning("Connection failed. Retrying in 10 seconds...")
            time.sleep(10)
            continue
            
        logger.info("Successfully connected! Starting data collection...")
        
        try:
            INVERTER.prepare(client)
            while True:
                timestamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
                
                sensor_data = INVERTER.read_live(client)
                current_data = {"timestamp": timestamp, **sensor_data}
                
                pv_input_power = sum(sensor_data.get(k) or 0 for k in PV_STRINGS)
                soc = sensor_data.get('battery_soc', 0)
                meter_power = sensor_data.get("meter_power", 0)
                load_combined_power = sensor_data.get("load_combined_power", 0)
                battery_power = sensor_data.get('battery_power', 0)
                
                logger.info(f"SoC: {soc}% | Bat: {battery_power}W | PV: {pv_input_power}W | Load: {load_combined_power}W | Meter: {meter_power}W")
                
                save_telemetry(DB_TELEMETRY, current_data)
                
                time.sleep(POLLING_INTERVAL)
                
        except (ModbusException, IOError) as e:
            logger.warning(f"Connection interrupted: {e}")
        except KeyboardInterrupt:
            logger.info("Program stopped by user")
            break
        finally:
            client.close()
            logger.info("Connection closed. Reconnect mode active...")
            time.sleep(5)


if __name__ == "__main__":
    main()