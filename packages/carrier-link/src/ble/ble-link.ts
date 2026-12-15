// A Link over Bluetooth Low Energy, written only against BleRadio.
// See README.md in this folder for the GATT layout and the flow.

import type { Advert, Channel, Link, LinkEvents, PeerSighting } from "../../../../src/link.js";
import { systemClock, type Clock } from "../clock.js";
import { Assembler, MAX_PACKET_SIZE, decodeAdvert, encodeAdvert, peerHex, tagsEqual } from "../wire/index.js";
import { BleChannel, type PacketPipe } from "./channel.js";
import {
  ATT_OVERHEAD,
  DEFAULT_LOST_AFTER_MS,
  DEFAULT_MAX_MESSAGE,
  MIN_MTU,
  NOT_OURS_MS,
  SERVICE_UUID,
} from "./constants.js";
import type { BleConnection, BleRadio, RadioState, SeenDevice } from "./radio.js";

export interface BleLinkOptions {
  radio: BleRadio;
  clock?: Clock;
  /** No sighting for this long means the peer is lost. Default 15000. */
  lostAfterMs?: number;
  /** Largest message send() accepts. Default 256 KiB. */
  maxMessage?: number;
  /** How long a device with a different tag is left alone. Default 10 minutes. */
  notOursMs?: number;
  /** Wait before probing a device again after a failed probe. Default 5000. */
  probeRetryMs?: number;
  /** How long a probe connection is kept open waiting for connect(). Default 10000. */
  probeHoldMs?: number;
}

/** What BleLink puts in PeerSighting.address. */
export interface BleAddress {
  radioId: string;
}

interface Known {
  radioId: string;
  peer: string;
  lastSeen: number;
  lastReported: number;
  rssi: number;
  probe?: BleConnection;
  probeSince: number;
}

interface Session {
  assembler: Assembler;
  channel?: BleChannel;
  bad: boolean;
}

function reasonFor(state: RadioState): string {
  switch (state) {
    case "poweredOff":
      return "Bluetooth is turned off";
    case "unauthorized":
      return "Bluetooth permission was refused";
    case "unsupported":
      return "This device does not support Bluetooth LE";
    default:
      return "Bluetooth is not available";
  }
}

/** The advert in these bytes, or undefined when they are not a readable advert. */
function readAdvert(bytes: Uint8Array): Advert | undefined {
  try {
    return decodeAdvert(bytes);
  } catch {
    return undefined;
  }
}

function packetSizeFor(mtu: number): number {
  return Math.min(MAX_PACKET_SIZE, Math.max(MIN_MTU, mtu) - ATT_OVERHEAD);
}

export class BleLink implements Link {
  readonly name = "ble";
  readonly priority = 10;
  readonly maxMessage: number;

  private readonly radio: BleRadio;
  private readonly clock: Clock;
  private readonly lostAfterMs: number;
  private readonly notOursMs: number;
  private readonly probeRetryMs: number;
  private readonly probeHoldMs: number;

  private started = false;
  private running = false;
  private generation = 0;
  private lastState: RadioState | undefined;
  private events: LinkEvents | undefined;
  private advert: Advert | undefined;
  private advertBytes = new Uint8Array(0);
  private ownPeer = "";
  private cleanups: Array<() => void> = [];
  private sweepTimer: unknown;

  private known = new Map<string, Known>();
  private probing = new Set<string>();
  private notOurs = new Map<string, number>();
  private retryAt = new Map<string, number>();
  private channels = new Set<BleChannel>();
  private sessions = new Map<string, Session>();

  constructor(options: BleLinkOptions) {
    this.radio = options.radio;
    this.clock = options.clock ?? systemClock;
    this.lostAfterMs = options.lostAfterMs ?? DEFAULT_LOST_AFTER_MS;
    this.maxMessage = options.maxMessage ?? DEFAULT_MAX_MESSAGE;
    this.notOursMs = options.notOursMs ?? NOT_OURS_MS;
    this.probeRetryMs = options.probeRetryMs ?? 5000;
    this.probeHoldMs = options.probeHoldMs ?? 10_000;
  }

