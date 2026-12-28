import logging
import struct
from modbus_client import read_register_block
from inverters.base import (
    InverterProfile,
    to_uint32,
    to_float32,
    apply_sunspec_scale,
    SUNSPEC_UINT16_NOT_IMPLEMENTED,
    SUNSPEC_UINT32_NOT_IMPLEMENTED,
)

logger = logging.getLogger(__name__)

SUNSPEC_BASE_ADDRESS = 40000
SUNSPEC_MARKER = [0x5375, 0x6E53]  # "SunS"
SUNSPEC_END_MODEL_ID = 0xFFFF
SUNSPEC_MAX_MODELS = 50

COMMON_MODEL_ID = 1
MPPT_MODEL_ID = 160
STORAGE_MODEL_ID = 124
METER_FLOAT_MODEL_ID = 213
METER_INT_SF_MODEL_ID = 203

# Default model header addresses (0-based, pointing at the model id register) for a Gen24 with
# "float" SunSpec mode, battery and Smart Meter. prepare() replaces them with discovered addresses.
DEFAULT_INVERTER_MODEL_ADDRESSES = {MPPT_MODEL_ID: 40263, STORAGE_MODEL_ID: 40353}
DEFAULT_METER_MODEL_ADDRESSES = {METER_FLOAT_MODEL_ID: 40069}

# Model 1 (common): the manufacturer is the first string of the data block (16 registers, ASCII)
COMMON_MANUFACTURER_LENGTH = 16
FRONIUS_MANUFACTURER = "fronius"

# Fronius assigns 200 to the first Smart Meter and counts up for further meters
METER_UNIT_ID_CANDIDATES = (200, 201, 202, 203)
METER_MODEL_IDS = {METER_FLOAT_MODEL_ID, METER_INT_SF_MODEL_ID}

# Model 160 (multiple MPPT, always int + scale factor). Offsets are relative to the data start.
# Gen24 module order: 1 = PV string 1, 2 = PV string 2, 3 = battery charge, 4 = battery discharge.
MPPT_DCW_SF_OFFSET = 2
MPPT_DCWH_SF_OFFSET = 3
MPPT_MODULE_COUNT_OFFSET = 6
MPPT_HEADER_LENGTH = 8
MPPT_MODULE_LENGTH = 20
MPPT_MODULE_DCW_OFFSET = 11
MPPT_MODULE_DCWH_OFFSET = 12
MPPT_REQUIRED_MODULES = 4
MPPT_READ_LENGTH = MPPT_HEADER_LENGTH + MPPT_REQUIRED_MODULES * MPPT_MODULE_LENGTH

# Model 124 (storage, int + scale factor)
STORAGE_SOC_OFFSET = 6
STORAGE_SOC_SF_OFFSET = 20
STORAGE_READ_LENGTH = 21

# Model 213 (three-phase wye meter, float32)
METER_POWER_OFFSET = 26
METER_EXPORT_WH_OFFSET = 58
METER_IMPORT_WH_OFFSET = 66
METER_READ_LENGTH = 68

# SunSpec meters report positive power for import; the app expects positive values for export.
METER_EXPORT_SIGN = -1

WH_PER_STORAGE_UNIT = 100  # hourly database stores integers in 0.1 kWh


def decode_mppt_modules(data: list):
    """
    Decodes the first four modules of a model 160 data block into (power_w, energy_wh) tuples.

    Returns None if the inverter reports fewer than four modules (no battery connected).
    Special cases:
    - Power marked as not implemented (0xFFFF) or with an unusable scale factor counts as 0 W,
      because the Gen24 reports this while it sleeps at night.
    - Energy marked as not implemented (0xFFFFFFFF) or with an unusable scale factor is None.
    """
    if data[MPPT_MODULE_COUNT_OFFSET] < MPPT_REQUIRED_MODULES:
        return None

    power_scale_factor = data[MPPT_DCW_SF_OFFSET]
    energy_scale_factor = data[MPPT_DCWH_SF_OFFSET]
    modules = []

    for module_index in range(MPPT_REQUIRED_MODULES):
        module_start = MPPT_HEADER_LENGTH + module_index * MPPT_MODULE_LENGTH
        raw_power = data[module_start + MPPT_MODULE_DCW_OFFSET]
        raw_energy = to_uint32(data[module_start + MPPT_MODULE_DCWH_OFFSET], data[module_start + MPPT_MODULE_DCWH_OFFSET + 1])

        power = None
        if raw_power != SUNSPEC_UINT16_NOT_IMPLEMENTED:
            power = apply_sunspec_scale(raw_power, power_scale_factor)

        energy = None
        if raw_energy != SUNSPEC_UINT32_NOT_IMPLEMENTED:
            energy = apply_sunspec_scale(raw_energy, energy_scale_factor)

        modules.append((power or 0.0, energy))

    return modules


