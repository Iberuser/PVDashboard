import ipaddress
import json
import os
import struct
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import inverter_detection
from inverters import create_profile
from inverters.base import (
    LIVE_BASE_KEYS,
    REQUIRED_HOURLY_KEYS,
    apply_sunspec_scale,
    to_float32,
    to_int16,
)
from inverters.foxess_h3smart import FoxessH3Smart
from inverters.fronius_gen24 import (
    DEFAULT_INVERTER_MODEL_ADDRESSES,
    DEFAULT_METER_MODEL_ADDRESSES,
    FroniusGen24,
)


class FakeResponse:
    def __init__(self, registers):
        self.registers = registers

    def isError(self):
        return self.registers is None


class FakeModbusClient:
    """Serves holding registers from {unit_id: {address: value}}; unknown addresses answer with an error."""

    def __init__(self, registers_by_unit):
        self.registers_by_unit = registers_by_unit

    def read_holding_registers(self, address, count, device_id):
        unit_registers = self.registers_by_unit.get(device_id, {})
        values = [unit_registers.get(register_address) for register_address in range(address, address + count)]
        if any(value is None for value in values):
            return FakeResponse(None)
        return FakeResponse(values)


def float_words(value):
    """Splits a float into two big-endian 16-bit register words."""
    return list(struct.unpack(">HH", struct.pack(">f", value)))


def uint32_words(value):
    return [(value >> 16) & 0xFFFF, value & 0xFFFF]


def int16_raw(value):
    return value & 0xFFFF


def build_sunspec_chain(models):
    """
    Builds a register map for a SunSpec device from [(model_id, length, data_dict)], starting at 40000.
    data_dict maps data offsets to register values. Returns (registers, {model_id: header_address}).
    """
    registers = {40000: 0x5375, 40001: 0x6E53}
    addresses = {}
    address = 40002
    for model_id, length, data in models:
        addresses[model_id] = address
        registers[address] = model_id
        registers[address + 1] = length
        for offset in range(length):
            registers[address + 2 + offset] = data.get(offset, 0)
        address += 2 + length
    registers[address] = 0xFFFF
    registers[address + 1] = 0
    return registers, addresses


def string_data(text, length):
    """SunSpec string data block: two ASCII characters per register, NUL padded to `length` registers."""
    padded = text.encode("ascii").ljust(length * 2, b"\x00")
    return dict(enumerate(struct.unpack(f">{length}H", padded)))


def mppt_data(modules, power_sf=-1, energy_sf=0):
    """Model 160 data block for modules [(raw_power, raw_energy), ...]."""
    data = {2: int16_raw(power_sf), 3: int16_raw(energy_sf), 6: len(modules)}
    for index, (raw_power, raw_energy) in enumerate(modules):
        module_start = 8 + index * 20
        data[module_start] = index + 1
        data[module_start + 11] = raw_power
        high_word, low_word = uint32_words(raw_energy)
        data[module_start + 12] = high_word
        data[module_start + 13] = low_word
    return data


def meter_data(import_power_w, export_wh, import_wh):
    data = {}
    for offset, value in ((26, import_power_w), (58, export_wh), (66, import_wh)):
        data[offset], data[offset + 1] = float_words(value)
    return data


def build_fronius_device(modules, soc_raw=583, soc_sf=-1, import_power_w=500.0,
                         export_wh=16524131.0, import_wh=1439210.0, extra_leading_model_length=None,
                         manufacturer="Fronius", meter_unit_id=200):
    """
    Builds inverter (unit 1) and meter (unit `meter_unit_id`) register maps in the Gen24 float layout.
    extra_leading_model_length inserts an additional model first to shift all addresses (discovery test).
    """
    leading = [(64000, extra_leading_model_length, {})] if extra_leading_model_length else []
    inverter_registers, inverter_addresses = build_sunspec_chain(leading + [
        (1, 65, string_data(manufacturer, 16)), (113, 60, {}), (120, 26, {}), (121, 30, {}), (122, 44, {}), (123, 24, {}),
        (160, 88, mppt_data(modules)),
        (124, 24, {6: soc_raw, 20: int16_raw(soc_sf)}),
    ])
    meter_registers, meter_addresses = build_sunspec_chain(leading + [
        (1, 65, {}),
        (213, 124, meter_data(import_power_w, export_wh, import_wh)),
    ])
    client = FakeModbusClient({1: inverter_registers, meter_unit_id: meter_registers})
    return client, inverter_addresses, meter_addresses


