// A fake Bluetooth world for tests: several fake radios that can see each
// other, with switches for packet size, packet loss, range and radio state.
// Reusable by tests of anything built on BleRadio.

import type { BleCharacteristic } from "./constants.js";
import type { Clock } from "../clock.js";
import type { BleConnection, BleRadio, RadioState, SeenDevice } from "./radio.js";

/** A clock that only moves when the test says so. */
export class ManualClock implements Clock {
  private time: number;
  private nextId = 0;
  private timers = new Map<number, { at: number; fn: () => void }>();

  constructor(start = 1_000_000) {
    this.time = start;
  }

  now(): number {
    return this.time;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.nextId;
    this.timers.set(id, { at: this.time + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  /** Move time forward, running every timer that comes due on the way. */
  advance(ms: number): void {
    const end = this.time + ms;
    for (;;) {
      let dueId: number | undefined;
      let due: { at: number; fn: () => void } | undefined;
      for (const [id, t] of this.timers) if (t.at <= end && (!due || t.at < due.at)) [dueId, due] = [id, t];
      if (!due) break;
      this.time = Math.max(this.time, due.at);
      this.timers.delete(dueId as number);
      due.fn();
    }
    this.time = end;
  }

  get runningTimers(): number {
    return this.timers.size;
  }
}

interface Pair {
  central: FakeBleRadio;
  peripheral: FakeBleRadio;
  mtu: number;
  open: boolean;
  subscribed: Map<BleCharacteristic, (b: Uint8Array) => void>;
  centralGone?: () => void;
}

export interface FakeRadioOptions {
  /** Largest MTU this radio will agree to. Defaults to the world's. */
  mtu?: number;
  /** False simulates a platform that cannot put service data in the advert. */
  supportsServiceData?: boolean;
}

export class FakeBleWorld {
  readonly radios = new Map<string, FakeBleRadio>();
  /** Default MTU for new radios. Try 23, 185 and 517. */
  mtu: number;
  /** Signal strength reported for every sighting. */
  rssi = -60;
  /** When true every packet is accepted but never arrives. */
  lossy = false;
  private dropRemaining = 0;
  private blocked = new Set<string>();
  private gate: { promise: Promise<void>; open: () => void } | undefined;

  constructor(mtu = 517) {
    this.mtu = mtu;
  }

  addRadio(id: string, options: FakeRadioOptions = {}): FakeBleRadio {
    const radio = new FakeBleRadio(this, id, options);
    this.radios.set(id, radio);
    return radio;
  }

  setInRange(a: string, b: string, inRange: boolean): void {
    const key = [a, b].sort().join("|");
    if (inRange) {
      this.blocked.delete(key);
      this.tick();
      return;
    }
    this.blocked.add(key);
    for (const r of this.radios.values()) r.dropLinksBetween(a, b);
  }

  inRange(a: string, b: string): boolean {
    return !this.blocked.has([a, b].sort().join("|"));
  }

  /** Lose the next n packets (accepted by the sender, never delivered). */
  dropNext(n: number): void {
    this.dropRemaining = n;
  }

  /** While stalled, no packet is accepted: send() stays pending. */
  setStalled(stalled: boolean): void {
    if (stalled && !this.gate) {
      let open!: () => void;
      const promise = new Promise<void>((r) => (open = r));
      this.gate = { promise, open };
    } else if (!stalled && this.gate) {
      this.gate.open();
      this.gate = undefined;
    }
  }

  /** Every advertising radio shows up again to every scanner in range. */
  tick(): void {
    for (const scanner of this.radios.values()) scanner.deliverSightings();
  }

  /** Let all pending fake work finish. */
  async settle(): Promise<void> {
    for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r));
  }

  /** @internal Called for every packet. Resolves true if it should arrive. */
  async accept(): Promise<boolean> {
    if (this.gate) await this.gate.promise;
    if (this.dropRemaining > 0) {
      this.dropRemaining--;
      return false;
    }
    return !this.lossy;
  }
}

export class FakeBleRadio implements BleRadio {
  state: RadioState = "poweredOn";
  scanning: { onSeen: (d: SeenDevice) => void } | undefined;
  advertising: { serviceData?: Uint8Array } | undefined;
  advertValue: Uint8Array | undefined;
  /** How many times connect() has been asked for. */
  connectCalls = 0;
  private links = new Set<Pair>();
  private stateHandlers = new Set<(s: RadioState) => void>();
  private connectedHandlers = new Set<(id: string) => void>();
  private writeHandlers = new Set<(c: BleCharacteristic, id: string, b: Uint8Array) => void>();
  private goneHandlers = new Set<(id: string) => void>();

  constructor(
    private readonly world: FakeBleWorld,
    readonly id: string,
    private readonly options: FakeRadioOptions,
  ) {}

  /** Number of open connections, in either role. */
  get openLinks(): number {
    return this.links.size;
  }

  /** Number of handlers registered with this radio. Zero after a clean stop. */
  get handlerCount(): number {
    return this.stateHandlers.size + this.connectedHandlers.size + this.writeHandlers.size + this.goneHandlers.size;
  }

  /** True when nothing is running on this radio. */
  get idle(): boolean {
    return !this.scanning && !this.advertising && this.links.size === 0 && this.handlerCount === 0;
  }

  private get mtuLimit(): number {
    return this.options.mtu ?? this.world.mtu;
  }

  // Test controls

  setState(state: RadioState): void {
    this.state = state;
    if (state !== "poweredOn") {
      this.scanning = undefined;
      this.advertising = undefined;
      for (const link of [...this.links]) this.dropLink(link);
    }
    for (const h of [...this.stateHandlers]) h(state);
  }

  // BleRadio: state

