import copy
import json
import logging
import math
import os
import tempfile
import threading

from i18n import AUTO, SUPPORTED_LANGUAGES, t
from inverters import PROFILES

logger = logging.getLogger(__name__)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
SETTINGS_FILE = os.path.join(BASE_DIR, "settings.json")

# Top-level key in settings.json for app-managed state that is not shown in the settings form
INTERNAL_KEY = "_internal"

DEFAULT_MODBUS_PORT = 502
DEFAULT_CURRENCY_SYMBOL = "\u00a4"

# Schema of all user settings, grouped by section. Used for defaults, validation and to build the settings form.
# label, help and note are translation keys (see translations/*.json).
# Field keys:
# - type: "string" | "int" | "float" | "choice" | "orientations"
# - required: the app stays in setup mode while the value is empty
# - nullable: an empty value is stored as None (meaning "use the default of the inverter profile")
# - restart: changes only take effect after a restart (for "orientations": only the enabled flags)
# - reload: changes only take effect after reloading the page
# - half: the settings form shows the field in a half-width column (two fields per row)
# - choice_labels: display names of the choices ("choice" fields), translation keys if translate_choices is set
# - placeholder_default: default value shown as placeholder in the empty input
# - unit: shown next to the input, "\u00a4" is replaced by the configured currency symbol
# Sections may define a note (explains the section) shown in the settings form.
SCHEMA = [
    {
        "key": "inverter",
        "label": "settings.inverter.title",
        "fields": [
            {"key": "type", "label": "settings.inverter.type", "type": "choice", "default": "foxess_h3smart",
             "choices": list(PROFILES),
             "choice_labels": {name: profile.DISPLAY_NAME for name, profile in PROFILES.items()},
             "restart": True, "help": "settings.inverter.type_help"},
            {"key": "ip", "label": "settings.inverter.ip", "type": "string", "default": None, "required": True,
             "restart": True},
            {"key": "port", "label": "settings.inverter.port", "type": "int", "default": None, "nullable": True,
             "min": 1, "max": 65535, "restart": True, "half": True, "placeholder_default": DEFAULT_MODBUS_PORT},
            {"key": "unit_id", "label": "settings.inverter.unit_id", "type": "int", "default": None, "nullable": True,
             "min": 0, "max": 255, "restart": True, "half": True},
            {"key": "meter_unit_id", "label": "settings.inverter.meter_unit_id", "type": "int", "default": None,
             "nullable": True, "min": 0, "max": 255, "restart": True, "only_for_types": ["fronius_gen24"]},
            {"key": "poll_interval", "label": "settings.inverter.poll_interval", "type": "int", "unit": "s",
             "default": 2, "min": 1, "max": 3600, "restart": True, "help": "settings.inverter.poll_interval_help"},
        ],
    },
    {
        "key": "pv",
        "label": "settings.pv.title",
        "fields": [
            {"key": "string_orientations", "label": "settings.pv.string_orientations", "type": "orientations",
             "default": [], "restart": True, "help": "settings.pv.string_orientations_help"},
        ],
    },
    {
        "key": "battery",
        "label": "settings.battery.title",
        "note": "settings.battery.note",
        "fields": [
            {"key": "capacity_kwh", "label": "settings.battery.capacity_kwh", "type": "float", "unit": "kWh",
             "default": 0.0, "min": 0, "max": 5000, "step": 0.1, "half": True,
             "help": "settings.battery.capacity_kwh_help"},
            {"key": "roundtrip_efficiency", "label": "settings.battery.roundtrip_efficiency", "type": "float",
             "unit": "%", "default": 100.0, "min": 50, "max": 100, "step": 0.1, "half": True,
             "help": "settings.battery.roundtrip_efficiency_help"},
        ],
    },
    {
        "key": "grid",
        "label": "settings.grid.title",
        "note": "settings.grid.note",
        "fields": [
            {"key": "out_offset_kwh", "label": "settings.grid.out_offset_kwh", "type": "float", "unit": "kWh",
             "default": 0.0, "min": 0, "step": 0.1, "half": True},
            {"key": "in_offset_kwh", "label": "settings.grid.in_offset_kwh", "type": "float", "unit": "kWh",
             "default": 0.0, "min": 0, "step": 0.1, "half": True},
        ],
    },
    {
        "key": "location",
        "label": "settings.location.title",
        "note": "settings.location.note",
        "fields": [
            {"key": "lat", "label": "settings.location.lat", "type": "float", "default": None, "required": True,
             "min": -90, "max": 90, "step": 0.0001, "half": True},
            {"key": "lon", "label": "settings.location.lon", "type": "float", "default": None, "required": True,
             "min": -180, "max": 180, "step": 0.0001, "half": True},
        ],
    },
    {
        "key": "tariffs",
        "label": "settings.tariffs.title",
        "note": "settings.tariffs.note",
        "fields": [
            {"key": "import_price_per_kwh", "label": "settings.tariffs.import_price_per_kwh", "type": "float",
             "unit": "\u00a4/kWh", "default": 0.30, "min": 0, "step": 0.0001, "half": True},
            {"key": "export_price_per_kwh", "label": "settings.tariffs.export_price_per_kwh", "type": "float",
             "unit": "\u00a4/kWh", "default": 0.08, "min": 0, "step": 0.0001, "half": True},
        ],
    },
    {
        "key": "locale",
        "label": "settings.locale.title",
        "note": "settings.locale.note",
        "fields": [
            {"key": "language", "label": "settings.locale.language", "type": "choice", "default": AUTO,
             "choices": [AUTO, *SUPPORTED_LANGUAGES], "translate_choices": True, "reload": True, "half": True,
             "choice_labels": {AUTO: "settings.locale.auto", "de": "language.de", "en": "language.en"}},
            {"key": "number_format", "label": "settings.locale.number_format", "type": "choice", "default": AUTO,
             "choices": [AUTO, "de-DE", "en-US", "fr-FR"], "translate_choices": True, "reload": True,
             "half": True,
             "choice_labels": {AUTO: "settings.locale.number_format_auto", "de-DE": "number_format.de-DE",
                               "en-US": "number_format.en-US", "fr-FR": "number_format.fr-FR"}},
            {"key": "temperature_unit", "label": "settings.locale.temperature_unit", "type": "choice",
             "default": AUTO, "choices": [AUTO, "celsius", "fahrenheit"], "translate_choices": True,
             "reload": True, "half": True,
             "choice_labels": {AUTO: "settings.locale.auto", "celsius": "unit.celsius",
                               "fahrenheit": "unit.fahrenheit"}},
            {"key": "precipitation_unit", "label": "settings.locale.precipitation_unit", "type": "choice",
             "default": AUTO, "choices": [AUTO, "mm", "inch"], "translate_choices": True, "reload": True,
             "half": True,
             "choice_labels": {AUTO: "settings.locale.auto", "mm": "unit.mm", "inch": "unit.inch"}},
            {"key": "currency_symbol", "label": "settings.locale.currency_symbol", "type": "string",
             "default": DEFAULT_CURRENCY_SYMBOL, "reload": True, "half": True,
             "placeholder_default": DEFAULT_CURRENCY_SYMBOL, "help": "settings.locale.currency_symbol_help"},
        ],
    },
]

