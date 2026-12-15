// What the native side (Swift CoreBluetooth, Kotlin android.bluetooth) must
// provide. BleLink is written only against this, so everything above the
// radio can be tested with a fake.
//
// Every `onX(handler)` method replaces nothing: it adds a handler and returns
// a function that removes it again.

import type { BleCharacteristic } from "./constants.js";

export type RadioState = "poweredOn" | "poweredOff" | "unauthorized" | "unsupported";

export interface SeenDevice {
  /** The radio's own name for the device (a MAC address or an opaque id). */
  id: string;
  /** Signal strength in dBm. */
  rssi: number;
  /** Service data for our service, when the platform gave it (the 8-byte tag). */
  serviceData?: Uint8Array;
}

/** An open connection to a device, seen from the central side. */
export interface BleConnection {
  /** The negotiated ATT MTU. Usable bytes per packet are mtu minus 3. */
  readonly mtu: number;
  read(characteristic: BleCharacteristic): Promise<Uint8Array>;
  /** Resolves when the stack has accepted the packet. */
  writeWithoutResponse(characteristic: BleCharacteristic, bytes: Uint8Array): Promise<void>;
  /** Turn on notifications for a characteristic and deliver each value. */
  subscribe(characteristic: BleCharacteristic, onValue: (bytes: Uint8Array) => void): Promise<void>;
  /** Called when the connection drops that was not asked for by disconnect(). */
  onDisconnect(handler: () => void): void;
  disconnect(): void;
}

export interface BleRadio {
  /** Current state of the Bluetooth adapter. */
  readonly state: RadioState;
  onStateChange(handler: (state: RadioState) => void): () => void;

  // Peripheral side: be found and be connected to.

  /** The value other devices read from the `advert` characteristic. */
  setAdvertValue(bytes: Uint8Array): void;
  /** Advertise the service, with service data when the platform allows it. */
  startAdvertising(serviceUuid: string, serviceData?: Uint8Array): void;
  stopAdvertising(): void;
  onCentralConnected(handler: (centralId: string) => void): () => void;
  /** A packet written to `rx` by a central. */
  onWrite(handler: (characteristic: BleCharacteristic, centralId: string, bytes: Uint8Array) => void): () => void;
  /** Send a packet on `tx` to one central. Resolves when the stack accepts it. */
  notify(characteristic: BleCharacteristic, centralId: string, bytes: Uint8Array): Promise<void>;
  onCentralDisconnected(handler: (centralId: string) => void): () => void;
  /** The negotiated ATT MTU for a connected central. Usable bytes are mtu minus 3. */
  centralMtu(centralId: string): number;

  // Central side: find and connect to others.

  startScan(serviceUuid: string, onSeen: (device: SeenDevice) => void): void;
  stopScan(): void;
  connect(id: string): Promise<BleConnection>;
}