class DecoderTests(unittest.TestCase):
    def test_to_int16(self):
        self.assertEqual(to_int16(0x0001), 1)
        self.assertEqual(to_int16(0xFFFF), -1)
        self.assertEqual(to_int16(0x8000), -32768)

    def test_to_float32_roundtrip_and_nan(self):
        self.assertAlmostEqual(to_float32(*float_words(1234.5)), 1234.5)
        self.assertIsNone(to_float32(0x7FC0, 0x0000))

    def test_apply_sunspec_scale(self):
        self.assertAlmostEqual(apply_sunspec_scale(15000, int16_raw(-1)), 1500.0)
        self.assertEqual(apply_sunspec_scale(12, 2), 1200)
        self.assertIsNone(apply_sunspec_scale(12, 0x8000))


class ProfileFactoryTests(unittest.TestCase):
    def test_defaults_and_overrides(self):
        self.assertEqual(create_profile("foxess_h3smart").unit_id, 247)
        fronius = create_profile("fronius_gen24")
        self.assertEqual((fronius.unit_id, fronius.meter_unit_id), (1, 200))
        self.assertEqual(create_profile("fronius_gen24", 3, 201).meter_unit_id, 201)

    def test_unknown_type_raises(self):
        with self.assertRaises(ValueError):
            create_profile("unknown")

    def test_profiles_provide_required_keys(self):
        for profile in (create_profile("foxess_h3smart"), create_profile("fronius_gen24")):
            self.assertTrue(set(REQUIRED_HOURLY_KEYS) <= set(profile.HOURLY_KEYS))
            self.assertEqual(profile.live_keys[:len(LIVE_BASE_KEYS)], LIVE_BASE_KEYS)


def build_foxess_client(battery_soc=58):
    """FoxESS H3 Smart on unit 247 with live values, all four PV inputs and lifetime counters."""
    registers = {}
    live_values = {
        37612: [battery_soc],
        39237: uint32_words(0xFFFFFF38),   # battery_power -200 W (charging)
        39168: uint32_words(1200),         # meter_power 1200 W export
        39225: uint32_words(450),          # load 450 W
        39279: uint32_words(1000),         # pv1
        39281: uint32_words(850),          # pv2
        39283: uint32_words(300),          # pv3
        39285: uint32_words(0),            # pv4
    }
    for address, words in live_values.items():
        for index, word in enumerate(words):
            registers[address + index] = word
    for index, address in enumerate(range(39601, 39631, 4)):
        # 405490 * 0.01 kWh = 4054.9 kWh -> stored as 40549 (0.1 kWh)
        registers[address], registers[address + 1] = uint32_words(405490 + index)
    return FakeModbusClient({247: registers})


class FoxessRegressionTests(unittest.TestCase):
    def build_client(self):
        return build_foxess_client()

    def test_live_values_unchanged(self):
        sample = FoxessH3Smart(enabled_strings=("pv1_power", "pv2_power")).read_live(self.build_client())
        self.assertEqual(sample, {
            "battery_soc": 58, "battery_power": -200, "meter_power": 1200,
            "load_combined_power": 450, "pv1_power": 1000, "pv2_power": 850,
        })

    def test_all_four_inputs_by_default(self):
        profile = FoxessH3Smart()
        self.assertEqual(profile.STRING_KEYS, ("pv1_power", "pv2_power", "pv3_power", "pv4_power"))
        sample = profile.read_live(self.build_client())
        self.assertEqual((sample["pv3_power"], sample["pv4_power"]), (300, 0))

    def test_enabled_subset_keeps_input_order(self):
        profile = FoxessH3Smart(enabled_strings=("pv3_power", "pv1_power", "unknown"))
        self.assertEqual(profile.STRING_KEYS, ("pv1_power", "pv3_power"))
        sample = profile.read_live(self.build_client())
        self.assertEqual(list(sample), list(profile.live_keys))
        self.assertEqual(sample["pv3_power"], 300)

    def test_counters_stored_in_tenth_kwh(self):
        counters = FoxessH3Smart().read_counters(self.build_client())
        self.assertEqual(counters["pv_total_power"], 40549)
        self.assertEqual(list(counters), list(FoxessH3Smart.HOURLY_KEYS))
        self.assertTrue(all(isinstance(value, int) for value in counters.values()))


