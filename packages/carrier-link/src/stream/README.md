# stream

`StreamLink` is a `Link` over any transport that offers discovery plus a byte stream. It is written only against the `Discovery` and `StreamTransport` interfaces in `types.ts`.

Node pieces here, for tests and servers: `NodeTcpTransport`, `StaticDiscovery` (in-process registry) and `UdpBeaconDiscovery` (multicast beacons). Real mDNS/DNS-SD is not implemented here.

The phone adapters will use the platform's own DNS-SD behind the `Discovery` interface: Bonjour with peer-to-peer on Apple, NSD or Wi-Fi Aware on Android. The service type is `_since-carry._tcp` and the 25-byte advert goes in a TXT record as a hex value under the key `a=`.

The framing in `frames.ts` is a private minimal copy (4-byte big-endian length). Swap it for `wire/frames.ts` when the packages are put together.