ORIENTATION_LIMITS = {"tilt": (0.0, 90.0), "azimuth": (-180.0, 180.0)}

_cache_lock = threading.Lock()
_cached_settings = None


def iter_fields():
    for section in SCHEMA:
        for field in section["fields"]:
            yield section["key"], field


def default_settings():
    defaults = {section["key"]: {} for section in SCHEMA}
    for section_key, field in iter_fields():
        defaults[section_key][field["key"]] = copy.deepcopy(field["default"])
    return defaults


def _validate_number(field, raw_value):
    """
    Converts raw_value to int or float according to field["type"] and checks the optional min/max bounds.

    Returns (value, error). Special cases:
    - None or an empty string becomes None; that is an error unless the field is nullable or required
      (required fields are reported by missing_required() instead, so setup can be saved step by step).
    - bool values are rejected, although Python treats them as ints.
    - NaN and infinite values are rejected (they cannot be sent back to the browser as JSON).
    - Floats with no fractional part are accepted for int fields (JSON clients may send 5.0).
    """
    if raw_value is None or (isinstance(raw_value, str) and raw_value.strip() == ""):
        if field.get("nullable") or field.get("required"):
            return None, None
        return None, t("error.required")

    if isinstance(raw_value, bool):
        return None, t("error.invalid_number")

    try:
        number = float(raw_value)
    except (TypeError, ValueError):
        return None, t("error.invalid_number")
    if not math.isfinite(number):
        return None, t("error.invalid_number")

    if field["type"] == "int":
        if not number.is_integer():
            return None, t("error.integer_required")
        number = int(number)

    if "min" in field and number < field["min"]:
        return None, t("error.min", value=field["min"])
    if "max" in field and number > field["max"]:
        return None, t("error.max", value=field["max"])
    return number, None


