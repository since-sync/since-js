import { NodeTcpTransport, StaticDiscovery, StaticRegistry, StreamLink } from "../src/stream/index.js";
import { linkTestKit } from "../src/testing/index.js";

// Two stream links that find each other through an in-process registry and
// talk over real TCP sockets on the loopback address.
linkTestKit("StreamLink", () => {
  const registry = new StaticRegistry();
  const make = () => new StreamLink("lan", 5, new StaticDiscovery(registry), new NodeTcpTransport());
  return { a: make(), b: make() };
});