  onStateChange(handler: (s: RadioState) => void): () => void {
    this.stateHandlers.add(handler);
    return () => this.stateHandlers.delete(handler);
  }

  // BleRadio: peripheral

  setAdvertValue(bytes: Uint8Array): void {
    this.advertValue = bytes.slice();
  }

  startAdvertising(_serviceUuid: string, serviceData?: Uint8Array): void {
    this.requireOn();
    const data = this.options.supportsServiceData === false ? undefined : serviceData?.slice();
    this.advertising = data ? { serviceData: data } : {};
    this.world.tick();
  }

  stopAdvertising(): void {
    this.advertising = undefined;
  }

  onCentralConnected(handler: (id: string) => void): () => void {
    this.connectedHandlers.add(handler);
    return () => this.connectedHandlers.delete(handler);
  }

  onWrite(handler: (c: BleCharacteristic, id: string, b: Uint8Array) => void): () => void {
    this.writeHandlers.add(handler);
    return () => this.writeHandlers.delete(handler);
  }

  onCentralDisconnected(handler: (id: string) => void): () => void {
    this.goneHandlers.add(handler);
    return () => this.goneHandlers.delete(handler);
  }

  async notify(characteristic: BleCharacteristic, centralId: string, bytes: Uint8Array): Promise<void> {
    const link = [...this.links].find((l) => l.peripheral === this && l.central.id === centralId);
    if (!link || !link.open) throw new Error("Central is not connected");
    const deliver = await this.world.accept();
    if (!link.open) throw new Error("Central is not connected");
    const target = link.subscribed.get(characteristic);
    if (!target) throw new Error("Central is not subscribed");
    if (deliver) {
      const copy = bytes.slice();
      queueMicrotask(() => {
        if (link.open) target(copy);
      });
    }
  }

  centralMtu(centralId: string): number {
    const link = [...this.links].find((l) => l.peripheral === this && l.central.id === centralId);
    return link?.mtu ?? 23;
  }

  // BleRadio: central

  startScan(_serviceUuid: string, onSeen: (d: SeenDevice) => void): void {
    this.requireOn();
    this.scanning = { onSeen };
    this.deliverSightings();
  }

  stopScan(): void {
    this.scanning = undefined;
  }

  async connect(id: string): Promise<BleConnection> {
    this.connectCalls++;
    this.requireOn();
    await Promise.resolve();
    const target = this.world.radios.get(id);
    if (!target || target.state !== "poweredOn" || !target.advertising || !this.world.inRange(this.id, id)) {
      throw new Error("Could not connect");
    }
    const pair: Pair = {
      central: this,
      peripheral: target,
      mtu: Math.min(this.mtuLimit, target.mtuLimit),
      open: true,
      subscribed: new Map(),
    };
    this.links.add(pair);
    target.links.add(pair);
    queueMicrotask(() => {
      if (pair.open) for (const h of [...target.connectedHandlers]) h(this.id);
    });
    return this.connectionFor(pair);
  }

  // Fake internals

  private requireOn(): void {
    if (this.state !== "poweredOn") throw new Error("Bluetooth is not powered on");
  }

  /** @internal */
  deliverSightings(): void {
    const scanner = this.scanning;
    if (!scanner || this.state !== "poweredOn") return;
    for (const other of this.world.radios.values()) {
      if (other === this || !other.advertising || other.state !== "poweredOn") continue;
      if (!this.world.inRange(this.id, other.id)) continue;
      const device: SeenDevice = { id: other.id, rssi: this.world.rssi };
      if (other.advertising.serviceData) device.serviceData = other.advertising.serviceData.slice();
      queueMicrotask(() => {
        if (this.scanning === scanner && other.advertising) scanner.onSeen(device);
      });
    }
  }

  /** @internal */
  dropLinksBetween(a: string, b: string): void {
    for (const link of [...this.links]) {
      const ids = [link.central.id, link.peripheral.id];
      if (ids.includes(a) && ids.includes(b)) this.dropLink(link);
    }
  }

  /** The link breaks: both sides are told. */
  private dropLink(link: Pair): void {
    if (!link.open) return;
    link.open = false;
    link.central.links.delete(link);
    link.peripheral.links.delete(link);
    const centralHandler = link.centralGone;
    const central = link.central;
    const peripheral = link.peripheral;
    queueMicrotask(() => {
      centralHandler?.();
      for (const h of [...peripheral.goneHandlers]) h(central.id);
    });
  }

  private connectionFor(pair: Pair): BleConnection {
    const world = this.world;
    const peripheral = pair.peripheral;
    const central = this;
    const live = () => {
      if (!pair.open) throw new Error("Connection is closed");
    };
    return {
      mtu: pair.mtu,
      async read(characteristic) {
        live();
        await Promise.resolve();
        live();
        if (characteristic !== "advert" || !peripheral.advertValue) throw new Error("Nothing to read");
        return peripheral.advertValue.slice();
      },
      async writeWithoutResponse(characteristic, bytes) {
        live();
        const deliver = await world.accept();
        live();
        if (!deliver) return;
        const copy = bytes.slice();
        queueMicrotask(() => {
          if (pair.open) for (const h of [...peripheral.writeHandlers]) h(characteristic, central.id, copy);
        });
      },
      async subscribe(characteristic, onValue) {
        live();
        await Promise.resolve();
        live();
        pair.subscribed.set(characteristic, onValue);
      },
      onDisconnect(handler) {
        pair.centralGone = handler;
      },
      disconnect() {
        if (!pair.open) return;
        // Asked for by the central itself: only the peripheral is told.
        pair.centralGone = undefined;
        central.dropLink(pair);
      },
    };
  }
}