def _validate_orientations(raw_value):
    """
    Validates a list of {'tilt', 'azimuth', 'enabled'} dicts, one per PV input in input order.
    tilt/azimuth are degrees checked against ORIENTATION_LIMITS.

    Returns (list of {'tilt': float, 'azimuth': float, 'enabled': bool}, error). Special cases:
    - A missing 'enabled' counts as True (entries stored before the flag existed).
    - A non-empty list must have at least one enabled entry.
    - Extra keys in the entries are dropped.
    """
    if not isinstance(raw_value, list):
        return None, t("error.list_expected")

    orientations = []
    for index, entry in enumerate(raw_value):
        if not isinstance(entry, dict):
            return None, t("error.orientation_entry", number=index + 1)
        clean_entry = {}
        for name, (lower, upper) in ORIENTATION_LIMITS.items():
            value, error = _validate_number({"type": "float", "min": lower, "max": upper}, entry.get(name))
            if error:
                return None, t("error.orientation_value", number=index + 1, name=name, error=error)
            clean_entry[name] = value
        enabled = entry.get("enabled", True)
        if not isinstance(enabled, bool):
            return None, t("error.orientation_enabled", number=index + 1)
        clean_entry["enabled"] = enabled
        orientations.append(clean_entry)

    if orientations and not any(entry["enabled"] for entry in orientations):
        return None, t("error.orientation_none_enabled")
    return orientations, None


def enabled_string_keys(available_keys, stored_orientations):
    """
    Returns the PV string keys (subset of available_keys, same order) that are enabled in
    stored_orientations, which is matched to available_keys by position.

    Special cases:
    - No stored entries at all (fresh install): every available input is enabled.
    - Inputs beyond the stored entries are disabled (e.g. new inputs after an upgrade).
    - If nothing would be enabled (e.g. after switching to a type with fewer inputs), all inputs are enabled,
      because the app needs at least one PV string.
    """
    if not stored_orientations:
        return tuple(available_keys)

    enabled = tuple(
        key for index, key in enumerate(available_keys)
        if index < len(stored_orientations) and stored_orientations[index]["enabled"]
    )
    return enabled or tuple(available_keys)


def validate_field(field, raw_value):
    """
    Validates and normalizes one raw value for `field` (an entry of SCHEMA).

    Returns (value, error) where error is None or a human readable message. Strings are stripped and
    an empty string becomes None.
    """
    field_type = field["type"]

    if field_type in ("int", "float"):
        return _validate_number(field, raw_value)

    if field_type == "orientations":
        return _validate_orientations(raw_value)

    if field_type == "choice":
        if raw_value not in field["choices"]:
            return None, t("error.allowed_values", values=", ".join(field["choices"]))
        return raw_value, None

    if raw_value is None:
        return None, None
    if not isinstance(raw_value, str):
        return None, t("error.text_expected")
    stripped = raw_value.strip()
    return (stripped or None), None


