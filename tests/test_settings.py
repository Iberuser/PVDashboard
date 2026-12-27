import json
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import settings
import migrate_env


class SettingsFileTestCase(unittest.TestCase):
    """Redirects settings.SETTINGS_FILE to a temporary directory for every test."""

    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.settings_path = os.path.join(self.temp_dir.name, "settings.json")
        patcher = mock.patch.object(settings, "SETTINGS_FILE", self.settings_path)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.temp_dir.cleanup)
        settings.reset_cache()
        self.addCleanup(settings.reset_cache)


class ValidateSettingsTest(unittest.TestCase):
    def test_defaults_are_complete_and_require_setup(self):
        defaults = settings.default_settings()
        self.assertEqual(defaults["inverter"]["type"], "foxess_h3smart")
        self.assertEqual(
            settings.missing_required(defaults),
            ["inverter.ip", "location.lat", "location.lon"],
        )

    def test_coerces_numeric_strings(self):
        clean, errors = settings.validate_settings({
            "inverter": {"port": "502", "poll_interval": "2", "unit_id": ""},
            "battery": {"capacity_kwh": "5.5"},
        })
        self.assertEqual(errors, {})
        self.assertEqual(clean["inverter"]["port"], 502)
        self.assertIsNone(clean["inverter"]["unit_id"])
        self.assertEqual(clean["battery"]["capacity_kwh"], 5.5)

    def test_rejects_out_of_range_and_invalid_values(self):
        _, errors = settings.validate_settings({
            "inverter": {"port": 70000, "type": "unknown", "poll_interval": 1.5},
            "location": {"lat": "abc"},
            "battery": {"capacity_kwh": True},
        })
        self.assertEqual(
            set(errors),
            {"inverter.port", "inverter.type", "inverter.poll_interval", "location.lat", "battery.capacity_kwh"},
        )

    def test_rejects_nan_and_infinity(self):
        _, errors = settings.validate_settings({
            "tariffs": {"import_price_ct_per_kwh": "nan", "export_price_ct_per_kwh": "inf"},
            "location": {"lat": float("nan")},
        })
        self.assertEqual(
            set(errors),
            {"tariffs.import_price_ct_per_kwh", "tariffs.export_price_ct_per_kwh", "location.lat"},
        )

    def test_non_nullable_number_cannot_be_empty(self):
        _, errors = settings.validate_settings({"inverter": {"poll_interval": ""}})
        self.assertIn("inverter.poll_interval", errors)

    def test_partial_update_keeps_base_values(self):
        base = settings.default_settings()
        base["inverter"]["ip"] = "10.0.0.5"
        clean, errors = settings.validate_settings({"battery": {"capacity_kwh": 3}}, base_settings=base)
        self.assertEqual(errors, {})
        self.assertEqual(clean["inverter"]["ip"], "10.0.0.5")
        self.assertEqual(clean["battery"]["capacity_kwh"], 3)

    def test_orientations(self):
        clean, errors = settings.validate_settings(
            {"pv": {"string_orientations": [{"tilt": "30", "azimuth": -90, "extra": 1}]}}
        )
        self.assertEqual(errors, {})
        self.assertEqual(clean["pv"]["string_orientations"], [{"tilt": 30.0, "azimuth": -90.0, "enabled": True}])

        _, errors = settings.validate_settings({"pv": {"string_orientations": [{"tilt": 95, "azimuth": 0}]}})
        self.assertIn("pv.string_orientations", errors)

    def test_orientations_need_one_enabled_input(self):
        _, errors = settings.validate_settings({"pv": {"string_orientations": [
            {"tilt": 30, "azimuth": 0, "enabled": False},
            {"tilt": 30, "azimuth": 0, "enabled": False},
        ]}})
        self.assertIn("pv.string_orientations", errors)

        _, errors = settings.validate_settings({"pv": {"string_orientations": [
            {"tilt": 30, "azimuth": 0, "enabled": "yes"},
        ]}})
        self.assertIn("pv.string_orientations", errors)

    def test_enabled_string_keys(self):
        available = ("pv1_power", "pv2_power", "pv3_power", "pv4_power")

        def entry(enabled):
            return {"tilt": 30.0, "azimuth": 0.0, "enabled": enabled}

        # Fresh install: everything enabled
        self.assertEqual(settings.enabled_string_keys(available, []), available)
        # Upgrade with two stored entries: new inputs stay disabled
        self.assertEqual(settings.enabled_string_keys(available, [entry(True), entry(True)]),
                         ("pv1_power", "pv2_power"))
        # Gaps are allowed
        self.assertEqual(settings.enabled_string_keys(available, [entry(True), entry(False), entry(True), entry(False)]),
                         ("pv1_power", "pv3_power"))
        # Only inputs beyond the available ones enabled (type switch): fall back to all
        self.assertEqual(settings.enabled_string_keys(available[:2], [entry(False), entry(False), entry(True)]),
                         available[:2])

    def test_strings_are_stripped(self):
        clean, _ = settings.validate_settings({"inverter": {"ip": "  192.168.0.2 "}})
        self.assertEqual(clean["inverter"]["ip"], "192.168.0.2")
        clean, _ = settings.validate_settings({"inverter": {"ip": "   "}})
        self.assertIsNone(clean["inverter"]["ip"])


