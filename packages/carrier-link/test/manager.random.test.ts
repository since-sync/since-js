// Randomized test: several LinkManagers joined by fake links, driven through
// thousands of random events from a seeded generator. After every step it
// checks the invariants; whenever nothing is in flight it also checks that
// both sides of every open connection hold the same channel.

import { test } from "node:test";
import assert from "node:assert/strict";

import type { Advert, Channel, Link, LinkEvents, PeerSighting } from "../../../src/link.js";
import { LinkManager, underlyingChannel } from "../src/manager/index.js";
import { ManualClock, Recorder, flush } from "./manager.fakes.js";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

class NetEnd implements Channel {
  closed = false;
  other!: NetEnd;
  private handler: ((error?: Error) => void) | undefined;

  constructor(
    private readonly net: Net,
    readonly owner: Device,
    readonly peer: string,
    readonly link: string,
  ) {
    net.ends.push(this);
  }

  async send(): Promise<void> {
    if (this.closed) throw new Error("closed");
  }

  onMessage(): void {}

  /** Like a careful link: a handler set after the close still hears about it, once. */
  onClose(handler: (error?: Error) => void): void {
    this.handler = handler;
    if (this.closed) this.notify();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.end();
    const other = this.other;
    this.net.pending.push(() => other.end(new Error("closed by the other side")));
  }

  private error: Error | undefined;
  private notified = false;

  end(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.error = error;
    this.notify();
  }

  private notify(): void {
    queueMicrotask(() => {
      if (this.notified || !this.handler) return;
      this.notified = true;
      this.handler(this.error);
    });
  }
}

interface Dial {
  from: NetLink;
  target: string;
  resolve: (channel: Channel) => void;
  reject: (error: Error) => void;
}

class NetLink implements Link {
  readonly maxMessage = 1024;
  events: LinkEvents | undefined;

  constructor(
    private readonly net: Net,
    readonly device: Device,
    readonly name: string,
    readonly priority: number,
  ) {}

  async start(advert: Advert, events: LinkEvents): Promise<void> {
    this.events = events;
    this.device.id = toHex(advert.peer);
  }

  async stop(): Promise<void> {
    this.events = undefined;
    for (const dial of [...this.net.dials]) {
      if (dial.from === this) {
        this.net.dials.splice(this.net.dials.indexOf(dial), 1);
        dial.reject(new Error("link stopped"));
      }
    }
  }

  connect(sighting: PeerSighting): Promise<Channel> {
    if (!this.events) return Promise.reject(new Error("not started"));
    return new Promise((resolve, reject) => this.net.dials.push({ from: this, target: sighting.peer, resolve, reject }));
  }
}

interface Device {
  index: number;
  id: string;
  running: boolean;
  manager: LinkManager;
  links: NetLink[];
  rec: Recorder;
}

class Net {
  readonly ends: NetEnd[] = [];
  readonly pending: (() => void)[] = [];
  readonly dials: Dial[] = [];
  /** "i>j>link" means device i's link sees device j, under the id stored as value. */
  readonly sightings = new Map<string, string>();
  readonly devices: Device[] = [];
  readonly clock = new ManualClock();

