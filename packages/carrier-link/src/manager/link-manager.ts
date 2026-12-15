// LinkManager: runs every link at once and shows the core one face.
//
// Rules, in short (see docs/carrier-link-design.md, sections 2, 5 and 6):
//
// - One connection per peer at a time, whatever the number of links that
//   see it. The peer key is PeerSighting.peer (and Channel.peer).
// - Who dials: the side whose own peer bytes are smaller dials as soon as it
//   sees the peer. The other side waits dialWaitMs for an incoming channel,
//   then dials anyway. Peer bytes are compared as lowercase hex strings,
//   which orders them exactly as comparing the bytes would.
// - Keeping one channel: if two channels to the same peer exist at once, the
//   one dialed by the side with the smaller peer bytes is kept and the other
//   is closed. Both sides compute this the same way, so they keep the same
//   connection. Between two channels dialed by the same side, the newer one
//   is kept (that side only dials again once it thinks the older one is gone).
// - Best link: dial on the highest priority link that sees the peer; on
//   failure try the next one. When all fail, wait (1 s, doubling to 60 s)
//   and try again while some link still sees the peer. A connection resets
//   the wait. A channel that closes within quickCloseMs of opening counts as
//   a failure and waits one step before the next dial, so a peer that keeps
//   refusing us is not dialed in a tight loop.
// - No upgrade: once connected, the peer stays on that channel until it closes.
// - Limits: at most maxConnections peers are connected or being dialed. Other
//   peers wait and are dialed when a slot frees: strongest signal first among
//   peers with a known rssi, then oldest sighting first (a peer whose channel
//   just closed counts as newly sighted, so it does not jump the queue). An incoming channel
//   that would go over the limit is closed.
// - Unavailable: a link is "down" when its start() failed or it reported
//   unavailable. The set reports unavailable(reasons) once each time every
//   link becomes down. Recovery: a link that reported unavailable counts as
//   running again as soon as it reports found or incoming (the contract has no
//   "available again" event). A link whose start() failed is started again
//   every restartMs and counts as running when that start succeeds.

import type {
  Advert,
  Channel,
  Link,
  LinkEvents,
  LinkSet,
  LinkSetEvents,
  PeerSighting,
} from "../../../../src/link.js";
import { systemClock, type Clock } from "../clock.js";

export interface LinkManagerOptions {
  /** Time and timers. Defaults to the real clock. */
  clock?: Clock;
  /** How long the larger side waits for an incoming channel before dialing. Default 3000. */
  dialWaitMs?: number;
  /** Most peers connected or being dialed at once. Default 3. */
  maxConnections?: number;
  /** First wait after every link failed to connect to a peer. Default 1000. */
  backoffStartMs?: number;
  /** Longest wait between attempts for one peer. Default 60000. */
  backoffMaxMs?: number;
  /** A channel that closes sooner than this after opening counts as a failed attempt. Default 1000. */
  quickCloseMs?: number;
  /** How often to start again a link whose start() failed. Default 30000. */
  restartMs?: number;
}

type Settings = Required<Omit<LinkManagerOptions, "clock">>;

const DEFAULTS: Settings = {
  dialWaitMs: 3000,
  maxConnections: 3,
  backoffStartMs: 1000,
  backoffMaxMs: 60000,
  quickCloseMs: 1000,
  restartMs: 30000,
};

/** Who opened a channel: our own connect(), or the other side (incoming). */
type Dialer = "us" | "them";

const underlying = new WeakMap<Channel, Channel>();

/** The link's own channel under a channel the manager handed out. For tests and diagnostics. */
export function underlyingChannel(channel: Channel): Channel | undefined {
  return underlying.get(channel);
}

export class LinkManager implements LinkSet {
  private readonly links: readonly Link[];
  private readonly clock: Clock;
  private readonly settings: Settings;
  private session: Session | undefined;

  constructor(links: readonly Link[], options: LinkManagerOptions = {}) {
    const names = new Set<string>();
    for (const link of links) {
      if (names.has(link.name)) throw new Error(`two links named "${link.name}"`);
      names.add(link.name);
    }
    this.links = [...links];
    this.clock = options.clock ?? systemClock;
    const settings: Settings = { ...DEFAULTS };
    for (const key of Object.keys(DEFAULTS) as (keyof Settings)[]) {
      const value = options[key];
      if (value !== undefined) settings[key] = value;
    }
    if (settings.maxConnections < 1) throw new Error("maxConnections must be at least 1");
    this.settings = settings;
  }

