import { test } from "node:test";
import assert from "node:assert/strict";
import * as dgram from "node:dgram";
import { UdpBeaconDiscovery } from "../src/stream/index.js";
import type { StreamAddress } from "../src/stream/index.js";

const GROUP = "239.255.42.77";
const IFACE = "127.0.0.1";

/** Can this machine send and receive multicast on loopback? Resolves to a reason if not. */
async function multicastProblem(port: number): Promise<string | null> {
  const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
  try {
    socket.on("error", () => {});
    await new Promise<void>((res, rej) => {
      socket.once("error", rej);
      socket.bind({ port, address: "0.0.0.0" }, () => res());
    });
    socket.addMembership(GROUP, IFACE);
    socket.setMulticastInterface(IFACE);
    socket.setMulticastLoopback(true);
    const got = new Promise<boolean>((res) => {
      const t = setTimeout(() => res(false), 300);
      socket.once("message", () => {
        clearTimeout(t);
        res(true);
      });
    });
    socket.send(Buffer.from("x"), port, GROUP);
    return (await got) ? null : "no multicast loopback delivery within 300 ms";
  } catch (e) {
    return (e as Error).message;
  } finally {
    await new Promise<void>((r) => socket.close(() => r()));
  }
}

test("stream: UdpBeaconDiscovery finds a peer over loopback multicast and reports it down", async (t) => {
  const port = 41000 + Math.floor(Math.random() * 2000);
  const problem = await multicastProblem(port);
  if (problem) {
    t.skip(`multicast is not available on this machine (${problem}); UdpBeaconDiscovery test skipped`);
    return;
  }
  const advA = new Uint8Array(25).fill(1);
  const advB = new Uint8Array(25).fill(2);
  const options = { group: GROUP, port, intervalMs: 20, missed: 3, interfaceAddress: IFACE };
  const a = new UdpBeaconDiscovery(options);
  const b = new UdpBeaconDiscovery(options);
  let seenAdvert: Uint8Array | undefined;
  let seenAddress: StreamAddress | undefined;
  let ownSeen = false;
  const downKeys: string[] = [];
  let wake: () => void = () => {};
  const changed = (): Promise<void> => new Promise((r) => (wake = r));
  await a.start(advA, 1111, {
    up: (adv, address) => {
      if (adv[0] === 1) ownSeen = true;
      seenAdvert = adv;
      seenAddress = address;
      wake();
    },
    down: (key) => {
      downKeys.push(key);
      wake();
    },
  });
  await b.start(advB, 2222, { up: () => {}, down: () => {} });
  const guard = setTimeout(() => assert.fail("timed out"), 3000);
  try {
    while (!seenAdvert) await changed();
    assert.deepEqual([...seenAdvert], [...advB]);
    assert.equal(seenAddress!.port, 2222);
    assert.equal(ownSeen, false);
    await b.stop();
    while (downKeys.length === 0) await changed();
    assert.equal(downKeys[0], "02".repeat(16));
  } finally {
    clearTimeout(guard);
    await a.stop();
    await b.stop();
  }
});