def decode_storage_soc(data: list):
    """Decodes the state of charge (%) from a model 124 data block. Returns None if not implemented."""
    raw_soc = data[STORAGE_SOC_OFFSET]
    if raw_soc == SUNSPEC_UINT16_NOT_IMPLEMENTED:
        return None
    return apply_sunspec_scale(raw_soc, data[STORAGE_SOC_SF_OFFSET])


def decode_meter(data: list) -> tuple:
    """
    Decodes a model 213 data block into (power_w, export_wh, import_wh).
    power_w uses the SunSpec convention (positive = import). NaN values are returned as None.
    """
    def read_float(offset):
        return to_float32(data[offset], data[offset + 1])

    return read_float(METER_POWER_OFFSET), read_float(METER_EXPORT_WH_OFFSET), read_float(METER_IMPORT_WH_OFFSET)


def build_live_sample(modules, soc, meter_import_power) -> dict:
    """
    Combines decoded model values into the app's live fields and sign convention.

    Returns a dict with all live keys; fields depending on missing inputs are None.
    load_combined_power is derived as PV + battery - meter (export positive), so it includes
    inverter conversion losses (DC values on the PV and battery side).
    """
    sample = dict.fromkeys(("battery_soc", "battery_power", "meter_power", "load_combined_power", "pv1_power", "pv2_power"))
    sample["battery_soc"] = None if soc is None else round(soc)

    if modules is not None:
        (pv1_power, _), (pv2_power, _), (charge_power, _), (discharge_power, _) = modules
        sample["pv1_power"] = round(pv1_power)
        sample["pv2_power"] = round(pv2_power)
        sample["battery_power"] = round(discharge_power - charge_power)

    if meter_import_power is not None:
        sample["meter_power"] = round(METER_EXPORT_SIGN * meter_import_power)

    if modules is not None and meter_import_power is not None:
        sample["load_combined_power"] = sample["pv1_power"] + sample["pv2_power"] + sample["battery_power"] - sample["meter_power"]

    return sample