  async start(advert: Advert, events: LinkSetEvents): Promise<void> {
    if (this.session) throw new Error("LinkManager is already started");
    const session = new Session(this.links, advert, events, this.settings, this.clock);
    this.session = session;
    await session.start();
  }

  async stop(): Promise<void> {
    const session = this.session;
    if (!session) return;
    this.session = undefined;
    await session.stop();
  }
}

/** One channel the manager knows about, kept or not. */
class ChannelRecord {
  closed = false;
  wrapper: ManagedChannel | undefined;
  readonly openedAt: number;

  constructor(
    readonly raw: Channel,
    readonly dialer: Dialer,
    readonly key: string,
    now: number,
  ) {
    this.openedAt = now;
  }
}

/**
 * What the core gets. It owns the close notification, so the manager can
 * tell the core a channel is finished at the exact moment it stops counting
 * it, even before the link reports the close.
 */
class ManagedChannel implements Channel {
  private closeHandler: ((error?: Error) => void) | undefined;
  private finished = false;
  private finishError: Error | undefined;

  constructor(
    private readonly record: ChannelRecord,
    private readonly onCoreClose: (record: ChannelRecord) => Promise<void>,
  ) {
    underlying.set(this, record.raw);
  }

  get peer(): string {
    return this.record.key;
  }

  get link(): string {
    return this.record.raw.link;
  }

  send(message: Uint8Array): Promise<void> {
    if (this.finished) return Promise.reject(new Error("channel is closed"));
    return this.record.raw.send(message);
  }

  onMessage(handler: (message: Uint8Array) => void): void {
    this.record.raw.onMessage(handler);
  }

  onClose(handler: (error?: Error) => void): void {
    if (this.finished) {
      const error = this.finishError;
      queueMicrotask(() => handler(error));
      return;
    }
    this.closeHandler = handler;
  }

  close(): Promise<void> {
    return this.onCoreClose(this.record);
  }

  /** Called by the manager, once, when this channel stops counting. */
  finish(error?: Error): void {
    if (this.finished) return;
    this.finished = true;
    this.finishError = error;
    const handler = this.closeHandler;
    this.closeHandler = undefined;
    handler?.(error);
  }
}

interface DialAttempt {
  tried: Set<string>;
}

interface PeerState {
  key: string;
  /** Latest sighting per link name that currently sees the peer. */
  sightings: Map<string, PeerSighting>;
  /** Order in which the peer was first seen (since it was last lost). */
  seenSeq: number;
  /** The channel reported to the core. */
  held: ChannelRecord | undefined;
  /** An incoming channel kept aside while our own dial, which wins, is running. */
  parked: ChannelRecord | undefined;
  dial: DialAttempt | undefined;
  waitTimer: unknown;
  backoffTimer: unknown;
  /** Wants a dial and waits for a free slot. */
  ready: boolean;
  backoffMs: number;
}

interface LinkState {
  link: Link;
  index: number;
  state: "starting" | "running" | "failed";
  /** Bumped at each start so events from an earlier start are ignored. */
  epoch: number;
  down: boolean;
  reason: string | undefined;
  startFailed: boolean;
  startFailReason: string | undefined;
  restartTimer: unknown;
}

/** Everything belonging to one start()...stop(). Thrown away on stop. */
class Session {
  private stopped = false;
  private readonly own: string;
  private readonly peers = new Map<string, PeerState>();
  private readonly timers = new Set<unknown>();
  private readonly linkStates: LinkState[];
  private seq = 0;
  private allDownReported = false;
  private pumpQueued = false;

  constructor(
    links: readonly Link[],
    private readonly advert: Advert,
    private readonly events: LinkSetEvents,
    private readonly settings: Settings,
    private readonly clock: Clock,
  ) {
    this.own = toHex(advert.peer);
    this.linkStates = links.map((link, index) => ({
      link,
      index,
      state: "starting",
      epoch: 0,
      down: false,
      reason: undefined,
      startFailed: false,
      startFailReason: undefined,
      restartTimer: undefined,
    }));
  }

