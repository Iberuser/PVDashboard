from modbus_client import read_all_registers
from inverters.base import InverterProfile, LIVE_BASE_KEYS

# Register format: name -> (address, scale, signed, size in bits)
STRING_REGISTERS = {
    "pv1_power": (39279, 1.0, True, 32),
    "pv2_power": (39281, 1.0, True, 32),
    "pv3_power": (39283, 1.0, True, 32),
    "pv4_power": (39285, 1.0, True, 32),
}

BASE_LIVE_REGISTERS = {
    "battery_soc": (37612, 1.0, False, 16),
    "battery_power": (39237, 1.0, True, 32),
    "meter_power": (39168, 1.0, True, 32),
    "load_combined_power": (39225, 1.0, True, 32),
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

assert tuple(BASE_LIVE_REGISTERS) == LIVE_BASE_KEYS

MAX_BATTERY_SOC = 100


class FoxessH3Smart(InverterProfile):
    """FoxESS H3 Smart (new 39xxx holding register map), single Modbus unit id, up to 4 PV inputs."""

    DISPLAY_NAME = "FoxESS H3 Smart"
    DEFAULT_UNIT_ID = 247
    AVAILABLE_STRING_KEYS = tuple(STRING_REGISTERS)
    HOURLY_KEYS = tuple(COUNTER_REGISTERS)

    def __init__(self, unit_id: int = None, meter_unit_id: int = None, enabled_strings=None):
        super().__init__(unit_id, meter_unit_id, enabled_strings)
        # Only enabled inputs are polled
        self.live_registers = {
            **BASE_LIVE_REGISTERS,
            **{key: STRING_REGISTERS[key] for key in self.STRING_KEYS},
        }

    @classmethod
    def detect(cls, client):
        """Matches if the default unit id answers all base live registers with a plausible state of charge."""
        values = read_all_registers(client, BASE_LIVE_REGISTERS, cls.DEFAULT_UNIT_ID)
        if any(value is None for value in values.values()):
            return None
        if not 0 <= values["battery_soc"] <= MAX_BATTERY_SOC:
            return None
        return {"unit_id": cls.DEFAULT_UNIT_ID, "meter_unit_id": None}

    def read_live(self, client) -> dict:
        return read_all_registers(client, self.live_registers, self.unit_id)

    def read_counters(self, client) -> dict:
        """
        Reads all lifetime counters and converts them to integers in 0.1 kWh.
        Values after the first failed read are None (read_all_registers stops early).
        """
        values = read_all_registers(client, COUNTER_REGISTERS, self.unit_id)
        return {name: None if value is None else int(value) for name, value in values.items()}
