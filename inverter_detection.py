import ipaddress
import logging
import socket
from concurrent.futures import ThreadPoolExecutor

from pymodbus.client import ModbusTcpClient

from settings import DEFAULT_MODBUS_PORT

logger = logging.getLogger(__name__)

# The port probes only wait on the network, so many more threads than CPU cores are fine
SCAN_WORKERS = 64
PORT_PROBE_TIMEOUT_SECONDS = 0.3
MODBUS_TIMEOUT_SECONDS = 1
SCAN_PREFIX_LENGTH = 24
# Connecting a UDP socket only selects the outgoing interface, no packet is sent (TEST-NET-1 address)
ROUTE_PROBE_ADDRESS = ("192.0.2.1", 80)


def local_network() -> ipaddress.IPv4Network:
    """
    The /24 network of the interface that carries the default route.
    Raises OSError if the host has no IPv4 route (e.g. no network connection).
    """
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as route_probe:
        route_probe.connect(ROUTE_PROBE_ADDRESS)
        local_address = route_probe.getsockname()[0]
    return ipaddress.ip_network(f"{local_address}/{SCAN_PREFIX_LENGTH}", strict=False)


def is_port_open(host: str, port: int) -> bool:
    try:
        with socket.create_connection((host, port), timeout=PORT_PROBE_TIMEOUT_SECONDS):
            return True
    except OSError:
        return False


def find_open_hosts(network: ipaddress.IPv4Network, port: int) -> list:
    """All host addresses of `network` that accept TCP connections on `port`, in address order."""
    hosts = [str(address) for address in network.hosts()]
    with ThreadPoolExecutor(max_workers=SCAN_WORKERS) as executor:
        open_flags = list(executor.map(lambda host: is_port_open(host, port), hosts))
    return [host for host, is_open in zip(hosts, open_flags) if is_open]


def identify_inverter(host: str, port: int, profile_class):
    """
    Asks `profile_class` whether the device at host:port is one of its inverters.

    Returns {'ip', 'port', 'unit_id', 'meter_unit_id'} on a match, otherwise None.
    Connection and read errors count as "no match".
    """
    client = ModbusTcpClient(host, port=port, timeout=MODBUS_TIMEOUT_SECONDS, retries=0)
    try:
        if not client.connect():
            return None
        match = profile_class.detect(client)
    except Exception as error:
        logger.debug(f"Detection of {profile_class.DISPLAY_NAME} at {host}:{port} failed: {error}")
        return None
    finally:
        client.close()

    return {"ip": host, "port": port, **match} if match else None


def detect_inverter(profile_class):
    """
    Scans the local /24 network for Modbus TCP devices on the default port and returns the settings of the
    first one that `profile_class` recognizes (see identify_inverter()), or None if none is found.
    Only known default configurations are found; Raises OSError if the local network cannot be determined.
    """
    port = DEFAULT_MODBUS_PORT
    network = local_network()
    open_hosts = find_open_hosts(network, port)
    logger.info(f"Inverter detection: {len(open_hosts)} host(s) with port {port} open in {network}")

    for host in open_hosts:
        result = identify_inverter(host, port, profile_class)
        if result:
            logger.info(f"{profile_class.DISPLAY_NAME} detected: {result}")
            return result
    return None
