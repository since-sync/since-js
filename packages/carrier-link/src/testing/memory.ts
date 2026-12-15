// A link that lives entirely in memory, for tests of everything above the radio.
//
// Links attached to one MemoryHub find each other only when their tags match.
// Messages arrive whole and in order. The hub can pull two peers apart and put
// them back, and can switch a link off, so failure paths can be tested without
// phones.
//
// Details worth knowing:
// - Empty messages are refused by send(), like every real link in this package.
// - send() resolves when the message has been handed to the other side's
//   handler. At most `queueLimit` messages wait in the queue; a sender that
//   goes past that waits (backpressure).
// - Delivery takes `hub.delayMs` per message (zero by default: just one
//   microtask turn). A positive delay uses a timer that is cleared on close.
// - close() lets already-queued messages arrive first, then closes both sides
//   without an error. Closing because of a failure (separate, unavailable,
//   stop) drops queued messages and closes at once.
// - A message that arrives before onMessage is set is kept and handed over
//   when the handler is set. The same goes for a close.
// - If an onMessage handler throws, the channel closes with that error.

import type { Advert, Channel, Link, LinkEvents, PeerSighting } from "../../../../src/link.js";
import { peerHex, tagsEqual } from "../wire/advert.js";

export interface MemoryHubOptions {
  /** Milliseconds each message takes to cross. Default 0. Can be changed at any time. */
  delayMs?: number;
}

export interface MemoryLinkOptions {
  name?: string;
  priority?: number;
  maxMessage?: number;
  /** How many messages may wait to be delivered before send() waits. Default 8. */
  queueLimit?: number;
}

type Pending = { message: Uint8Array; resolve: () => void; reject: (e: Error) => void };
type SpaceWaiter = { resolve: () => void; reject: (e: Error) => void };

class MemoryChannel implements Channel {
  readonly peer: string;
  readonly link: string;
  remote!: MemoryChannel;

  private handler: ((message: Uint8Array) => void) | null = null;
  private inbox: Uint8Array[] = [];
  private closeHandler: ((error?: Error) => void) | null = null;
  private closed = false;
  private closing = false;
  private closeError: Error | undefined;
  private closeNotified = false;

  private queue: Pending[] = [];
  private spaceWaiters: SpaceWaiter[] = [];
  private drainWaiters: Array<() => void> = [];
  private pumping = false;
  private cancelWait: (() => void) | null = null;

  constructor(
    readonly owner: MemoryLink,
    readonly other: MemoryLink,
  ) {
    this.peer = other.peerId as string;
    this.link = owner.name;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async send(message: Uint8Array): Promise<void> {
    if (this.closed || this.closing) throw new Error("channel is closed");
    if (message.length === 0) throw new RangeError("empty messages are not allowed");
    if (message.length > this.owner.maxMessage) {
      throw new RangeError(`message of ${message.length} bytes is over maxMessage ${this.owner.maxMessage}`);
    }
    const copy = message.slice();
    while (this.queue.length >= this.owner.queueLimit) {
      await new Promise<void>((resolve, reject) => this.spaceWaiters.push({ resolve, reject }));
      if (this.closed || this.closing) throw new Error("channel is closed");
    }
    await new Promise<void>((resolve, reject) => {
      this.queue.push({ message: copy, resolve, reject });
      void this.pump();
    });
  }

  onMessage(handler: (message: Uint8Array) => void): void {
    this.handler = handler;
    const waiting = this.inbox;
    this.inbox = [];
    for (const m of waiting) this.deliver(m);
  }

  onClose(handler: (error?: Error) => void): void {
    this.closeHandler = handler;
    if (this.closed) this.notifyClosed();
  }

  /** Lets queued messages arrive, then closes both sides without an error. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closing = true;
    await new Promise<void>((resolve) => {
      if (this.queue.length === 0 && !this.pumping) resolve();
      else this.drainWaiters.push(resolve);
    });
    this.closeNow();
  }

  /** Closes both sides at once, dropping anything queued. */
  closeNow(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = error;
    this.owner.forget(this);
    const failure = error ?? new Error("channel is closed");
    for (const p of this.queue.splice(0)) p.reject(failure);
    for (const w of this.spaceWaiters.splice(0)) w.reject(failure);
    for (const d of this.drainWaiters.splice(0)) d();
    this.cancelWait?.();
    this.notifyClosed();
    this.remote.closeNow(error);
  }

  /** Called by the other side to hand us a message. */
  receive(message: Uint8Array): void {
    if (this.closed) return;
    if (this.handler) this.deliver(message);
    else this.inbox.push(message);
  }

  private deliver(message: Uint8Array): void {
    try {
      this.handler?.(message);
    } catch (e) {
      this.closeNow(e instanceof Error ? e : new Error(String(e)));
    }
  }

  private notifyClosed(): void {
    if (this.closeNotified || !this.closeHandler) return;
    this.closeNotified = true;
    this.closeHandler(this.closeError);
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length > 0 && !this.closed) {
        await this.crossingTime();
        if (this.closed) break;
        const item = this.queue.shift() as Pending;
        this.spaceWaiters.shift()?.resolve();
        this.remote.receive(item.message);
        item.resolve();
      }
    } finally {
      this.pumping = false;
      for (const d of this.drainWaiters.splice(0)) d();
    }
  }

  private crossingTime(): Promise<void> {
    const ms = this.owner.hub.delayMs;
    if (ms <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.cancelWait = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.cancelWait = done;
    });
  }
}

