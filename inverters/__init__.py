from inverters.base import InverterProfile
from inverters.foxess_h3smart import FoxessH3Smart
from inverters.fronius_gen24 import FroniusGen24

PROFILES = {
    "foxess_h3smart": FoxessH3Smart,
    "fronius_gen24": FroniusGen24,
}


def create_profile(inverter_type: str, unit_id: int = None, meter_unit_id: int = None) -> InverterProfile:
    """
    Creates the inverter profile for `inverter_type` (a key of PROFILES).

    unit_id / meter_unit_id override the profile defaults when given (None = profile default).
    Raises ValueError for unknown inverter types, listing the supported ones.
    """
    profile_class = PROFILES.get(inverter_type)
    if profile_class is None:
        raise ValueError(f"Unknown INVERTER_TYPE '{inverter_type}', supported: {', '.join(PROFILES)}")
    return profile_class(unit_id, meter_unit_id)
