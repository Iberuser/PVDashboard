import logging
from pymodbus.client import ModbusTcpClient
from pymodbus.exceptions import ModbusException

logger = logging.getLogger(__name__)


def read_register_block(client: ModbusTcpClient, address: int, count: int, unit_id: int) -> list:
    """
    Reads `count` consecutive raw 16-bit holding registers starting at `address`.

    Returns the list of raw register values, or None if the device answers with an error
    or a Modbus exception occurs.
    Special cases:
    - Connection errors (OSError, ConnectionError) are re-raised so the caller can reconnect.
    - A response with fewer registers than requested raises ConnectionError, because the
      TCP stream is then out of sync with the request.
    - Supports both pymodbus keyword variants for the unit id (`device_id` and `slave`).
    """
    try:
        try:
            response = client.read_holding_registers(address=address, count=count, device_id=unit_id)
        except TypeError:
            response = client.read_holding_registers(address=address, count=count, slave=unit_id)

        if response is None or response.isError():
            logger.warning(f"Error reading register {address}: {response}")
            return None

        if len(response.registers) < count:
            raise ConnectionError(f"short response ({len(response.registers)}/{count} registers), connection out of sync")

        return list(response.registers[:count])

    except ModbusException as e:
        logger.error(f"Modbus exception reading register {address}: {e}")
        return None
    except (OSError, ConnectionError) as e:
        logger.error(f"Connection error reading register {address}: {e}")
        raise
    except Exception as e:
        logger.error(f"Unexpected error reading register {address}: {e}")
        return None


def read_modbus_value(client: ModbusTcpClient, address: int, scale: float, signed: bool, size: int, unit_id: int) -> float:
    """
    Reads a 16-bit or 32-bit Holding Register from Modbus device.
    
    Args:
        client: ModbusTcpClient instance
        address: Register address
        scale: Scaling factor to apply to raw value
        signed: Whether to interpret as signed integer
        size: Bit size (16 or 32)
        unit_id: Modbus unit/device ID
        
    Returns:
        Scaled float value, or None on error
    """
    count = 1 if size == 16 else 2
    registers = read_register_block(client, address, count, unit_id)
    if registers is None:
        return None

    if size == 16:
        raw_value = registers[0]
        if signed and raw_value > 32767:
            raw_value -= 65536
    else:
        high_word = registers[0]
        low_word = registers[1]
        raw_value = (high_word << 16) | low_word
        if signed and raw_value > 2147483647:
            raw_value -= 4294967296

    scaled = raw_value * scale
    return int(scaled) if scale == 1.0 else round(scaled, 2)


def read_all_registers(client: ModbusTcpClient, registers: dict, unit_id: int) -> dict:
    """
    Reads all configured registers and returns a dictionary of values.
    
    Args:
        client: ModbusTcpClient instance
        registers: Dictionary of register configurations {name: (address, scale, signed, size)}
        unit_id: Modbus unit/device ID
        
    Returns:
        Dictionary with register names as keys and values
    """
    data = dict.fromkeys(registers)
    for name, (address, scale, signed, size) in registers.items():
        value = read_modbus_value(client, address, scale, signed, size, unit_id)
        if value is None:
            break
        data[name] = value
    return data