class FroniusTests(unittest.TestCase):
    MODULES = [
        (15000, 10_000_000),   # pv1: 1500 W, 10 MWh
        (8000, 5_000_000),     # pv2: 800 W, 5 MWh
        (3000, 2_000_000),     # charge: 300 W, 2 MWh
        (0, 1_800_000),        # discharge: 0 W, 1.8 MWh
    ]

    def test_live_sample_signs_and_derived_load(self):
        client, _, _ = build_fronius_device(self.MODULES, import_power_w=-1200.0)
        sample = FroniusGen24().read_live(client)
        self.assertEqual(sample, {
            "battery_soc": 58,
            "battery_power": -300,          # charging is negative
            "meter_power": 1200,            # SunSpec import -1200 W -> export +1200 W
            "load_combined_power": 800,     # 1500 + 800 - 300 - 1200
            "pv1_power": 1500,
            "pv2_power": 800,
        })

    def test_counters_converted_to_tenth_kwh(self):
        client, _, _ = build_fronius_device(self.MODULES, export_wh=14_000_000.0, import_wh=1439210.0)
        counters = FroniusGen24().read_counters(client)
        self.assertEqual(counters, {
            "pv_total_power": 150000,
            "total_charging_capacity": 20000,
            "total_discharge_power": 18000,
            "total_power_of_feeder_network": 140000,
            "total_power_taken": 14392,
            # 15 MWh + 1.8 - 2.0 + 1.43921 - 14.0 = 2.23921 MWh
            "total_power_load": 22392,
        })
        self.assertEqual(tuple(counters), FroniusGen24.HOURLY_KEYS)

    def test_counter_load_is_clamped_to_zero(self):
        client, _, _ = build_fronius_device(self.MODULES, export_wh=20_000_000.0, import_wh=0.0)
        self.assertEqual(FroniusGen24().read_counters(client)["total_power_load"], 0)

    def test_sleeping_inverter_reports_zero_power(self):
        sleeping_modules = [(0xFFFF, energy) for _, energy in self.MODULES]
        client, _, _ = build_fronius_device(sleeping_modules, import_power_w=250.0)
        sample = FroniusGen24().read_live(client)
        self.assertEqual((sample["pv1_power"], sample["pv2_power"], sample["battery_power"]), (0, 0, 0))
        self.assertEqual(sample["load_combined_power"], 250)

    def test_disabled_string_dropped_but_counted_in_load(self):
        client, _, _ = build_fronius_device(self.MODULES, import_power_w=-1200.0)
        sample = FroniusGen24(enabled_strings=("pv1_power",)).read_live(client)
        self.assertNotIn("pv2_power", sample)
        self.assertEqual(sample["load_combined_power"], 800)

    def test_missing_battery_modules_fail_sample(self):
        client, _, _ = build_fronius_device(self.MODULES[:2])
        sample = FroniusGen24().read_live(client)
        self.assertIsNone(sample["pv1_power"])
        self.assertIsNone(sample["load_combined_power"])

    def test_default_addresses_match_float_layout(self):
        client, inverter_addresses, meter_addresses = build_fronius_device(self.MODULES)
        for model_id, address in DEFAULT_INVERTER_MODEL_ADDRESSES.items():
            self.assertEqual(inverter_addresses[model_id], address)
        for model_id, address in DEFAULT_METER_MODEL_ADDRESSES.items():
            self.assertEqual(meter_addresses[model_id], address)
        # Works without discovery
        self.assertEqual(FroniusGen24().read_live(client)["pv1_power"], 1500)

    def test_discovery_finds_shifted_models(self):
        client, inverter_addresses, _ = build_fronius_device(self.MODULES, extra_leading_model_length=10)
        profile = FroniusGen24()
        self.assertIsNone(profile.read_live(client)["pv1_power"])
        profile.prepare(client)
        self.assertTrue(profile.models_discovered)
        self.assertEqual(profile.inverter_models[160], inverter_addresses[160])
        self.assertEqual(profile.read_live(client)["pv1_power"], 1500)

    def test_failed_discovery_keeps_defaults(self):
        profile = FroniusGen24()
        with self.assertLogs(level="WARNING") as captured_logs:
            profile.prepare(FakeModbusClient({}))
        self.assertTrue(any("discovery incomplete" in line for line in captured_logs.output))
        self.assertFalse(profile.models_discovered)
        self.assertEqual(profile.inverter_models, DEFAULT_INVERTER_MODEL_ADDRESSES)


class ConnectableFakeClient(FakeModbusClient):
    """FakeModbusClient with the connect/close interface of ModbusTcpClient."""

    def connect(self):
        return True

    def close(self):
        pass