  async start(): Promise<void> {
    await Promise.all(this.linkStates.map((ls) => this.startLink(ls)));
    if (!this.stopped) this.checkAllDown();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const handle of this.timers) this.clock.clearTimeout(handle);
    this.timers.clear();
    const closes: Promise<void>[] = [];
    for (const st of this.peers.values()) {
      if (st.held) closes.push(this.retire(st.held));
      if (st.parked) closes.push(this.retire(st.parked));
      st.held = undefined;
      st.parked = undefined;
      st.dial = undefined;
    }
    this.peers.clear();
    await Promise.allSettled(closes);
    await Promise.allSettled(
      this.linkStates.map(async (ls) => {
        ls.epoch++;
        await ls.link.stop();
      }),
    );
  }

  // ---- links ----

  private async startLink(ls: LinkState): Promise<void> {
    const epoch = ++ls.epoch;
    ls.state = "starting";
    const live = () => !this.stopped && ls.epoch === epoch && ls.state !== "failed";
    const events: LinkEvents = {
      found: (sighting) => {
        if (live()) this.onFound(ls, sighting);
      },
      lost: (peer) => {
        if (live()) this.onLost(ls, peer);
      },
      incoming: (channel) => {
        if (live()) this.onIncoming(ls, channel);
        else void safeClose(channel);
      },
      unavailable: (reason) => {
        if (live()) this.markDown(ls, reason);
      },
    };
    try {
      await ls.link.start(this.advert, events);
    } catch (error) {
      if (this.stopped || ls.epoch !== epoch) return;
      ls.state = "failed";
      const reason = `start failed: ${errorText(error)}`;
      ls.startFailed = true;
      ls.startFailReason = reason;
      this.markDown(ls, reason);
      ls.restartTimer = this.later(this.settings.restartMs, () => {
        ls.restartTimer = undefined;
        void this.startLink(ls);
      });
      return;
    }
    if (this.stopped || ls.epoch !== epoch) return;
    ls.state = "running";
    if (ls.startFailed) {
      ls.startFailed = false;
      if (ls.down && ls.reason === ls.startFailReason) this.recover(ls);
    }
  }

  private markDown(ls: LinkState, reason: string): void {
    ls.down = true;
    ls.reason = reason;
    this.checkAllDown();
  }

  private recover(ls: LinkState): void {
    if (!ls.down) return;
    ls.down = false;
    ls.reason = undefined;
    if (this.allDownReported && !this.allDown()) this.allDownReported = false;
  }

  private allDown(): boolean {
    return this.linkStates.every((ls) => ls.down);
  }

  private checkAllDown(): void {
    if (this.allDownReported || !this.allDown()) return;
    this.allDownReported = true;
    const reasons: Record<string, string> = {};
    for (const ls of this.linkStates) reasons[ls.link.name] = ls.reason ?? "unavailable";
    this.events.unavailable(reasons);
  }

  // ---- link events ----

  private onFound(ls: LinkState, sighting: PeerSighting): void {
    this.recover(ls);
    if (sighting.peer.toLowerCase() === this.own) return;
    const st = this.peerState(sighting.peer);
    if (st.sightings.size === 0) st.seenSeq = ++this.seq;
    st.sightings.set(ls.link.name, sighting);
    this.kick(st);
    this.pump();
  }

  private onLost(ls: LinkState, peer: string): void {
    const st = this.peers.get(peer);
    if (!st || !st.sightings.delete(ls.link.name)) return;
    if (st.sightings.size > 0) return;
    // No link sees the peer any more: forget it.
    this.cancel(st.waitTimer);
    this.cancel(st.backoffTimer);
    st.waitTimer = undefined;
    st.backoffTimer = undefined;
    st.ready = false;
    st.backoffMs = this.settings.backoffStartMs;
    if (st.dial) {
      // Its result, if any, is closed when it arrives.
      st.dial = undefined;
      const parked = st.parked;
      if (parked) {
        // A working connection the peer opened to us. Keep it.
        st.parked = undefined;
        this.hold(st, parked);
      }
    }
    this.dropIfIdle(st);
    this.pump();
  }

  private onIncoming(ls: LinkState, raw: Channel): void {
    this.recover(ls);
    const key = raw.peer;
    if (key.toLowerCase() === this.own) {
      void safeClose(raw);
      return;
    }
    const st = this.peerState(key);
    const rec = this.record(raw, "them", key);
    // The channel the other side dialed wins when the other side is the smaller one.
    const theirsWins = this.own > key.toLowerCase();
    if (st.held) {
      if (st.held.dialer === "them" || theirsWins) {
        const old = st.held;
        st.held = undefined;
        void this.retire(old);
        this.hold(st, rec);
      } else {
        void this.retire(rec);
      }
      return;
    }
    if (st.dial) {
      if (theirsWins) {
        st.dial = undefined;
        this.hold(st, rec);
      } else {
        if (st.parked) void this.retire(st.parked);
        st.parked = rec;
      }
      return;
    }
    if (this.slotsUsed() >= this.settings.maxConnections) {
      void this.retire(rec);
      this.dropIfIdle(st);
      return;
    }
    this.hold(st, rec);
  }

  // ---- channels ----

  private record(raw: Channel, dialer: Dialer, key: string): ChannelRecord {
    const rec = new ChannelRecord(raw, dialer, key, this.clock.now());
    raw.onClose((error) => this.closed(rec, error));
    return rec;
  }

  /** Report a channel to the core as the one connection to its peer. */
  private hold(st: PeerState, rec: ChannelRecord): void {
    st.held = rec;
    st.ready = false;
    st.backoffMs = this.settings.backoffStartMs;
    this.cancel(st.waitTimer);
    this.cancel(st.backoffTimer);
    st.waitTimer = undefined;
    st.backoffTimer = undefined;
    if (rec.closed) {
      // The link closed it before we got here (a link calls onClose at once when the handler
      // is set on a closed channel). The core never saw it, so there is nothing to tell it:
      // treat it as a short connection that ended.
      this.released(rec);
      return;
    }
    rec.wrapper = new ManagedChannel(rec, (r) => {
      const closing = this.retire(r);
      this.released(r);
      return closing;
    });
    this.events.connected(rec.wrapper);
  }

  /** Stop counting a channel and close it. The core is told at once. */
  private retire(rec: ChannelRecord): Promise<void> {
    if (rec.closed) return Promise.resolve();
    rec.closed = true;
    rec.wrapper?.finish();
    return safeClose(rec.raw);
  }

  /** The link reports that a channel closed. */
  private closed(rec: ChannelRecord, error?: Error): void {
    if (rec.closed) return;
    rec.closed = true;
    rec.wrapper?.finish(error);
    this.released(rec);
  }

  /** A channel stopped counting: free what it held. */
  private released(rec: ChannelRecord): void {
    if (this.stopped) return;
    const st = this.peers.get(rec.key);
    if (!st) return;
    if (st.parked === rec) {
      st.parked = undefined;
      return;
    }
    if (st.held !== rec) return;
    st.held = undefined;
    // It was served: among peers without rssi it now queues behind the others.
    st.seenSeq = ++this.seq;
    if (st.sightings.size === 0) {
      this.dropIfIdle(st);
    } else if (this.clock.now() - rec.openedAt < this.settings.quickCloseMs) {
      this.backoff(st);
    } else {
      this.kick(st);
    }
    this.pump();
  }

  // ---- dialing ----

  /** Start the normal path for a sighted peer that has nothing going on. */
  private kick(st: PeerState): void {
    if (
      st.sightings.size === 0 ||
      st.held ||
      st.dial ||
      st.ready ||
      st.waitTimer !== undefined ||
      st.backoffTimer !== undefined
    ) {
      return;
    }
    if (this.own < st.key.toLowerCase()) {
      st.ready = true;
      return;
    }
    st.waitTimer = this.later(this.settings.dialWaitMs, () => {
      st.waitTimer = undefined;
      this.makeReady(st);
    });
  }

  private makeReady(st: PeerState): void {
    if (this.peers.get(st.key) !== st) return;
    if (st.sightings.size === 0 || st.held || st.dial) return;
    st.ready = true;
    this.pump();
  }

  private backoff(st: PeerState): void {
    const delay = st.backoffMs;
    st.backoffMs = Math.min(delay * 2, this.settings.backoffMaxMs);
    st.backoffTimer = this.later(delay, () => {
      st.backoffTimer = undefined;
      this.makeReady(st);
    });
  }

  private slotsUsed(): number {
    let used = 0;
    for (const st of this.peers.values()) if (st.held || st.dial) used++;
    return used;
  }

  /**
   * Dial waiting peers while there are free slots. Runs a moment later, so
   * that a peer reported by several links at once is dialed on the best one.
   */
  private pump(): void {
    if (this.pumpQueued || this.stopped) return;
    this.pumpQueued = true;
    queueMicrotask(() => {
      this.pumpQueued = false;
      this.pumpNow();
    });
  }

  private pumpNow(): void {
    while (!this.stopped && this.slotsUsed() < this.settings.maxConnections) {
      let best: PeerState | undefined;
      for (const st of this.peers.values()) {
        if (st.ready && (!best || before(st, best))) best = st;
      }
      if (!best) return;
      best.ready = false;
      const attempt: DialAttempt = { tried: new Set() };
      best.dial = attempt;
      void this.runDial(best, attempt);
    }
  }

  private async runDial(st: PeerState, attempt: DialAttempt): Promise<void> {
    const current = () => !this.stopped && st.dial === attempt && this.peers.get(st.key) === st;
    for (;;) {
      if (!current()) return;
      const choice = this.pickLink(st, attempt.tried);
      if (!choice) break;
      attempt.tried.add(choice.link.name);
      let raw: Channel;
      try {
        raw = await choice.link.connect(choice.sighting);
      } catch {
        continue;
      }
      if (!current()) {
        // Lost, stopped, or replaced by an incoming channel while we dialed.
        await safeClose(raw);
        return;
      }
      st.dial = undefined;
      const rec = this.record(raw, "us", st.key);
      const parked = st.parked;
      if (parked) {
        // Only the smaller side parks, and its own dial wins.
        st.parked = undefined;
        void this.retire(parked);
      }
      this.hold(st, rec);
      return;
    }
    if (!current()) return;
    st.dial = undefined;
    const parked = st.parked;
    if (parked) {
      st.parked = undefined;
      this.hold(st, parked);
      return;
    }
    this.backoff(st);
    this.pump();
  }

  private pickLink(
    st: PeerState,
    tried: Set<string>,
  ): { link: Link; sighting: PeerSighting } | undefined {
    let best: { ls: LinkState; sighting: PeerSighting } | undefined;
    for (const ls of this.linkStates) {
      if (ls.state === "failed" || tried.has(ls.link.name)) continue;
      const sighting = st.sightings.get(ls.link.name);
      if (!sighting) continue;
      if (!best || ls.link.priority > best.ls.link.priority) best = { ls, sighting };
    }
    return best && { link: best.ls.link, sighting: best.sighting };
  }

  // ---- bookkeeping ----

  private peerState(key: string): PeerState {
    let st = this.peers.get(key);
    if (!st) {
      st = {
        key,
        sightings: new Map(),
        seenSeq: 0,
        held: undefined,
        parked: undefined,
        dial: undefined,
        waitTimer: undefined,
        backoffTimer: undefined,
        ready: false,
        backoffMs: this.settings.backoffStartMs,
      };
      this.peers.set(key, st);
    }
    return st;
  }

  private dropIfIdle(st: PeerState): void {
    if (st.sightings.size > 0 || st.held || st.parked || st.dial) return;
    this.cancel(st.waitTimer);
    this.cancel(st.backoffTimer);
    if (this.peers.get(st.key) === st) this.peers.delete(st.key);
  }

  private later(ms: number, fn: () => void): unknown {
    const handle = this.clock.setTimeout(() => {
      this.timers.delete(handle);
      if (!this.stopped) fn();
    }, ms);
    this.timers.add(handle);
    return handle;
  }

  private cancel(handle: unknown): void {
    if (handle === undefined) return;
    this.clock.clearTimeout(handle);
    this.timers.delete(handle);
  }
}

/** Queue order: known rssi first, strongest first; then oldest sighting. */
function before(a: PeerState, b: PeerState): boolean {
  const ra = bestRssi(a);
  const rb = bestRssi(b);
  if (ra !== undefined && rb === undefined) return true;
  if (ra === undefined && rb !== undefined) return false;
  if (ra !== undefined && rb !== undefined && ra !== rb) return ra > rb;
  return a.seenSeq < b.seenSeq;
}

function bestRssi(st: PeerState): number | undefined {
  let best: number | undefined;
  for (const s of st.sightings.values()) {
    if (s.rssi !== undefined && (best === undefined || s.rssi > best)) best = s.rssi;
  }
  return best;
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function safeClose(channel: Channel): Promise<void> {
  try {
    await channel.close();
  } catch {
    // Already broken; nothing more to do.
  }
}