export class MemoryLink implements Link {
  readonly name: string;
  readonly priority: number;
  readonly maxMessage: number;
  readonly queueLimit: number;

  /** Hex of this link's current peer id, or null when not started. */
  peerId: string | null = null;
  advert: Advert | null = null;
  events: LinkEvents | null = null;
  available = true;
  unavailableReason = "unavailable";
  generation = 0;
  private channels = new Set<MemoryChannel>();

  constructor(
    readonly hub: MemoryHub,
    options: MemoryLinkOptions = {},
  ) {
    this.name = options.name ?? "memory";
    this.priority = options.priority ?? 1;
    this.maxMessage = options.maxMessage ?? 256 * 1024;
    this.queueLimit = options.queueLimit ?? 8;
    if (this.queueLimit < 1) throw new RangeError("queueLimit must be at least 1");
    hub.attach(this);
  }

  get started(): boolean {
    return this.events !== null;
  }

  async start(advert: Advert, events: LinkEvents): Promise<void> {
    if (this.events) throw new Error("link is already started");
    this.advert = { version: advert.version, tag: advert.tag.slice(), peer: advert.peer.slice() };
    this.peerId = peerHex(advert.peer);
    this.events = events;
    this.generation++;
    if (!this.available) this.emit((e) => e.unavailable(this.unavailableReason));
    this.hub.refresh();
  }

  async stop(): Promise<void> {
    if (!this.events) return;
    for (const c of [...this.channels]) c.closeNow();
    this.events = null;
    this.advert = null;
    this.peerId = null;
    this.generation++;
    this.hub.refresh();
  }

  async connect(sighting: PeerSighting): Promise<Channel> {
    if (!this.events) throw new Error(`${this.name} is not started`);
    if (!this.available) throw new Error(`${this.name} is unavailable: ${this.unavailableReason}`);
    const target = this.hub.findByPeer(sighting.peer);
    if (!target || !this.hub.canSee(this, target)) throw new Error(`peer ${sighting.peer} is not reachable`);
    const mine = new MemoryChannel(this, target);
    const theirs = new MemoryChannel(target, this);
    mine.remote = theirs;
    theirs.remote = mine;
    this.channels.add(mine);
    target.channels.add(theirs);
    // The other side gets its channel before we get ours, so it can set handlers first.
    (target.events as LinkEvents).incoming(theirs);
    return mine;
  }

  /** Channels this link has open to the given link. */
  channelsTo(other: MemoryLink): MemoryChannel[] {
    return [...this.channels].filter((c) => c.other === other);
  }

  allChannels(): MemoryChannel[] {
    return [...this.channels];
  }

  forget(channel: MemoryChannel): void {
    this.channels.delete(channel);
  }

