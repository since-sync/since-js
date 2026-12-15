// End to end: every device is a LinkManager running three links at once
// (MemoryLink, StreamLink over real loopback TCP, BleLink on a fake radio world).
// Link priorities: memory 30, lan (stream) 20, ble 10.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { Advert, Channel } from "../../../src/link.js";
import { BleLink } from "../src/ble/index.js";
import { FakeBleWorld, type FakeBleRadio } from "../src/ble/testing.js";
import { LinkManager } from "../src/manager/index.js";
import { NodeTcpTransport, StaticDiscovery, StaticRegistry, StreamLink } from "../src/stream/index.js";
import type { ByteSocket, StreamAddress, StreamListener, StreamTransport } from "../src/stream/index.js";
import { MemoryHub, type MemoryLink } from "../src/testing/index.js";
import { matchTag, newAdvert, peerHex } from "../src/wire/index.js";
import { nodeSha256 } from "../src/wire/sha256-node.js";
import { ManualClock } from "./manager.fakes.js";

const TAG = matchTag("e2e-app", "e2e-server", "e2e-db", nodeSha256);
const OTHER_TAG = matchTag("e2e-app", "e2e-server", "another-db", nodeSha256);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A real TCP transport that can be cut: open sockets are closed and nothing new gets through. */
class CuttableTransport implements StreamTransport {
  private readonly inner = new NodeTcpTransport();
  private readonly sockets = new Set<ByteSocket>();
  private cutOff = false;

  /** A socket handler is a single slot, so the socket is wrapped to see its close. */
  private track(inner: ByteSocket): ByteSocket {
    const socket: ByteSocket = {
      write: (bytes) => inner.write(bytes),
      onData: (handler) => inner.onData(handler),
      onClose: (handler) =>
        inner.onClose((error) => {
          this.sockets.delete(socket);
          handler(error);
        }),
      close: () => inner.close(),
    };
    this.sockets.add(socket);
    return socket;
  }

  get open(): number {
    return this.sockets.size;
  }

  listen(onSocket: (socket: ByteSocket) => void): Promise<StreamListener> {
    return this.inner.listen((socket) => {
      if (this.cutOff) {
        void socket.close();
        return;
      }
      onSocket(this.track(socket));
    });
  }

  async dial(address: StreamAddress): Promise<ByteSocket> {
    if (this.cutOff) throw new Error("the network is down");
    return this.track(await this.inner.dial(address));
  }

  async cut(): Promise<void> {
    this.cutOff = true;
    await Promise.all([...this.sockets].map((s) => s.close()));
  }
}

/** What one device's core was told: every channel the manager reported, with how it ended. */
interface Seen {
  channel: Channel;
  link: string;
  peer: string;
  closed: boolean;
  messages: Uint8Array[];
}

class Device {
  readonly advert: Advert;
  readonly hex: string;
  readonly memory: MemoryLink;
  readonly transport = new CuttableTransport();
  readonly radio: FakeBleRadio;
  readonly manager: LinkManager;
  readonly seen: Seen[] = [];
  unavailableReports = 0;

  constructor(
    readonly name: string,
    world: World,
    tag: Uint8Array,
  ) {
    this.advert = newAdvert(tag, (n) => new Uint8Array(randomBytes(n)));
    this.hex = peerHex(this.advert.peer);
    this.memory = world.hub.link({ name: "memory", priority: 30 });
    const stream = new StreamLink("lan", 20, new StaticDiscovery(world.registry), this.transport, { clock: world.clock });
    this.radio = world.ble.addRadio(name);
    const ble = new BleLink({ radio: this.radio, clock: world.clock });
    this.manager = new LinkManager([this.memory, stream, ble], { clock: world.clock });
  }

  async start(): Promise<void> {
    await this.manager.start(this.advert, {
      connected: (channel) => {
        const entry: Seen = { channel, link: channel.link, peer: channel.peer, closed: false, messages: [] };
        this.seen.push(entry);
        channel.onMessage((m) => entry.messages.push(m));
        channel.onClose(() => {
          entry.closed = true;
        });
      },
      unavailable: () => {
        this.unavailableReports++;
      },
    });
  }

  /** Channels to one peer that are still open. */
  open(other: Device): Seen[] {
    return this.seen.filter((s) => s.peer === other.hex && !s.closed);
  }

  everConnectedTo(other: Device): boolean {
    return this.seen.some((s) => s.peer === other.hex);
  }
}

class World {
  readonly clock = new ManualClock();
  readonly hub = new MemoryHub();
  readonly registry = new StaticRegistry();
  readonly ble = new FakeBleWorld();
  readonly devices: Device[] = [];

