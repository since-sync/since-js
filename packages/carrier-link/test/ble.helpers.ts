import { randomBytes } from "node:crypto";
import type { Advert, Channel, PeerSighting } from "../../../src/link.js";
import { BleLink, type BleLinkOptions } from "../src/ble/index.js";
import { FakeBleWorld, ManualClock, type FakeBleRadio, type FakeRadioOptions } from "../src/ble/testing.js";

export const TAG = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
export const OTHER_TAG = new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]);

export function hex(b: Uint8Array): string {
  return Buffer.from(b).toString("hex");
}

export interface Node {
  name: string;
  radio: FakeBleRadio;
  link: BleLink;
  advert: Advert;
  peerHex: string;
  found: PeerSighting[];
  lost: string[];
  incoming: Channel[];
  unavailable: string[];
  /** The most recent sighting of the given node. */
  sightingOf(other: Node): PeerSighting;
  start(): Promise<void>;
}

export interface Rig {
  world: FakeBleWorld;
  clock: ManualClock;
  add(name: string, options?: { tag?: Uint8Array; radio?: FakeRadioOptions; link?: Partial<BleLinkOptions> }): Node;
}

export function rig(mtu = 517): Rig {
  const world = new FakeBleWorld(mtu);
  const clock = new ManualClock();
  return {
    world,
    clock,
    add(name, options = {}) {
      const radio = world.addRadio(name, options.radio);
      const link = new BleLink({ radio, clock, ...options.link });
      const advert: Advert = { version: 1, tag: options.tag ?? TAG, peer: new Uint8Array(randomBytes(16)) };
      const node: Node = {
        name,
        radio,
        link,
        advert,
        peerHex: hex(advert.peer),
        found: [],
        lost: [],
        incoming: [],
        unavailable: [],
        sightingOf(other) {
          const s = [...node.found].reverse().find((f) => f.peer === other.peerHex);
          if (!s) throw new Error(`${name} has not seen ${other.name}`);
          return s;
        },
        start() {
          return link.start(advert, {
            found: (s) => node.found.push(s),
            lost: (p) => node.lost.push(p),
            incoming: (c) => node.incoming.push(c),
            unavailable: (r) => node.unavailable.push(r),
          });
        },
      };
      return node;
    },
  };
}

/** Collect what a channel receives and how it closes. */
export function watch(channel: Channel): { messages: Uint8Array[]; closed: { done: boolean; error?: Error } } {
  const messages: Uint8Array[] = [];
  const closed: { done: boolean; error?: Error } = { done: false };
  channel.onMessage((m) => messages.push(m));
  channel.onClose((e) => {
    closed.done = true;
    closed.error = e;
  });
  return { messages, closed };
}

export function pattern(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 31 + (i >> 8)) & 0xff;
  return out;
}

export function nextMessage(w: { messages: Uint8Array[] }, world: FakeBleWorld): Promise<Uint8Array> {
  return (async () => {
    for (let i = 0; i < 50 && w.messages.length === 0; i++) await world.settle();
    const m = w.messages.shift();
    if (!m) throw new Error("No message arrived");
    return m;
  })();
}
