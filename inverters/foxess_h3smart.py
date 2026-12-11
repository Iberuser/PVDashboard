from modbus_client import read_all_registers
from inverters.base import InverterProfile, LIVE_BASE_KEYS

# Register format: name -> (address, scale, signed, size in bits)
STRING_REGISTERS = {
    "pv1_power": (39279, 1.0, True, 32),
    "pv2_power": (39281, 1.0, True, 32),
}

LIVE_REGISTERS = {
    "battery_soc": (37612, 1.0, False, 16),
    "battery_power": (39237, 1.0, True, 32),
    "meter_power": (39168, 1.0, True, 32),
    "load_combined_power": (39225, 1.0, True, 32),
    **STRING_REGISTERS,
}

# The counter registers have a resolution of 0.01 kWh. Scaling by 0.1 and truncating to int
# yields the storage format of the hourly database: integers in 0.1 kWh.
COUNTER_REGISTERS = {
    "pv_total_power": (39601, 0.1, False, 32),
    "total_charging_capacity": (39605, 0.1, False, 32),
    "total_discharge_power": (39609, 0.1, False, 32),
    "total_power_of_feeder_network": (39613, 0.1, False, 32),
    "total_power_taken": (39617, 0.1, False, 32),
    "total_power_output": (39621, 0.1, False, 32),
    "total_power_enter": (39625, 0.1, False, 32),
    "total_power_load": (39629, 0.1, False, 32),
}

assert tuple(LIVE_REGISTERS) == LIVE_BASE_KEYS + tuple(STRING_REGISTERS)


class FoxessH3Smart(InverterProfile):
    """FoxESS H3 Smart (new 39xxx holding register map), single Modbus unit id."""

    DEFAULT_UNIT_ID = 247
    STRING_KEYS = tuple(STRING_REGISTERS)
    HOURLY_KEYS = tuple(COUNTER_REGISTERS)

    def read_live(self, client) -> dict:
        return read_all_registers(client, LIVE_REGISTERS, self.unit_id)

    def read_counters(self, client) -> dict:
        """
        Reads all lifetime counters and converts them to integers in 0.1 kWh.
        Values after the first failed read are None (read_all_registers stops early).
        """
        values = read_all_registers(client, COUNTER_REGISTERS, self.unit_id)
        return {name: None if value is None else int(value) for name, value in values.items()}
