import { test } from "node:test";
import assert from "node:assert/strict";
import type { Advert, Channel, LinkEvents, PeerSighting } from "../../../src/link.js";
import { NodeTcpTransport, StaticDiscovery, StaticRegistry, StreamLink } from "../src/stream/index.js";
import type { ByteSocket, StreamAddress } from "../src/stream/index.js";
import type { Clock } from "../src/clock.js";
import { FrameWriter, encodeAdvert } from "../src/wire/index.js";

/** One length-prefixed frame, built the same way the link builds them. */
function encodeFrame(payload: Uint8Array, maxSize: number): Uint8Array {
  return new FrameWriter(maxSize).frame(payload);
}

function advert(tagByte: number, peerByte: number): Advert {
  return { version: 1, tag: new Uint8Array(8).fill(tagByte), peer: new Uint8Array(16).fill(peerByte) };
}

function peerHex(a: Advert): string {
  return Buffer.from(a.peer).toString("hex");
}

/** Collects what a link reports and lets a test wait for a condition. */
class Probe {
  sightings: PeerSighting[] = [];
  lostPeers: string[] = [];
  channels: Channel[] = [];
  private waiters: Array<() => void> = [];

  readonly events: LinkEvents = {
    found: (s) => {
      this.sightings.push(s);
      this.wake();
    },
    lost: (p) => {
      this.lostPeers.push(p);
      this.wake();
    },
    incoming: (c) => {
      this.channels.push(c);
      this.wake();
    },
    unavailable: () => {},
  };

  wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  async until(check: () => boolean): Promise<void> {
    while (!check()) await new Promise<void>((r) => this.waiters.push(r));
  }
}

/** A channel's messages and close, collected. */
function watch(channel: Channel, probe: Probe) {
  const state = { messages: [] as Uint8Array[], closed: false, error: undefined as Error | undefined };
  channel.onMessage((m) => {
    state.messages.push(m);
    probe.wake();
  });
  channel.onClose((e) => {
    state.closed = true;
    state.error = e;
    probe.wake();
  });
  return state;
}

/** Waits for a raw socket to close. */
function closedPromise(socket: ByteSocket): Promise<Error | undefined> {
  return new Promise((resolve) => socket.onClose(resolve));
}

class FakeClock implements Clock {
  time = 0;
  private next = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();
  now(): number {
    return this.time;
  }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.next++;
    this.timers.set(id, { at: this.time + ms, fn });
    return id;
  }
  clearTimeout(h: unknown): void {
    this.timers.delete(h as number);
  }
  advance(ms: number): void {
    this.time += ms;
    for (const [id, t] of [...this.timers]) {
      if (t.at <= this.time) {
        this.timers.delete(id);
        t.fn();
      }
    }
  }
  get pending(): number {
    return this.timers.size;
  }
}

function makeLink(registry: StaticRegistry, name: string, options = {}) {
  return new StreamLink(name, 5, new StaticDiscovery(registry), new NodeTcpTransport(), options);
}

test("stream: two links find each other, connect and exchange messages both ways", async () => {
  const registry = new StaticRegistry();
  const a = makeLink(registry, "lan");
  const b = makeLink(registry, "lan");
  const advA = advert(7, 1);
  const advB = advert(7, 2);
  const pa = new Probe();
  const pb = new Probe();
  await a.start(advA, pa.events);
  await b.start(advB, pb.events);
  try {
    await pa.until(() => pa.sightings.length > 0);
    await pb.until(() => pb.sightings.length > 0);
    assert.equal(pa.sightings.length, 1, "never reports itself");
    assert.equal(pa.sightings[0]!.peer, peerHex(advB));
    assert.equal(pa.sightings[0]!.link, "lan");

    const outgoing = await a.connect(pa.sightings[0]!);
    await pb.until(() => pb.channels.length > 0);
    const incoming = pb.channels[0]!;
    assert.equal(outgoing.peer, peerHex(advB));
    assert.equal(incoming.peer, peerHex(advA));

    const sa = watch(outgoing, pa);
    const sb = watch(incoming, pb);
    await outgoing.send(new Uint8Array([42]));
    const big = new Uint8Array(a.maxMessage).fill(9);
    await incoming.send(big);
    await outgoing.send(big);
    await pb.until(() => sb.messages.length === 2);
    await pa.until(() => sa.messages.length === 1);
    assert.deepEqual([...sb.messages[0]!], [42]);
    assert.equal(sb.messages[1]!.length, a.maxMessage);
    assert.equal(sa.messages[0]!.length, a.maxMessage);
    assert.ok(sa.messages[0]!.every((x) => x === 9));

    // Oversize is refused and the channel stays usable.
    await assert.rejects(outgoing.send(new Uint8Array(a.maxMessage + 1)));
    await outgoing.send(new Uint8Array([1, 2]));
    await pb.until(() => sb.messages.length === 3);

    // Closing one side fires onClose on the other.
    await outgoing.close();
    await pb.until(() => sb.closed);
    await pa.until(() => sa.closed);
  } finally {
    await a.stop();
    await b.stop();
  }
});

test("stream: lost is reported when a peer goes away", async () => {
  const registry = new StaticRegistry();
  const a = makeLink(registry, "lan");
  const b = makeLink(registry, "lan");
  const pa = new Probe();
  await a.start(advert(7, 1), pa.events);
  await b.start(advert(7, 2), new Probe().events);
  await pa.until(() => pa.sightings.length > 0);
  await b.stop();
  await pa.until(() => pa.lostPeers.length > 0);
  assert.equal(pa.lostPeers[0], peerHex(advert(7, 2)));
  await a.stop();
});

