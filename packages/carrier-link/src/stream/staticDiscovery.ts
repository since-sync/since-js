import type { Discovery, DiscoveryEvents, StreamAddress } from "./types.js";
import { peerHex } from "../wire/index.js";

interface Entry {
  advert: Uint8Array;
  address: StreamAddress;
  on: DiscoveryEvents;
}

/** A shared in-process meeting place. Every StaticDiscovery on the same registry sees the others. */
export class StaticRegistry {
  readonly entries = new Set<Entry>();
}

/** Discovery for tests: no network, just a registry shared in the process. */
export class StaticDiscovery implements Discovery {
  private entry: Entry | null = null;

  constructor(
    private readonly registry: StaticRegistry,
    private readonly host = "127.0.0.1",
  ) {}

  async start(advertBytes: Uint8Array, port: number, on: DiscoveryEvents): Promise<void> {
    if (this.entry) await this.stop();
    const entry: Entry = { advert: advertBytes.slice(), address: { host: this.host, port }, on };
    const others = [...this.registry.entries];
    this.registry.entries.add(entry);
    // Delivered in a microtask so callers never see events inside start().
    queueMicrotask(() => {
      for (const other of others) {
        if (!this.registry.entries.has(entry)) return;
        entry.on.up(other.advert.slice(), { ...other.address });
        if (this.registry.entries.has(other)) other.on.up(entry.advert.slice(), { ...entry.address });
      }
    });
    this.entry = entry;
  }

  async stop(): Promise<void> {
    const entry = this.entry;
    if (!entry) return;
    this.entry = null;
    this.registry.entries.delete(entry);
    const key = peerHex(entry.advert.subarray(9, 25));
    for (const other of this.registry.entries) other.on.down(key);
  }
}