  add(name: string, tag: Uint8Array = TAG): Device {
    const device = new Device(name, this, tag);
    this.devices.push(device);
    return device;
  }

  async startAll(): Promise<void> {
    for (const d of this.devices) await d.start();
  }

  async stopAll(): Promise<void> {
    for (const d of this.devices) await d.manager.stop();
  }

  /**
   * Waits for a condition. With `advance` the fake clock is moved in small steps
   * (the manager's waits and back-offs are on that clock) and the fake radios
   * show themselves again each step, as real ones do.
   */
  async until(what: string, check: () => boolean, advance = false): Promise<void> {
    const realLimit = Date.now() + 8000;
    let fake = 0;
    while (!check()) {
      if (Date.now() > realLimit) throw new Error(`timed out waiting for ${what}`);
      if (advance) {
        if (fake > 12_000) throw new Error(`gave up waiting for ${what} after ${fake} ms of fake time`);
        await this.clock.advance(250);
        fake += 250;
        this.ble.tick();
        // Real time for sockets: a dial must finish well before the next wait on the fake clock runs out.
        await sleep(20);
      }
      await sleep(5);
    }
  }

  /** Every pair among `devices` has exactly one open channel, on the named link. */
  pairsOn(devices: Device[], link: string): boolean {
    return devices.every((a) =>
      devices.every((b) => a === b || (a.open(b).length === 1 && a.open(b)[0]?.link === link && b.open(a).length === 1)),
    );
  }
}

function bytes(n: number, salt: number): Uint8Array {
  return Uint8Array.from({ length: n }, (_, i) => (i * 7 + salt) & 0xff);
}

/** Sends a message each way on the open channel between two devices and checks it arrives whole. */
async function talk(world: World, a: Device, b: Device, salt: number): Promise<void> {
  const ab = a.open(b)[0] as Seen;
  const ba = b.open(a)[0] as Seen;
  const one = bytes(1, salt);
  const big = bytes(5000, salt + 1);
  const back = bytes(300, salt + 2);
  await ab.channel.send(one);
  await ab.channel.send(big);
  await ba.channel.send(back);
  await world.until(`${a.name} and ${b.name} to exchange messages`, () => ba.messages.length >= 2 && ab.messages.length >= 1);
  assert.deepEqual(ba.messages.splice(0), [one, big]);
  assert.deepEqual(ab.messages.splice(0), [back]);
}

/** Runs a test on a fresh world. If the test fails half way, everything is still stopped so the test run can end. */
function scenario(title: string, body: (world: World, baseline: Map<string, number>) => Promise<void>): void {
  test(title, async () => {
    const baseline = resourceCounts();
    const world = new World();
    try {
      await body(world, baseline);
    } finally {
      await world.stopAll();
    }
  });
}

/** After every manager is stopped nothing may keep the process alive. */
function resourceCounts(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const name of process.getActiveResourcesInfo()) counts.set(name, (counts.get(name) ?? 0) + 1);
  return counts;
}

async function assertProcessCanExit(world: World, baseline: Map<string, number>): Promise<void> {
  const leftOver = (): string[] => {
    const now = resourceCounts();
    const extra: string[] = [];
    for (const [name, n] of now) if (n > (baseline.get(name) ?? 0)) extra.push(`${name} x${n - (baseline.get(name) ?? 0)}`);
    return extra;
  };
  const limit = Date.now() + 3000;
  while (leftOver().length > 0 && Date.now() < limit) await sleep(10);
  assert.deepEqual(leftOver(), [], "timers, sockets or servers still open after stop()");
  assert.equal(world.clock.pending(), 0, "fake timers left after stop()");
  for (const d of world.devices) {
    assert.equal(d.transport.open, 0, `${d.name} still has open sockets`);
    assert.ok(d.radio.idle, `${d.name}'s radio is still busy`);
    assert.equal(d.memory.started, false);
    assert.equal(d.memory.allChannels().length, 0);
  }
}

