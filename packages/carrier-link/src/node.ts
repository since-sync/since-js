// The Node-only half of the package: real sockets, node:crypto, and the pieces
// used for tests. Import this from servers, tools and test files, never from an
// app bundle for a phone. It also re-exports everything in the main entry, so
// Node code can use this one import.

export * from "./index.js";

export { nodeSha256 } from "./wire/sha256-node.js";

export { NodeTcpTransport } from "./stream/nodeTcp.js";
export type { NodeTcpOptions } from "./stream/nodeTcp.js";
export { UdpBeaconDiscovery } from "./stream/udpBeaconDiscovery.js";
export type { UdpBeaconOptions } from "./stream/udpBeaconDiscovery.js";

// For tests: links and fakes that need no hardware.
export { StaticDiscovery, StaticRegistry } from "./stream/staticDiscovery.js";
export { FakeBleRadio, FakeBleWorld, ManualClock } from "./ble/testing.js";
export type { FakeRadioOptions } from "./ble/testing.js";
export { MemoryHub, MemoryLink, linkTestKit } from "./testing/index.js";
export type { LinkPair, MakeLinkPair, MemoryHubOptions, MemoryLinkOptions } from "./testing/index.js";