  constructor(
    count: number,
    readonly max: number,
    readonly rnd: () => number,
  ) {
    for (let i = 0; i < count; i++) {
      const device = { index: i, id: "", running: false, rec: new Recorder(max) } as Device;
      device.links = [new NetLink(this, device, "ble", 1), new NetLink(this, device, "wifi", 2)];
      device.manager = new LinkManager(device.links, { clock: this.clock, maxConnections: max });
      this.devices.push(device);
    }
  }

  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.rnd() * items.length)]!;
  }

  async startDevice(d: Device): Promise<void> {
    const peer = new Uint8Array(16);
    for (let i = 0; i < 16; i++) peer[i] = Math.floor(this.rnd() * 256);
    d.rec = new Recorder(this.max);
    await d.manager.start({ version: 1, tag: new Uint8Array(8), peer }, d.rec);
    d.running = true;
  }

  async stopDevice(d: Device): Promise<void> {
    d.running = false;
    await d.manager.stop();
    for (const [key, id] of [...this.sightings]) {
      const [i, j, name] = key.split(">");
      if (Number(i) === d.index) this.sightings.delete(key);
      else if (Number(j) === d.index) {
        this.sightings.delete(key);
        this.linkOf(this.devices[Number(i)]!, name!).events?.lost(id);
      }
    }
  }

  linkOf(d: Device, name: string): NetLink {
    return d.links.find((l) => l.name === name)!;
  }

  see(i: Device, j: Device, name: string): void {
    if (!i.running || !j.running || i === j) return;
    const key = `${i.index}>${j.index}>${name}`;
    this.sightings.set(key, j.id);
    const rssi = this.rnd() < 0.5 ? undefined : -40 - Math.floor(this.rnd() * 60);
    this.linkOf(i, name).events?.found({ peer: j.id, link: name, address: j.index, rssi });
  }

  unsee(key: string): void {
    const id = this.sightings.get(key)!;
    this.sightings.delete(key);
    const [i, , name] = key.split(">");
    this.linkOf(this.devices[Number(i)]!, name!).events?.lost(id);
  }

  dialOk(dial: Dial): void {
    this.dials.splice(this.dials.indexOf(dial), 1);
    const target = this.devices.find((d) => d.running && d.id === dial.target);
    const targetLink = target && this.linkOf(target, dial.from.name);
    if (!target || !targetLink?.events) {
      dial.reject(new Error("no answer"));
      return;
    }
    const mine = new NetEnd(this, dial.from.device, dial.target, dial.from.name);
    const theirs = new NetEnd(this, target, dial.from.device.id, dial.from.name);
    mine.other = theirs;
    theirs.other = mine;
    dial.resolve(mine);
    this.pending.push(() => {
      if (targetLink.events) targetLink.events.incoming(theirs);
      else void theirs.close();
    });
  }

  dialFail(dial: Dial): void {
    this.dials.splice(this.dials.indexOf(dial), 1);
    dial.reject(new Error("connect failed"));
  }

  deliverOne(): void {
    const index = Math.floor(this.rnd() * this.pending.length);
    const [job] = this.pending.splice(index, 1);
    job!();
  }

  quiet(): boolean {
    return this.pending.length === 0 && this.dials.length === 0;
  }

  /** Delivers everything in flight (dials succeed with the given chance) until nothing is left. */
  async settle(okChance: number): Promise<void> {
    for (let guard = 0; guard < 100000; guard++) {
      await flush();
      if (this.quiet()) return;
      if (this.pending.length > 0 && (this.dials.length === 0 || this.rnd() < 0.5)) this.deliverOne();
      else {
        const dial = this.pick(this.dials);
        if (this.rnd() < okChance) this.dialOk(dial);
        else this.dialFail(dial);
      }
    }
    throw new Error("network did not settle");
  }

  /** Checks that hold after every step. */
  checkAlways(): void {
    for (const d of this.devices) {
      assert.deepEqual(d.rec.violations, [], `device ${d.index}`);
      assert.ok(d.rec.open.size <= this.max, `device ${d.index} over maxConnections`);
      const peers = new Set<string>();
      for (const c of d.rec.open) {
        assert.ok(!peers.has(c.peer), `device ${d.index} holds two channels to ${c.peer}`);
        peers.add(c.peer);
      }
      if (!d.running) assert.equal(d.rec.open.size, 0, `stopped device ${d.index} holds a channel`);
    }
  }

  /** Checks that hold when nothing is in flight: both sides hold the same channel, nothing leaks. */
  checkQuiet(): void {
    const held = new Set<Channel>();
    for (const d of this.devices) {
      for (const c of d.rec.open) {
        const end = underlyingChannel(c) as NetEnd | undefined;
        assert.ok(end, "reported channel has a link channel under it");
        assert.ok(!end.closed, `device ${d.index} reports a closed channel as open`);
        held.add(end);
      }
    }
    for (const end of this.ends) {
      if (end.closed) continue;
      assert.ok(held.has(end), `device ${end.owner.index} has an open channel to ${end.peer} it does not report`);
      assert.ok(!end.other.closed, "one end open, the other closed, with nothing in flight");
      assert.ok(held.has(end.other), "the two devices do not agree on the channel");
    }
  }
}