scenario("e2e two devices: one channel on the best link, messages both ways, then the best link goes away twice", async (world, baseline) => {
  const a = world.add("a");
  const b = world.add("b");
  await world.startAll();

  await world.until("one channel each way on memory", () => world.pairsOn([a, b], "memory"));
  // Nothing else was opened: one channel per side, and no stream sockets.
  assert.equal(a.seen.length, 1);
  assert.equal(b.seen.length, 1);
  assert.equal(a.memory.channelsTo(b.memory).length, 1);
  assert.equal(a.transport.open + b.transport.open, 0);
  await talk(world, a, b, 1);

  // Take the best link away (memory goes unavailable on a): the channel closes, the manager moves to the lan link.
  world.hub.setUnavailable(a.memory, "memory link switched off");
  await world.until("the memory channels to close", () => a.open(b).length === 0 && b.open(a).length === 0);
  await world.until("a new channel on lan", () => world.pairsOn([a, b], "lan"), true);
  assert.equal(a.seen.filter((s) => !s.closed).length, 1);
  assert.equal(b.seen.filter((s) => !s.closed).length, 1);
  await talk(world, a, b, 2);

  // Take the next one away: lan sockets are cut and dialing fails. Bluetooth is what is left.
  await Promise.all([a.transport.cut(), b.transport.cut()]);
  await world.until("the lan channels to close", () => a.open(b).length === 0 && b.open(a).length === 0);
  await world.until("a new channel on ble", () => world.pairsOn([a, b], "ble"), true);
  assert.equal(a.seen.filter((s) => !s.closed).length, 1);
  assert.equal(b.seen.filter((s) => !s.closed).length, 1);
  await talk(world, a, b, 3);
  assert.deepEqual([...new Set(a.seen.map((s) => s.link))], ["memory", "lan", "ble"]);

  await world.stopAll();
  assert.ok(a.seen.every((s) => s.closed) && b.seen.every((s) => s.closed), "stop() closes every channel");
  await assertProcessCanExit(world, baseline);
});

scenario("e2e three devices: each pair has exactly one channel, and losing the best link for one device leaves the others alone", async (world, baseline) => {
  const [a, b, c] = [world.add("a"), world.add("b"), world.add("c")] as [Device, Device, Device];
  await world.startAll();

  await world.until("all three pairs on memory", () => world.pairsOn([a, b, c], "memory"));
  for (const d of [a, b, c]) assert.equal(d.seen.length, 2, `${d.name} was told about exactly two channels`);
  await talk(world, a, b, 10);
  await talk(world, b, c, 20);
  await talk(world, a, c, 30);

  // The memory link of b goes away. a-c does not use b, so it must not be touched.
  const keep = a.open(c)[0] as Seen;
  world.hub.setUnavailable(b.memory, "memory link switched off");
  await world.until("b's channels to close", () => a.open(b).length === 0 && c.open(b).length === 0 && b.open(a).length === 0 && b.open(c).length === 0);
  await world.until("a-b and b-c on lan", () => a.open(b)[0]?.link === "lan" && b.open(a).length === 1 && b.open(c)[0]?.link === "lan" && c.open(b).length === 1, true);
  assert.equal(keep.closed, false, "a-c stayed on its own channel");
  assert.equal(a.open(c).length, 1);
  assert.equal(a.open(c)[0], keep);
  assert.equal(a.open(c)[0]?.link, "memory");
  for (const d of [a, b, c]) assert.equal(d.seen.filter((s) => !s.closed).length, 2, `${d.name} has exactly two open channels`);
  await talk(world, a, b, 40);
  await talk(world, b, c, 50);
  await talk(world, a, c, 60);

  await world.stopAll();
  for (const d of [a, b, c]) assert.deepEqual(d.seen.filter((s) => !s.closed).map((s) => `${s.link}:${s.peer.slice(0, 4)}`), [], `${d.name} (${d.hex.slice(0, 4)}) has open channels after stop`);
  await assertProcessCanExit(world, baseline);
});

scenario("e2e a device with a different match tag is never connected on any link", async (world, baseline) => {
  const a = world.add("a");
  const b = world.add("b");
  const stranger = world.add("stranger", OTHER_TAG);
  await world.startAll();

  await world.until("a and b to connect", () => world.pairsOn([a, b], "memory"));
  // Give every link plenty of time (and fake time, so wait-then-dial rules fire) to do something wrong.
  for (let i = 0; i < 20; i++) {
    await world.clock.advance(500);
    world.ble.tick();
    await sleep(10);
  }
  for (const d of [a, b]) assert.equal(d.everConnectedTo(stranger), false, `${d.name} connected to the stranger`);
  assert.equal(stranger.seen.length, 0, "the stranger was connected to someone");
  assert.equal(a.seen.length, 1);
  assert.equal(b.seen.length, 1);
  // Not on a lower link either: nothing was opened on lan or ble toward it.
  assert.equal(stranger.transport.open, 0);
  assert.equal(stranger.memory.allChannels().length, 0);

  // Even with the best link gone, the stranger stays out and a-b still reconnect.
  world.hub.setUnavailable(a.memory, "memory link switched off");
  await world.until("a-b on lan", () => world.pairsOn([a, b], "lan"), true);
  assert.equal(stranger.seen.length, 0);
  assert.equal(a.everConnectedTo(stranger) || b.everConnectedTo(stranger), false);

  await world.stopAll();
  await assertProcessCanExit(world, baseline);
});
