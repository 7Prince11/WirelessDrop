"""Advertise the Windows receiver separately from its HTTP server."""

import ipaddress
import re
import socket

import ifaddr
from zeroconf import InterfaceChoice, IPVersion, ServiceInfo
from zeroconf.asyncio import AsyncZeroconf

# Development identifier. Keep in sync with the Android client for this prototype.
PROTOTYPE_SERVICE_TYPE = "_wirelessdrop._tcp.local."


def local_ipv4_addresses():
    addresses = set()
    for adapter in ifaddr.get_adapters():
        for address in adapter.ips:
            if not address.is_IPv4:
                continue
            ip = ipaddress.IPv4Address(address.ip)
            if not ip.is_loopback and not ip.is_unspecified:
                addresses.add(ip)
    return tuple(str(address) for address in sorted(addresses))


class Advertiser:
    def __init__(self):
        self.zeroconf = None

    async def start(self, name, port, addresses):
        label = re.sub(r"[^a-zA-Z0-9-]", "-", name)[:48].strip("-") or "WirelessDrop"
        self.zeroconf = AsyncZeroconf(interfaces=InterfaceChoice.All, ip_version=IPVersion.V4Only)
        service = ServiceInfo(
            PROTOTYPE_SERVICE_TYPE,
            f"{label}.{PROTOTYPE_SERVICE_TYPE}",
            addresses=[socket.inet_aton(address) for address in addresses],
            port=port,
            properties={"protocol": "1"},
            server=f"{label}.local.",
        )
        await self.zeroconf.async_register_service(service, allow_name_change=True)

    async def close(self):
        if self.zeroconf:
            await self.zeroconf.async_close()
            self.zeroconf = None