def validate_settings(raw_settings, base_settings=None):
    """
    Validates a (possibly partial) nested settings dict {section: {field: value}}.

    Values missing in raw_settings are taken from base_settings (default: the schema defaults),
    so a client may send only the sections it changed. Unknown sections and fields are ignored.

    Returns (clean_settings, errors) where errors maps "section.field" to a message. Invalid values
    keep the base value in clean_settings, so the result is always a complete settings dict.
    """
    clean_settings = copy.deepcopy(base_settings) if base_settings else default_settings()
    errors = {}

    if not isinstance(raw_settings, dict):
        return clean_settings, {"_": t("error.object_expected")}

    for section_key, field in iter_fields():
        raw_section = raw_settings.get(section_key)
        if not isinstance(raw_section, dict) or field["key"] not in raw_section:
            continue

        value, error = validate_field(field, raw_section[field["key"]])
        if error:
            errors[f"{section_key}.{field['key']}"] = error
            continue
        clean_settings[section_key][field["key"]] = value

    return clean_settings, errors


def missing_required(settings):
    """Returns the "section.field" names of all required fields that are empty in `settings`."""
    return [
        f"{section_key}.{field['key']}"
        for section_key, field in iter_fields()
        if field.get("required") and settings[section_key].get(field["key"]) in (None, "")
    ]


def _read_file():
    """
    Returns the raw JSON object from SETTINGS_FILE, or {} if the file does not exist.
    A corrupt file is logged and treated as empty, so the app falls back to setup mode instead of crashing.
    """
    if not os.path.exists(SETTINGS_FILE):
        return {}
    try:
        with open(SETTINGS_FILE, "r", encoding="utf-8") as file:
            data = json.load(file)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError) as error:
        logger.error(f"Failed to read {SETTINGS_FILE}: {error}")
        return {}


def _write_file(data):
    """Writes `data` atomically to SETTINGS_FILE (temp file in the same directory, then rename)."""
    directory = os.path.dirname(SETTINGS_FILE)
    file_descriptor, temp_path = tempfile.mkstemp(prefix=".settings-", suffix=".json", dir=directory)
    try:
        with os.fdopen(file_descriptor, "w", encoding="utf-8") as file:
            json.dump(data, file, indent=2, ensure_ascii=False)
        os.replace(temp_path, SETTINGS_FILE)
    except Exception:
        if os.path.exists(temp_path):
            os.remove(temp_path)
        raise


def load():
    """
    Returns the current settings as a complete nested dict (a copy; mutating it has no effect).

    The file is read once and cached until save() is called. Invalid stored values are logged
    and replaced by their defaults.
    """
    global _cached_settings
    with _cache_lock:
        if _cached_settings is None:
            clean_settings, errors = validate_settings(_read_file())
            for name, message in errors.items():
                logger.warning(f"Invalid stored setting {name}: {message}, using default")
            _cached_settings = clean_settings
        return copy.deepcopy(_cached_settings)


def get(section_key, field_key):
    return load()[section_key][field_key]


def save(settings):
    """
    Persists an already validated, complete settings dict and refreshes the cache.
    App-managed state stored under INTERNAL_KEY is preserved.
    """
    global _cached_settings
    with _cache_lock:
        data = copy.deepcopy(settings)
        internal = _read_file().get(INTERNAL_KEY)
        if internal:
            data[INTERNAL_KEY] = internal
        _write_file(data)
        _cached_settings = copy.deepcopy(settings)


def set_internal(key, value):
    """Stores app-managed state under INTERNAL_KEY in the settings file; value None removes the key."""
    with _cache_lock:
        data = _read_file()
        internal = data.get(INTERNAL_KEY) if isinstance(data.get(INTERNAL_KEY), dict) else {}
        if value is None:
            internal.pop(key, None)
        else:
            internal[key] = value
        if internal:
            data[INTERNAL_KEY] = internal
        else:
            data.pop(INTERNAL_KEY, None)
        _write_file(data)


def get_internal(key):
    internal = _read_file().get(INTERNAL_KEY)
    return internal.get(key) if isinstance(internal, dict) else None


def reset_cache():
    """Drops the cached settings so the next load() reads the file again (used by tests)."""
    global _cached_settings
    with _cache_lock:
        _cached_settings = None