  async start(advert: Advert, events: LinkEvents): Promise<void> {
    if (this.started) throw new Error("BleLink is already started");
    this.started = true;
    this.events = events;
    this.advert = advert;
    this.advertBytes = encodeAdvert(advert);
    this.ownPeer = peerHex(advert.peer);
    this.lastState = undefined;
    this.cleanups.push(
      this.radio.onStateChange((s) => this.handleState(s)),
      this.radio.onCentralConnected((id) => this.centralConnected(id)),
      this.radio.onWrite((ch, id, bytes) => this.centralWrote(ch, id, bytes)),
      this.radio.onCentralDisconnected((id) => this.centralGone(id)),
    );
    this.handleState(this.radio.state);
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    const closing = this.halt(undefined, false);
    for (const off of this.cleanups) off();
    this.cleanups = [];
    this.events = undefined;
    this.lastState = undefined;
    this.notOurs.clear();
    this.retryAt.clear();
    await Promise.all(closing);
  }

  async connect(sighting: PeerSighting): Promise<Channel> {
    if (!this.running) throw new Error(reasonFor(this.radio.state));
    const radioId = (sighting.address as Partial<BleAddress> | undefined)?.radioId;
    if (typeof radioId !== "string") throw new Error("Not a Bluetooth sighting");
    const generation = this.generation;

    const entry = this.known.get(radioId);
    let conn = entry?.probe;
    if (entry) entry.probe = undefined;
    if (!conn) conn = await this.radio.connect(radioId);
    const connection = conn;
    if (!this.running || generation !== this.generation) {
      connection.disconnect();
      throw new Error("Bluetooth stopped while connecting");
    }

    const pipe: PacketPipe = {
      packetSize: () => packetSizeFor(connection.mtu),
      write: (p) => connection.writeWithoutResponse("rx", p),
      release: () => connection.disconnect(),
    };
    const channel = this.newChannel(sighting.peer, pipe, new Assembler(this.maxMessage));
    connection.onDisconnect(() => channel.fail(new Error("Bluetooth connection lost"), false));
    try {
      await connection.subscribe("tx", (bytes) => channel.deliver(bytes));
      // The first message tells the other side who we are.
      await channel.send(this.advertBytes);
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      channel.fail(err, false);
      throw err;
    }
    return channel;
  }

  // Radio state

  private handleState(state: RadioState): void {
    if (!this.started) return;
    if (state === "poweredOn") {
      this.lastState = state;
      if (!this.running) this.begin();
      return;
    }
    if (this.running) void this.halt(reasonFor(state), true);
    if (this.lastState !== state) {
      this.lastState = state;
      this.events?.unavailable(reasonFor(state));
    }
  }

  private begin(): void {
    const advert = this.advert!;
    this.running = true;
    this.radio.setAdvertValue(this.advertBytes);
    this.radio.startAdvertising(SERVICE_UUID, advert.tag);
    this.radio.startScan(SERVICE_UUID, (d) => this.seen(d));
    this.scheduleSweep();
  }

  /** Looks for lost peers on a steady beat: one pending timer at a time. */
  private scheduleSweep(): void {
    const every = Math.max(100, Math.min(1000, Math.floor(this.lostAfterMs / 3)));
    this.sweepTimer = this.clock.setTimeout(() => {
      this.sweepTimer = undefined;
      this.sweep();
      if (this.running) this.scheduleSweep();
    }, every);
  }

  /** Stop everything the radio is doing. Returns the pending channel closes. */
  private halt(reason: string | undefined, reportLost: boolean): Promise<void>[] {
    const wasRunning = this.running;
    this.running = false;
    this.generation++;
    if (this.sweepTimer !== undefined) this.clock.clearTimeout(this.sweepTimer);
    this.sweepTimer = undefined;
    if (wasRunning) {
      this.radio.stopScan();
      this.radio.stopAdvertising();
    }
    this.probing.clear();
    const lost: string[] = [];
    for (const k of this.known.values()) {
      this.releaseProbe(k);
      lost.push(k.peer);
    }
    this.known.clear();
    this.sessions.clear();
    const closing: Promise<void>[] = [];
    for (const ch of [...this.channels]) {
      if (reason !== undefined) ch.fail(new Error(reason), true);
      else closing.push(ch.close());
    }
    this.channels.clear();
    if (reportLost) for (const peer of lost) this.events?.lost(peer);
    return closing;
  }

  // Scanning and probing

  private seen(device: SeenDevice): void {
    if (!this.running) return;
    const now = this.clock.now();
    const known = this.known.get(device.id);
    if (known) {
      known.lastSeen = now;
      known.rssi = device.rssi;
      if (now - known.lastReported >= 1000) this.report(known, now);
      return;
    }
    const blockedUntil = this.notOurs.get(device.id);
    if (blockedUntil !== undefined && blockedUntil > now) return;
    const retry = this.retryAt.get(device.id);
    if (retry !== undefined && retry > now) return;
    if (this.probing.has(device.id)) return;
    if (device.serviceData && device.serviceData.length > 0) {
      // The tag is right there: a different one means not ours, no need to connect.
      if (!tagsEqual(device.serviceData, this.advert!.tag)) return;
    }
    void this.probe(device);
  }

