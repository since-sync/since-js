// Small scripted fakes for the LinkManager tests. Each test decides exactly
// when a peer is found or lost, when a channel comes in, and when a dial
// succeeds, fails or a channel closes.

import type {
  Advert,
  Channel,
  Link,
  LinkEvents,
  LinkSetEvents,
  PeerSighting,
} from "../../../src/link.js";
import type { Clock } from "../src/clock.js";

/** Lets every queued promise job and callback run. */
export function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export class ManualClock implements Clock {
  private t = 0;
  private nextId = 0;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  now(): number {
    return this.t;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.nextId;
    this.timers.set(id, { at: this.t + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  pending(): number {
    return this.timers.size;
  }

  /** Moves time forward, running due timers in order and letting promises settle after each. */
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      let nextId: number | undefined;
      let next: { at: number; fn: () => void } | undefined;
      for (const [id, timer] of this.timers) {
        if (timer.at <= end && (!next || timer.at < next.at || (timer.at === next.at && id < nextId!))) {
          next = timer;
          nextId = id;
        }
      }
      if (!next || nextId === undefined) break;
      this.timers.delete(nextId);
      this.t = next.at;
      next.fn();
      await flush();
    }
    this.t = end;
    await flush();
  }
}

export class FakeChannel implements Channel {
  closed = false;
  closedBy: "local" | "remote" | undefined;
  readonly sent: Uint8Array[] = [];
  private closeHandler: ((error?: Error) => void) | undefined;
  private notified = false;

  constructor(
    readonly peer: string,
    readonly link: string,
  ) {}

  async send(message: Uint8Array): Promise<void> {
    if (this.closed) throw new Error("closed");
    this.sent.push(message);
  }

  onMessage(): void {}

  private endError: Error | undefined;

  /** Like every real link: a handler set after the close is called at once, with the same error. */
  onClose(handler: (error?: Error) => void): void {
    this.closeHandler = handler;
    if (this.closed && !this.notified) {
      this.notified = true;
      handler(this.endError);
    }
  }

  async close(): Promise<void> {
    this.end("local");
  }

  /** The other side or the radio broke the connection. */
  remoteClose(error = new Error("connection lost")): void {
    this.end("remote", error);
  }

  private end(by: "local" | "remote", error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closedBy = by;
    this.endError = error;
    queueMicrotask(() => {
      if (this.notified || !this.closeHandler) return;
      this.notified = true;
      this.closeHandler(error);
    });
  }
}

interface PendingConnect {
  sighting: PeerSighting;
  resolve: (channel: Channel) => void;
  reject: (error: Error) => void;
}

/** A link driven entirely by the test. */
export class ScriptLink implements Link {
  readonly maxMessage = 1024;
  events: LinkEvents | undefined;
  advert: Advert | undefined;
  starts = 0;
  stops = 0;
  startError: Error | undefined;
  readonly connects: PendingConnect[] = [];
  readonly dialed: string[] = [];

  constructor(
    readonly name: string,
    readonly priority: number,
  ) {}

  async start(advert: Advert, events: LinkEvents): Promise<void> {
    this.starts++;
    this.advert = advert;
    this.events = events;
    if (this.startError) throw this.startError;
  }

  async stop(): Promise<void> {
    this.stops++;
  }

  connect(sighting: PeerSighting): Promise<Channel> {
    this.dialed.push(sighting.peer);
    return new Promise((resolve, reject) => this.connects.push({ sighting, resolve, reject }));
  }

  found(peer: string, rssi?: number): void {
    this.events!.found({ peer, link: this.name, address: { peer }, rssi });
  }

  lost(peer: string): void {
    this.events!.lost(peer);
  }

  incoming(peer: string): FakeChannel {
    const channel = new FakeChannel(peer, this.name);
    this.events!.incoming(channel);
    return channel;
  }

  unavailable(reason: string): void {
    this.events!.unavailable(reason);
  }

  /** Completes the oldest pending connect (or the one for peer) with a new channel. */
  succeed(peer?: string): FakeChannel {
    const pending = this.take(peer);
    const channel = new FakeChannel(pending.sighting.peer, this.name);
    pending.resolve(channel);
    return channel;
  }

  fail(peer?: string, message = "connect failed"): void {
    this.take(peer).reject(new Error(message));
  }

  private take(peer?: string): PendingConnect {
    const index = peer === undefined ? 0 : this.connects.findIndex((c) => c.sighting.peer === peer);
    if (index < 0 || index >= this.connects.length) throw new Error(`no pending connect for ${peer ?? "anyone"}`);
    return this.connects.splice(index, 1)[0]!;
  }
}

/** Records what the manager tells the core, and checks one channel per peer as it goes. */
export class Recorder implements LinkSetEvents {
  readonly channels: Channel[] = [];
  readonly open = new Set<Channel>();
  readonly unavailableCalls: Record<string, string>[] = [];
  readonly closeErrors = new Map<Channel, Error | undefined>();

  constructor(private readonly maxConnections = Infinity) {}

  /** Rule breaks seen, kept as well as thrown, since a throw inside the manager may be swallowed. */
  readonly violations: string[] = [];

  private violation(message: string): never {
    this.violations.push(message);
    throw new Error(message);
  }

  connected(channel: Channel): void {
    for (const other of this.open) {
      if (other.peer === channel.peer) this.violation(`second open channel to ${channel.peer}`);
    }
    if (this.open.size >= this.maxConnections) this.violation("over maxConnections");
    this.channels.push(channel);
    this.open.add(channel);
    channel.onClose((error) => {
      if (!this.open.has(channel)) this.violation("onClose called twice");
      this.open.delete(channel);
      this.closeErrors.set(channel, error);
    });
  }

  unavailable(reasons: Record<string, string>): void {
    this.unavailableCalls.push(reasons);
  }

  openTo(peer: string): Channel | undefined {
    for (const c of this.open) if (c.peer === peer) return c;
    return undefined;
  }
}

export function hexAdvert(peerHex: string): Advert {
  const peer = new Uint8Array(16);
  for (let i = 0; i < 16; i++) peer[i] = parseInt(peerHex.slice(i * 2, i * 2 + 2), 16);
  return { version: 1, tag: new Uint8Array(8), peer };
}

/** A 32-character hex peer id made from one repeated byte, for readable tests. */
export function pid(byte: number): string {
  return byte.toString(16).padStart(2, "0").repeat(16);
}