async function runRandom(seed: number, deviceCount: number, max: number, steps: number): Promise<void> {
  const rnd = mulberry32(seed);
  const net = new Net(deviceCount, max, rnd);
  for (const d of net.devices) await net.startDevice(d);

  const ops: [number, () => Promise<void> | void][] = [
    [20, () => net.see(net.pick(net.devices), net.pick(net.devices), net.pick(["ble", "wifi"]))],
    [4, () => {
      if (net.sightings.size > 0) net.unsee(net.pick([...net.sightings.keys()]));
    }],
    [15, () => {
      if (net.dials.length > 0) net.dialOk(net.pick(net.dials));
    }],
    [4, () => {
      if (net.dials.length > 0) net.dialFail(net.pick(net.dials));
    }],
    [15, () => {
      if (net.pending.length > 0) net.deliverOne();
    }],
    [3, () => {
      const open = net.ends.filter((e) => !e.closed);
      if (open.length > 0) void net.pick(open).close();
    }],
    [12, () => net.clock.advance(Math.floor(rnd() * 4000))],
    [0.5, async () => {
      const d = net.pick(net.devices);
      if (d.running) await net.stopDevice(d);
      else await net.startDevice(d);
    }],
    [2, () => net.settle(0.8)],
  ];
  const total = ops.reduce((sum, [w]) => sum + w, 0);

  let step = 0;
  try {
    for (step = 0; step < steps; step++) {
      let r = rnd() * total;
      let op = ops[0]![1];
      for (const [weight, fn] of ops) {
        if (r < weight) {
          op = fn;
          break;
        }
        r -= weight;
      }
      await op();
      await flush();
      net.checkAlways();
      if (net.quiet()) net.checkQuiet();
    }

    // Liveness: everyone running and in range of everyone, every dial works.
    step = -1;
    for (const d of net.devices) if (!d.running) await net.startDevice(d);
    for (const i of net.devices) for (const j of net.devices) for (const name of ["ble", "wifi"]) net.see(i, j, name);
    for (let round = 0; round < 30; round++) {
      await net.settle(1);
      net.checkAlways();
      net.checkQuiet();
      await net.clock.advance(61000);
    }
    await net.settle(1);
    net.checkQuiet();
    for (const a of net.devices) {
      for (const b of net.devices) {
        if (a.index >= b.index) continue;
        const linked = a.rec.openTo(b.id) !== undefined;
        const roomOnBoth = a.rec.open.size < max && b.rec.open.size < max;
        assert.ok(linked || !roomOnBoth, `devices ${a.index} and ${b.index} both have room but are not connected`);
        assert.equal(linked, b.rec.openTo(a.id) !== undefined, "connected on one side only");
      }
    }

    // Stop everything: nothing left open, no timers left.
    step = -2;
    for (const d of net.devices) await net.stopDevice(d);
    await net.settle(1);
    net.checkAlways();
    assert.equal(net.clock.pending(), 0, "timers left after stop");
    assert.deepEqual(net.ends.filter((e) => !e.closed).length, 0, "channels left open after stop");
  } catch (error) {
    const where = step >= 0 ? `step ${step}` : step === -1 ? "liveness phase" : "stop phase";
    (error as Error).message = `seed ${seed}, ${where}: ${(error as Error).message}`;
    throw error;
  }
}

test("manager: randomized pair of managers keeps one agreed channel per peer", async () => {
  for (const seed of [1, 2, 3, 4]) await runRandom(seed, 2, 3, 3000);
});

test("manager: randomized four managers with maxConnections 2", async () => {
  for (const seed of [11, 12, 13]) await runRandom(seed, 4, 2, 3000);
});
