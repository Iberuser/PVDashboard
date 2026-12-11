import math
import struct

# Telemetry fields every profile must deliver from read_live(), in addition to its STRING_KEYS.
# Sign convention (taken from the FoxESS H3 Smart, which the frontend is built around):
# - battery_power: positive = discharging, negative = charging (W)
# - meter_power: positive = export to grid, negative = import from grid (W)
# - load_combined_power: house consumption (W)
LIVE_BASE_KEYS = ("battery_soc", "battery_power", "meter_power", "load_combined_power")

# Hourly lifetime counters every profile must deliver from read_counters(), as integers in 0.1 kWh.
# app.py and charts.py query these columns by name.
REQUIRED_HOURLY_KEYS = (
    "pv_total_power",
    "total_charging_capacity",
    "total_discharge_power",
    "total_power_of_feeder_network",
    "total_power_taken",
    "total_power_load",
)

SUNSPEC_UINT16_NOT_IMPLEMENTED = 0xFFFF
SUNSPEC_INT16_NOT_IMPLEMENTED = 0x8000
SUNSPEC_UINT32_NOT_IMPLEMENTED = 0xFFFFFFFF


def to_int16(raw_value: int) -> int:
    """Interprets a raw 16-bit register as a two's complement signed integer."""
    return raw_value - 0x10000 if raw_value >= 0x8000 else raw_value


def to_uint32(high_word: int, low_word: int) -> int:
    """Combines two 16-bit registers (high word first) into an unsigned 32-bit integer."""
    return (high_word << 16) | low_word


def to_float32(high_word: int, low_word: int):
    """
    Combines two 16-bit registers (high word first, big-endian) into an IEEE 754 float.

    Returns None for NaN, which SunSpec devices use for "value not available".
    """
    value = struct.unpack(">f", struct.pack(">HH", high_word, low_word))[0]
    return None if math.isnan(value) else value


def apply_sunspec_scale(raw_value: int, scale_factor_raw: int):
    """
    Applies a SunSpec scale factor: raw_value * 10 ** scale_factor.

    `scale_factor_raw` is the raw (unsigned) register content of the sunssf register.
    Returns None if the scale factor is marked as not implemented (0x8000).
    """
    if scale_factor_raw == SUNSPEC_INT16_NOT_IMPLEMENTED:
        return None
    return raw_value * 10 ** to_int16(scale_factor_raw)


class InverterProfile:
    """
    Base class for one inverter family. A profile hides all vendor specifics (register map,
    decoding, unit ids, signs, units) and delivers normalized values to the rest of the app.

    Subclasses must set STRING_KEYS and HOURLY_KEYS and implement read_live() and read_counters().
    """

    DEFAULT_UNIT_ID = 1
    STRING_KEYS = ()
    HOURLY_KEYS = REQUIRED_HOURLY_KEYS

    def __init__(self, unit_id: int = None, meter_unit_id: int = None):
        self.unit_id = self.DEFAULT_UNIT_ID if unit_id is None else unit_id
        self.meter_unit_id = meter_unit_id

    @property
    def live_keys(self) -> tuple:
        """All telemetry columns produced by read_live(): the base keys plus one key per PV string."""
        return LIVE_BASE_KEYS + tuple(self.STRING_KEYS)

    def prepare(self, client) -> None:
        """Hook called after every successful connect, e.g. for register discovery. Default: no-op."""

    def read_live(self, client) -> dict:
        """
        Reads one live sample. Returns a dict with all live_keys; failed values are None.
        Connection errors propagate so the caller can reconnect.
        """
        raise NotImplementedError

    def read_counters(self, client) -> dict:
        """
        Reads the lifetime energy counters. Returns a dict with all HOURLY_KEYS as integers in 0.1 kWh;
        failed values are None. Connection errors propagate so the caller can reconnect.
        """
        raise NotImplementedError
