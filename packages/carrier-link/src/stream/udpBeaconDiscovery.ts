import * as dgram from "node:dgram";
import { systemClock, type Clock } from "../clock.js";
import { ADVERT_LENGTH, peerHex, tagsEqual } from "../wire/index.js";
import type { Discovery, DiscoveryEvents, StreamAddress } from "./types.js";

export interface UdpBeaconOptions {
  /** Multicast group to send to and listen on. */
  group?: string;
  /** UDP port for beacons. */
  port?: number;
  /** Time between beacons. Default 1000. */
  intervalMs?: number;
  /** A peer is reported down after this many intervals of silence. Default 3. */
  missed?: number;
  /** Local interface address to use for multicast. Default: let the system choose. */
  interfaceAddress?: string;
  clock?: Clock;
}

interface Seen {
  lastSeen: number;
  host: string;
  port: number;
}

const BEACON_LENGTH = ADVERT_LENGTH + 2;

/**
 * Finds peers on the same network by sending the 25-byte advert plus our TCP port
 * (2 bytes, big-endian) to a multicast group every interval. For tests and servers.
 */
export class UdpBeaconDiscovery implements Discovery {
  private readonly group: string;
  private readonly port: number;
  private readonly intervalMs: number;
  private readonly missed: number;
  private readonly interfaceAddress: string | undefined;
  private readonly clock: Clock;
  private socket: dgram.Socket | null = null;
  private timer: unknown = null;
  private stopped = true;

  constructor(options: UdpBeaconOptions = {}) {
    this.group = options.group ?? "239.255.42.99";
    this.port = options.port ?? 47474;
    this.intervalMs = options.intervalMs ?? 1000;
    this.missed = options.missed ?? 3;
    this.interfaceAddress = options.interfaceAddress;
    this.clock = options.clock ?? systemClock;
  }

  async start(advertBytes: Uint8Array, port: number, on: DiscoveryEvents): Promise<void> {
    if (this.socket) await this.stop();
    const own = advertBytes.slice();
    const beacon = new Uint8Array(BEACON_LENGTH);
    beacon.set(own, 0);
    new DataView(beacon.buffer).setUint16(ADVERT_LENGTH, port, false);

    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    socket.on("error", () => {
      // Send and receive errors are not fatal; the next beacon tries again.
    });
    const peers = new Map<string, Seen>();

    socket.on("message", (msg, rinfo) => {
      if (msg.length !== BEACON_LENGTH) return;
      const advert = new Uint8Array(msg.buffer, msg.byteOffset, ADVERT_LENGTH).slice();
      if (tagsEqual(advert, own)) return;
      const theirPort = msg.readUInt16BE(ADVERT_LENGTH);
      const key = peerHex(advert.subarray(9, 25));
      const before = peers.get(key);
      peers.set(key, { lastSeen: this.clock.now(), host: rinfo.address, port: theirPort });
      if (!before || before.host !== rinfo.address || before.port !== theirPort) {
        const address: StreamAddress = { host: rinfo.address, port: theirPort };
        on.up(advert, address);
      }
    });

    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.bind({ port: this.port, address: "0.0.0.0" }, () => {
        socket.off("error", reject);
        resolve();
      });
    }).catch((e: unknown) => {
      socket.close();
      throw e;
    });
    try {
      socket.addMembership(this.group, this.interfaceAddress);
      socket.setMulticastTTL(1);
      socket.setMulticastLoopback(true);
      if (this.interfaceAddress) socket.setMulticastInterface(this.interfaceAddress);
    } catch (e) {
      socket.close();
      throw e;
    }

    this.socket = socket;
    this.stopped = false;
    const tick = (): void => {
      if (this.stopped) return;
      socket.send(beacon, this.port, this.group);
      const limit = this.missed * this.intervalMs;
      const now = this.clock.now();
      for (const [key, seen] of peers) {
        if (now - seen.lastSeen >= limit) {
          peers.delete(key);
          on.down(key);
        }
      }
      this.timer = this.clock.setTimeout(tick, this.intervalMs);
    };
    tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    await new Promise<void>((resolve) => socket.close(() => resolve()));
  }
}