class ProfileDetectionTests(unittest.TestCase):
    MODULES = FroniusTests.MODULES

    def test_foxess_detected(self):
        self.assertEqual(FoxessH3Smart.detect(build_foxess_client()), {"unit_id": 247, "meter_unit_id": None})

    def test_foxess_rejects_implausible_soc(self):
        self.assertIsNone(FoxessH3Smart.detect(build_foxess_client(battery_soc=150)))

    def test_foxess_rejects_fronius(self):
        client, _, _ = build_fronius_device(self.MODULES)
        self.assertIsNone(FoxessH3Smart.detect(client))

    def test_fronius_detected_with_meter(self):
        client, _, _ = build_fronius_device(self.MODULES)
        self.assertEqual(FroniusGen24.detect(client), {"unit_id": 1, "meter_unit_id": 200})

    def test_fronius_meter_on_further_unit_id(self):
        client, _, _ = build_fronius_device(self.MODULES, meter_unit_id=201)
        self.assertEqual(FroniusGen24.detect(client)["meter_unit_id"], 201)

    def test_fronius_without_meter_keeps_default(self):
        client, _, _ = build_fronius_device(self.MODULES, meter_unit_id=99)
        self.assertEqual(FroniusGen24.detect(client), {"unit_id": 1, "meter_unit_id": None})

    def test_fronius_rejects_other_sunspec_manufacturer(self):
        client, _, _ = build_fronius_device(self.MODULES, manufacturer="SMA")
        self.assertIsNone(FroniusGen24.detect(client))

    def test_fronius_rejects_foxess(self):
        self.assertIsNone(FroniusGen24.detect(build_foxess_client()))


class NetworkDetectionTests(unittest.TestCase):
    def setUp(self):
        fronius_client, _, _ = build_fronius_device(FroniusTests.MODULES)
        self.devices = {
            "192.0.2.10": ConnectableFakeClient({}),
            "192.0.2.20": ConnectableFakeClient(fronius_client.registers_by_unit),
            "192.0.2.30": ConnectableFakeClient(build_foxess_client().registers_by_unit),
        }
        client_patch = mock.patch.object(
            inverter_detection, "ModbusTcpClient", side_effect=lambda host, **kwargs: self.devices[host]
        )
        client_patch.start()
        self.addCleanup(client_patch.stop)

    def scan(self, profile_class, open_hosts):
        network = ipaddress.ip_network("192.0.2.0/24")
        with mock.patch.object(inverter_detection, "local_network", return_value=network), \
                mock.patch.object(inverter_detection, "is_port_open", side_effect=lambda host, port: host in open_hosts):
            return inverter_detection.detect_inverter(profile_class)

    def test_identify_returns_settings_of_matching_device(self):
        self.assertEqual(inverter_detection.identify_inverter("192.0.2.20", 502, FroniusGen24), {
            "ip": "192.0.2.20", "port": 502, "unit_id": 1, "meter_unit_id": 200,
        })

    def test_identify_other_device_returns_none(self):
        self.assertIsNone(inverter_detection.identify_inverter("192.0.2.10", 502, FroniusGen24))
        self.assertIsNone(inverter_detection.identify_inverter("192.0.2.30", 502, FroniusGen24))

    def test_detect_finds_only_selected_type(self):
        self.assertEqual(self.scan(FroniusGen24, self.devices)["ip"], "192.0.2.20")
        self.assertEqual(self.scan(FoxessH3Smart, self.devices)["ip"], "192.0.2.30")

    def test_detect_without_matching_device_returns_none(self):
        self.assertIsNone(self.scan(FroniusGen24, {"192.0.2.10", "192.0.2.30"}))
        self.assertIsNone(self.scan(FroniusGen24, set()))


class HourlyChartTests(unittest.TestCase):
    def test_hourly_chart_with_core_columns_only(self):
        import charts
        from database import init_hourly_database, save_telemetry

        with tempfile.TemporaryDirectory() as directory:
            db_path = os.path.join(directory, "hourly.db")
            init_hourly_database(db_path, REQUIRED_HOURLY_KEYS)
            for hour, base in ((10, 1000), (11, 1010), (12, 1025)):
                save_telemetry(db_path, {
                    "timestamp": f"2026-12-01 {hour:02d}:00:00",
                    **{key: base + index for index, key in enumerate(REQUIRED_HOURLY_KEYS)},
                })

            with mock.patch.object(charts, "DB_HOURLY", db_path):
                result = json.loads(charts.get_hourly_data())

        self.assertEqual(result["hours"], ["11:00", "12:00"])
        self.assertEqual(result["columns"], list(REQUIRED_HOURLY_KEYS))
        self.assertEqual(result["pv_total_power"], [1.0, 1.5])
        self.assertEqual(result["total_power_load"], [-1.0, -1.5])


if __name__ == "__main__":
    unittest.main()