  /** Calls the handler on a later microtask, and not at all if the link was stopped or restarted since. */
  emit(call: (events: LinkEvents) => void): void {
    const generation = this.generation;
    queueMicrotask(() => {
      if (this.events && this.generation === generation) call(this.events);
    });
  }
}

export class MemoryHub {
  delayMs: number;
  private links = new Set<MemoryLink>();
  private apart = new Map<MemoryLink, Set<MemoryLink>>();
  private reported = new Map<MemoryLink, Set<MemoryLink>>();
  private lastPeer = new Map<MemoryLink, string>();

  constructor(options: MemoryHubOptions = {}) {
    this.delayMs = options.delayMs ?? 0;
  }

  /** Makes a new link attached to this hub. */
  link(options: MemoryLinkOptions = {}): MemoryLink {
    return new MemoryLink(this, options);
  }

  attach(link: MemoryLink): void {
    this.links.add(link);
    this.reported.set(link, new Set());
  }

  /** Puts two peers out of range of each other. Their channels close with an error and both sides get `lost`. */
  separate(a: MemoryLink | string, b: MemoryLink | string): void {
    const [x, y] = [this.resolve(a), this.resolve(b)];
    this.pairSet(x).add(y);
    this.pairSet(y).add(x);
    const failure = new Error("peers are out of range");
    for (const c of x.channelsTo(y)) c.closeNow(failure);
    for (const c of y.channelsTo(x)) c.closeNow(failure);
    this.refresh();
  }

  /** Brings two separated peers back into range. Each side gets `found` again. */
  rejoin(a: MemoryLink | string, b: MemoryLink | string): void {
    const [x, y] = [this.resolve(a), this.resolve(b)];
    this.apart.get(x)?.delete(y);
    this.apart.get(y)?.delete(x);
    this.refresh();
  }

  /** Switches a link off: it fires `unavailable`, closes its channels with an error and stops seeing peers. */
  setUnavailable(link: MemoryLink, reason = "radio is off"): void {
    link.available = false;
    link.unavailableReason = reason;
    const failure = new Error(reason);
    for (const c of link.allChannels()) c.closeNow(failure);
    link.emit((e) => e.unavailable(reason));
    this.refresh();
  }

  /** Switches a link back on. Peers in range are found again. */
  setAvailable(link: MemoryLink): void {
    link.available = true;
    this.refresh();
  }

  isSeparated(a: MemoryLink, b: MemoryLink): boolean {
    return this.apart.get(a)?.has(b) ?? false;
  }

  findByPeer(peer: string): MemoryLink | undefined {
    for (const l of this.links) if (l.peerId === peer) return l;
    return undefined;
  }

  /** True when `from` can currently see `to`: both running, tags equal, not separated. */
  canSee(from: MemoryLink, to: MemoryLink): boolean {
    if (from === to || !from.started || !to.started || !from.available || !to.available) return false;
    if (this.isSeparated(from, to)) return false;
    return tagsEqual((from.advert as Advert).tag, (to.advert as Advert).tag);
  }

  /** Works out who can see whom and fires `found` or `lost` for every change. */
  refresh(): void {
    for (const x of this.links) {
      const seen = this.reported.get(x) as Set<MemoryLink>;
      for (const y of this.links) {
        if (x === y) continue;
        const should = this.canSee(x, y);
        const was = seen.has(y);
        if (should && !was) {
          seen.add(y);
          const sighting: PeerSighting = { peer: y.peerId as string, link: x.name, address: y.peerId };
          x.emit((e) => e.found(sighting));
        } else if (!should && was) {
          seen.delete(y);
          const peer = y.peerId ?? this.lastPeer.get(y);
          if (peer) x.emit((e) => e.lost(peer));
        }
      }
    }
    for (const l of this.links) {
      if (l.peerId) this.lastPeer.set(l, l.peerId);
    }
  }

  private resolve(x: MemoryLink | string): MemoryLink {
    if (typeof x !== "string") return x;
    const found = this.findByPeer(x);
    if (!found) throw new Error(`no started link has peer ${x}`);
    return found;
  }

  private pairSet(link: MemoryLink): Set<MemoryLink> {
    let s = this.apart.get(link);
    if (!s) this.apart.set(link, (s = new Set()));
    return s;
  }
}