test("stream: a different tag is never reported, and a direct dial to it is closed at hello", async () => {
  const registry = new StaticRegistry();
  const a = makeLink(registry, "lan");
  const b = makeLink(registry, "lan");
  const other = makeLink(registry, "lan");
  const pa = new Probe();
  const pb = new Probe();
  const po = new Probe();
  await a.start(advert(7, 1), pa.events);
  await b.start(advert(7, 2), pb.events);
  await other.start(advert(8, 3), po.events);
  try {
    await pa.until(() => pa.sightings.length > 0);
    await pb.until(() => pb.sightings.length > 0);
    assert.equal(pa.sightings.length, 1);
    assert.equal(pa.sightings[0]!.peer, peerHex(advert(7, 2)));
    assert.equal(po.sightings.length, 0);

    // Find the odd one's address by watching the registry, then dial it directly.
    const entry = [...registry.entries].find((e) => e.advert[1] === 8)!;
    const forged: PeerSighting = { peer: peerHex(advert(8, 3)), link: "lan", address: entry.address };
    await assert.rejects(a.connect(forged));
    assert.equal(po.channels.length, 0);
  } finally {
    await a.stop();
    await b.stop();
    await other.stop();
  }
});

test("stream: stop closes the listener and every socket", async () => {
  const registry = new StaticRegistry();
  const a = makeLink(registry, "lan");
  const b = makeLink(registry, "lan");
  const pa = new Probe();
  const pb = new Probe();
  await a.start(advert(7, 1), pa.events);
  await b.start(advert(7, 2), pb.events);
  await pa.until(() => pa.sightings.length > 0);
  const address = pa.sightings[0]!.address as StreamAddress;
  const ch = await a.connect(pa.sightings[0]!);
  const state = watch(ch, pa);
  await pb.until(() => pb.channels.length > 0);
  const remote = watch(pb.channels[0]!, pb);

  await b.stop();
  await pa.until(() => state.closed);
  await pb.until(() => remote.closed);
  await assert.rejects(new NodeTcpTransport().dial(address), "listener of b is closed");
  await a.stop();
});

test("stream: hello timeout closes the socket (injected clock), both when accepting and dialing", async () => {
  const clock = new FakeClock();
  const registry = new StaticRegistry();
  const a = makeLink(registry, "lan", { clock, helloTimeoutMs: 5000 });
  const pa = new Probe();
  await a.start(advert(7, 1), pa.events);

  // Accepting: a client connects and says nothing.
  const entry = [...registry.entries][0]!;
  const raw = await new NodeTcpTransport().dial(entry.address);
  const closed = closedPromise(raw);
  clock.advance(4999);
  // Let the event loop run so a premature close would show.
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(pa.channels.length, 0);
  clock.advance(1);
  await closed;

  // Dialing: the other side accepts and stays silent.
  const silent = new NodeTcpTransport();
  const listener = await silent.listen(() => {});
  const attempt = a.connect({ peer: "00".repeat(16), link: "lan", address: { host: "127.0.0.1", port: listener.port } });
  const outcome = attempt.then(
    () => "connected",
    () => "rejected",
  );
  // Wait until the hello timer is registered.
  while (clock.pending === 0) await new Promise<void>((r) => setImmediate(r));
  clock.advance(5000);
  assert.equal(await outcome, "rejected");
  await listener.close();
  await a.stop();
  assert.equal(clock.pending, 0, "no timers left");
});

test("stream: garbage or a wrongly sized first frame instead of a hello closes the socket", async () => {
  const registry = new StaticRegistry();
  const a = makeLink(registry, "lan");
  const pa = new Probe();
  await a.start(advert(7, 1), pa.events);
  const entry = [...registry.entries][0]!;
  try {
    const garbage = await new NodeTcpTransport().dial(entry.address);
    const closedA = closedPromise(garbage);
    await garbage.write(new Uint8Array([0xff, 0xff, 0xff, 0xff, 1, 2, 3]));
    await closedA;

    const wrongSize = await new NodeTcpTransport().dial(entry.address);
    const closedB = closedPromise(wrongSize);
    await wrongSize.write(encodeFrame(new Uint8Array(10), 100));
    await closedB;

    // A correct hello is accepted by the same listener afterwards.
    const good = await new NodeTcpTransport().dial(entry.address);
    await good.write(encodeFrame(encodeAdvert(advert(7, 9)), 25));
    await pa.until(() => pa.channels.length > 0);
    assert.equal(pa.channels[0]!.peer, peerHex(advert(7, 9)));
    await good.close();
  } finally {
    await a.stop();
  }
});

test("stream: an oversize frame from the peer closes the channel with an error", async () => {
  const registry = new StaticRegistry();
  const a = makeLink(registry, "lan", { maxMessage: 100 });
  const pa = new Probe();
  await a.start(advert(7, 1), pa.events);
  const entry = [...registry.entries][0]!;
  try {
    const raw = await new NodeTcpTransport().dial(entry.address);
    const closed = closedPromise(raw);
    await raw.write(encodeFrame(encodeAdvert(advert(7, 9)), 25));
    await pa.until(() => pa.channels.length > 0);
    const state = watch(pa.channels[0]!, pa);
    await raw.write(encodeFrame(new Uint8Array(101), 1000));
    await pa.until(() => state.closed);
    assert.ok(state.error, "closed with an error");
    await closed;
  } finally {
    await a.stop();
  }
});