class PersistenceTest(SettingsFileTestCase):
    def test_load_without_file_returns_defaults(self):
        self.assertEqual(settings.load(), settings.default_settings())

    def test_save_and_reload(self):
        clean, _ = settings.validate_settings({"inverter": {"ip": "10.0.0.5"}})
        settings.save(clean)
        settings.reset_cache()
        self.assertEqual(settings.get("inverter", "ip"), "10.0.0.5")

    def test_invalid_stored_value_falls_back_to_default(self):
        with open(self.settings_path, "w", encoding="utf-8") as file:
            json.dump({"inverter": {"poll_interval": "not a number", "ip": "10.0.0.5"}}, file)
        self.assertEqual(settings.get("inverter", "poll_interval"), 2)
        self.assertEqual(settings.get("inverter", "ip"), "10.0.0.5")

    def test_corrupt_file_falls_back_to_defaults(self):
        with open(self.settings_path, "w", encoding="utf-8") as file:
            file.write("{broken")
        self.assertEqual(settings.load(), settings.default_settings())

    def test_internal_state_survives_save(self):
        settings.set_internal("pending_database_reset", "foxess_h3smart")
        settings.save(settings.default_settings())
        self.assertEqual(settings.get_internal("pending_database_reset"), "foxess_h3smart")

        settings.set_internal("pending_database_reset", None)
        self.assertIsNone(settings.get_internal("pending_database_reset"))
        with open(self.settings_path, encoding="utf-8") as file:
            self.assertNotIn(settings.INTERNAL_KEY, json.load(file))


class MigrateEnvTest(SettingsFileTestCase):
    def test_read_env_file_and_convert(self):
        env_path = os.path.join(self.temp_dir.name, ".env")
        with open(env_path, "w", encoding="utf-8") as file:
            file.write(
                "# comment\n"
                "INVERTER_TYPE=fronius_gen24\n"
                "INVERTER_IP=\"10.0.0.7\"\n"
                "MODBUS_UNIT_ID=\n"
                "export POLL_INTERVAL=3\n"
                "WEATHER_LAT=50.1\n"
                "WEATHER_LON=7.2\n"
                "PV_STRING_ORIENTATIONS=30/-90, 25/90\n"
                "FLASK_PORT=8080\n"
            )

        raw_settings = migrate_env.env_to_settings(migrate_env.read_env_file(env_path))
        clean, errors = settings.validate_settings(raw_settings)

        self.assertEqual(errors, {})
        self.assertEqual(clean["inverter"]["type"], "fronius_gen24")
        self.assertEqual(clean["inverter"]["ip"], "10.0.0.7")
        self.assertIsNone(clean["inverter"]["unit_id"])
        self.assertEqual(clean["inverter"]["poll_interval"], 3)
        self.assertEqual(
            clean["pv"]["string_orientations"],
            [{"tilt": 30.0, "azimuth": -90.0, "enabled": True}, {"tilt": 25.0, "azimuth": 90.0, "enabled": True}],
        )
        self.assertEqual(settings.missing_required(clean), [])

    def test_malformed_orientation_raises(self):
        with self.assertRaises(ValueError):
            migrate_env.parse_orientations("30-0")


if __name__ == "__main__":
    unittest.main()