  private async probe(device: SeenDevice): Promise<void> {
    const generation = this.generation;
    this.probing.add(device.id);
    let conn: BleConnection | undefined;
    try {
      conn = await this.radio.connect(device.id);
      const bytes = await conn.read("advert");
      if (generation !== this.generation) {
        conn.disconnect();
        return;
      }
      const now = this.clock.now();
      const theirs = readAdvert(bytes);
      if (!theirs || !tagsEqual(theirs.tag, this.advert!.tag) || peerHex(theirs.peer) === this.ownPeer) {
        this.notOurs.set(device.id, now + this.notOursMs);
        conn.disconnect();
        return;
      }
      const entry: Known = {
        radioId: device.id,
        peer: peerHex(theirs.peer),
        lastSeen: now,
        lastReported: now,
        rssi: device.rssi,
        probe: conn,
        probeSince: now,
      };
      conn.onDisconnect(() => {
        if (entry.probe === conn) entry.probe = undefined;
      });
      this.known.set(device.id, entry);
      this.report(entry, now);
    } catch {
      conn?.disconnect();
      if (generation === this.generation) this.retryAt.set(device.id, this.clock.now() + this.probeRetryMs);
    } finally {
      if (generation === this.generation) this.probing.delete(device.id);
    }
  }

  private report(k: Known, now: number): void {
    k.lastReported = now;
    const address: BleAddress = { radioId: k.radioId };
    this.events?.found({ peer: k.peer, link: this.name, address, rssi: k.rssi });
  }

  private releaseProbe(k: Known): void {
    const conn = k.probe;
    k.probe = undefined;
    if (conn) conn.disconnect();
  }

  private sweep(): void {
    if (!this.running) return;
    const now = this.clock.now();
    for (const [id, k] of [...this.known]) {
      if (now - k.lastSeen >= this.lostAfterMs) {
        this.known.delete(id);
        this.releaseProbe(k);
        this.events?.lost(k.peer);
      } else if (k.probe && now - k.probeSince >= this.probeHoldMs) {
        this.releaseProbe(k);
      }
    }
    for (const [id, until] of [...this.notOurs]) if (until <= now) this.notOurs.delete(id);
    for (const [id, until] of [...this.retryAt]) if (until <= now) this.retryAt.delete(id);
  }

  // Peripheral side

  private newChannel(peer: string, pipe: PacketPipe, assembler: Assembler): BleChannel {
    const channel = new BleChannel(peer, pipe, this.maxMessage, assembler, (c) => this.channels.delete(c));
    this.channels.add(channel);
    return channel;
  }

  private centralConnected(centralId: string): void {
    if (!this.running) return;
    this.sessions.set(centralId, { assembler: new Assembler(this.maxMessage), bad: false });
  }

  private centralGone(centralId: string): void {
    const session = this.sessions.get(centralId);
    this.sessions.delete(centralId);
    session?.channel?.fail(new Error("Bluetooth connection lost"), false);
  }

  private centralWrote(characteristic: string, centralId: string, bytes: Uint8Array): void {
    if (!this.running || characteristic !== "rx") return;
    let session = this.sessions.get(centralId);
    if (!session) {
      session = { assembler: new Assembler(this.maxMessage), bad: false };
      this.sessions.set(centralId, session);
    }
    if (session.bad) return;
    if (session.channel) {
      session.channel.deliver(bytes);
      return;
    }
    // Nothing but the central's advert is accepted before we know who it is.
    try {
      const piece = session.assembler.read(bytes);
      if (piece.kind === "partial") return;
      const theirs = piece.kind === "message" ? readAdvert(piece.data) : undefined;
      if (!theirs || !tagsEqual(theirs.tag, this.advert!.tag)) {
        session.bad = true;
        return;
      }
      const pipe: PacketPipe = {
        packetSize: () => packetSizeFor(this.radio.centralMtu(centralId)),
        write: (p) => this.radio.notify("tx", centralId, p),
        release: () => undefined,
      };
      const channel = this.newChannel(peerHex(theirs.peer), pipe, session.assembler);
      session.channel = channel;
      this.events?.incoming(channel);
    } catch {
      session.bad = true;
    }
  }
}