def build_counters(modules, meter_export_wh, meter_import_wh) -> dict:
    """
    Combines decoded lifetime energies (Wh) into the hourly counter fields (integers in 0.1 kWh).

    Returns a dict with all REQUIRED_HOURLY_KEYS; fields depending on missing inputs are None.
    total_power_load is derived as PV + discharge - charge + import - export (clamped to >= 0).
    It uses DC-side energies, so it slightly overestimates the consumption by the inverter losses.
    """
    def to_storage_unit(energy_wh):
        return None if energy_wh is None else int(energy_wh // WH_PER_STORAGE_UNIT)

    pv_wh = charge_wh = discharge_wh = None
    if modules is not None:
        (_, pv1_wh), (_, pv2_wh), (_, charge_wh), (_, discharge_wh) = modules
        if pv1_wh is not None and pv2_wh is not None:
            pv_wh = pv1_wh + pv2_wh

    energies = (pv_wh, charge_wh, discharge_wh, meter_export_wh, meter_import_wh)
    load_wh = None
    if all(energy is not None for energy in energies):
        load_wh = max(0.0, pv_wh + discharge_wh - charge_wh + meter_import_wh - meter_export_wh)

    return {
        "pv_total_power": to_storage_unit(pv_wh),
        "total_charging_capacity": to_storage_unit(charge_wh),
        "total_discharge_power": to_storage_unit(discharge_wh),
        "total_power_of_feeder_network": to_storage_unit(meter_export_wh),
        "total_power_taken": to_storage_unit(meter_import_wh),
        "total_power_load": to_storage_unit(load_wh),
    }


def decode_sunspec_string(words: list) -> str:
    """Decodes SunSpec string registers (two ASCII characters per register, NUL padded)."""
    raw_bytes = struct.pack(f">{len(words)}H", *words)
    return raw_bytes.decode("ascii", errors="ignore").rstrip("\x00 ")


def discover_models(client, unit_id: int) -> dict:
    """
    Walks the SunSpec model chain of one unit id and returns {model_id: header_address}.

    Returns an empty dict if the "SunS" marker is missing or a header read fails.
    Stops at the end marker (0xFFFF) or after SUNSPEC_MAX_MODELS models.
    Connection errors propagate.
    """
    marker = read_register_block(client, SUNSPEC_BASE_ADDRESS, 2, unit_id)
    if marker != SUNSPEC_MARKER:
        return {}

    models = {}
    address = SUNSPEC_BASE_ADDRESS + 2
    for _ in range(SUNSPEC_MAX_MODELS):
        header = read_register_block(client, address, 2, unit_id)
        if header is None:
            return {}
        model_id, model_length = header
        if model_id == SUNSPEC_END_MODEL_ID:
            break
        models.setdefault(model_id, address)
        address += 2 + model_length

    return models


class FroniusGen24(InverterProfile):
    """
    Fronius Gen24 (Primo/Symo/Plus) via SunSpec Modbus TCP.

    Requirements on the inverter: Modbus server over TCP enabled, SunSpec model type "float",
    battery connected (model 160 with four modules) and a Smart Meter on the meter unit id.
    Model addresses default to the known float layout and are refined by discovery on connect.
    """

    DISPLAY_NAME = "Fronius Gen24"
    DEFAULT_UNIT_ID = 1
    DEFAULT_METER_UNIT_ID = 200
    AVAILABLE_STRING_KEYS = ("pv1_power", "pv2_power")

    def __init__(self, unit_id: int = None, meter_unit_id: int = None, enabled_strings=None):
        super().__init__(unit_id, meter_unit_id, enabled_strings)
        self.inverter_models = dict(DEFAULT_INVERTER_MODEL_ADDRESSES)
        self.meter_models = dict(DEFAULT_METER_MODEL_ADDRESSES)
        self.models_discovered = False

    @classmethod
    def detect(cls, client):
        """
        Matches if the default unit id is a SunSpec device whose common model names Fronius as manufacturer.
        meter_unit_id is the first of METER_UNIT_ID_CANDIDATES that serves a meter model (float or int + SF),
        or None (profile default) if no meter answers.
        """
        inverter_models = discover_models(client, cls.DEFAULT_UNIT_ID)
        if COMMON_MODEL_ID not in inverter_models:
            return None

        manufacturer_words = read_register_block(
            client, inverter_models[COMMON_MODEL_ID] + 2, COMMON_MANUFACTURER_LENGTH, cls.DEFAULT_UNIT_ID
        )
        if manufacturer_words is None:
            return None
        if not decode_sunspec_string(manufacturer_words).lower().startswith(FRONIUS_MANUFACTURER):
            return None

        meter_unit_id = None
        for candidate in METER_UNIT_ID_CANDIDATES:
            if METER_MODEL_IDS & set(discover_models(client, candidate)):
                meter_unit_id = candidate
                break
        return {"unit_id": cls.DEFAULT_UNIT_ID, "meter_unit_id": meter_unit_id}

    def prepare(self, client) -> None:
        """
        Discovers the SunSpec model addresses once per process; keeps the defaults if discovery fails
        and retries on the next connect. Logs a warning if the meter runs in int + scale factor mode.
        """
        if self.models_discovered:
            return

        inverter_models = discover_models(client, self.unit_id)
        meter_models = discover_models(client, self.meter_unit_id)

        if METER_INT_SF_MODEL_ID in meter_models and METER_FLOAT_MODEL_ID not in meter_models:
            logger.warning("Fronius meter uses SunSpec int+SF (model 203); set the Modbus model type to 'float'")

        if MPPT_MODEL_ID not in inverter_models or STORAGE_MODEL_ID not in inverter_models or METER_FLOAT_MODEL_ID not in meter_models:
            logger.warning(f"SunSpec discovery incomplete (inverter: {sorted(inverter_models)}, meter: {sorted(meter_models)}), using default addresses")
            return

        self.inverter_models = {model_id: inverter_models[model_id] for model_id in DEFAULT_INVERTER_MODEL_ADDRESSES}
        self.meter_models = {METER_FLOAT_MODEL_ID: meter_models[METER_FLOAT_MODEL_ID]}
        self.models_discovered = True
        logger.info(f"SunSpec models discovered: inverter {self.inverter_models}, meter {self.meter_models}")

    def _read_model_data(self, client, unit_id: int, header_address: int, count: int):
        """Reads `count` registers of a model's data block (the block starts after id and length)."""
        return read_register_block(client, header_address + 2, count, unit_id)

    def _read_mppt_modules(self, client):
        data = self._read_model_data(client, self.unit_id, self.inverter_models[MPPT_MODEL_ID], MPPT_READ_LENGTH)
        return None if data is None else decode_mppt_modules(data)

    def _read_meter(self, client) -> tuple:
        data = self._read_model_data(client, self.meter_unit_id, self.meter_models[METER_FLOAT_MODEL_ID], METER_READ_LENGTH)
        return (None, None, None) if data is None else decode_meter(data)

    def read_live(self, client) -> dict:
        modules = self._read_mppt_modules(client)
        storage_data = self._read_model_data(client, self.unit_id, self.inverter_models[STORAGE_MODEL_ID], STORAGE_READ_LENGTH)
        soc = None if storage_data is None else decode_storage_soc(storage_data)
        meter_power, _, _ = self._read_meter(client)
        # Both MPPT modules are always read; load_combined_power stays based on the full PV power
        return self.restrict_to_live_keys(build_live_sample(modules, soc, meter_power))

    def read_counters(self, client) -> dict:
        modules = self._read_mppt_modules(client)
        _, export_wh, import_wh = self._read_meter(client)
        return build_counters(modules, export_wh, import_wh)
