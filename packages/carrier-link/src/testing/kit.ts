// A set of tests every Link must pass. Call linkTestKit once from a test file:
//
//   linkTestKit("MyLink", async () => ({ a: makeLink(), b: makeLink() }));
//
// The factory gives two links, not started, that can reach each other (on one
// hub, one loopback network, and so on). It is called again for every test, so
// each test gets a fresh pair. `cleanup` runs after the test, after both links
// have been stopped.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { Advert, Channel, Link, LinkEvents, PeerSighting } from "../../../../src/link.js";
import { matchTag, newAdvert, peerHex } from "../wire/advert.js";
import { nodeSha256 } from "../wire/sha256-node.js";

export interface LinkPair {
  a: Link;
  b: Link;
  cleanup?: () => void | Promise<void>;
}

export type MakeLinkPair = () => LinkPair | Promise<LinkPair>;

const WAIT_LIMIT_MS = 3000;
const QUIET_MS = 30;

/** Lets a test wait for something that happens through events. */
class Signal {
  private listeners = new Set<() => void>();

  notify(): void {
    for (const l of [...this.listeners]) l();
  }

  wait<T>(pick: () => T | undefined, what: string): Promise<T> {
    const now = pick();
    if (now !== undefined) return Promise.resolve(now);
    return new Promise<T>((resolve, reject) => {
      const check = (): void => {
        const v = pick();
        if (v === undefined) return;
        this.listeners.delete(check);
        clearTimeout(timer);
        resolve(v);
      };
      const timer = setTimeout(() => {
        this.listeners.delete(check);
        reject(new Error(`timed out waiting for ${what}`));
      }, WAIT_LIMIT_MS);
      this.listeners.add(check);
    });
  }
}

class Recorder {
  found: PeerSighting[] = [];
  lost: string[] = [];
  incoming: Channel[] = [];
  unavailable: string[] = [];
  readonly signal = new Signal();
  readonly events: LinkEvents = {
    found: (s) => {
      this.found.push(s);
      this.signal.notify();
    },
    lost: (p) => {
      this.lost.push(p);
      this.signal.notify();
    },
    incoming: (c) => {
      this.incoming.push(c);
      this.signal.notify();
    },
    unavailable: (r) => {
      this.unavailable.push(r);
      this.signal.notify();
    },
  };

  get total(): number {
    return this.found.length + this.lost.length + this.incoming.length + this.unavailable.length;
  }
}

/** Collects what one channel delivers. Attach it before anything can arrive. */
class Tap {
  messages: Uint8Array[] = [];
  closeCalls = 0;
  closeError: Error | undefined;
  readonly signal = new Signal();

  constructor(readonly channel: Channel) {
    channel.onMessage((m) => {
      this.messages.push(m);
      this.signal.notify();
    });
    channel.onClose((e) => {
      this.closeCalls++;
      this.closeError = e;
      this.signal.notify();
    });
  }

  next(): Promise<Uint8Array> {
    return this.signal.wait(() => this.messages.shift(), "a message");
  }

  closed(): Promise<true> {
    return this.signal.wait(() => (this.closeCalls > 0 ? (true as const) : undefined), "the channel to close");
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Bytes that depend on position, so reordered or cut messages are noticed. */
function pattern(length: number, salt: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + salt) & 0xff;
  return out;
}

const randomPeer = (n: number): Uint8Array => new Uint8Array(randomBytes(n));

export function linkTestKit(name: string, makePair: MakeLinkPair): void {
  const tag = matchTag("kit-app", "kit-server", "kit-db", nodeSha256);
  const otherTag = matchTag("kit-app", "kit-server", "other-db", nodeSha256);

  interface Session {
    a: Link;
    b: Link;
    advA: Advert;
    advB: Advert;
    hexA: string;
    hexB: string;
    ra: Recorder;
    rb: Recorder;
  }

  function kitTest(title: string, body: (s: Session) => Promise<void>, tags: { a: Uint8Array; b: Uint8Array } = { a: tag, b: tag }): void {
    test(`${name}: ${title}`, async () => {
      const pair = await makePair();
      const advA = newAdvert(tags.a, randomPeer);
      const advB = newAdvert(tags.b, randomPeer);
      const s: Session = {
        a: pair.a,
        b: pair.b,
        advA,
        advB,
        hexA: peerHex(advA.peer),
        hexB: peerHex(advB.peer),
        ra: new Recorder(),
        rb: new Recorder(),
      };
      try {
        await body(s);
      } finally {
        await pair.a.stop().catch(() => undefined);
        await pair.b.stop().catch(() => undefined);
        await pair.cleanup?.();
      }
    });
  }

  /** Starts both links, connects a to b and returns a tap on each end. */
  async function open(s: Session): Promise<{ ta: Tap; tb: Tap }> {
    await s.a.start(s.advA, s.ra.events);
    await s.b.start(s.advB, s.rb.events);
    const sighting = await s.ra.signal.wait(() => s.ra.found.find((f) => f.peer === s.hexB), "a to find b");
    const ca = await s.a.connect(sighting);
    const ta = new Tap(ca);
    const cb = await s.rb.signal.wait(() => s.rb.incoming[0], "b to get an incoming channel");
    return { ta, tb: new Tap(cb) };
  }

  kitTest("finds a matching peer", async (s) => {
    await s.a.start(s.advA, s.ra.events);
    await s.b.start(s.advB, s.rb.events);
    const fa = await s.ra.signal.wait(() => s.ra.found.find((f) => f.peer === s.hexB), "a to find b");
    const fb = await s.rb.signal.wait(() => s.rb.found.find((f) => f.peer === s.hexA), "b to find a");
    assert.equal(fa.link, s.a.name);
    assert.equal(fb.link, s.b.name);
    assert.ok(!s.ra.found.some((f) => f.peer === s.hexA), "a must not report itself");
  });

  kitTest(
    "never reports a peer with a different tag",
    async (s) => {
      await s.a.start(s.advA, s.ra.events);
      await s.b.start(s.advB, s.rb.events);
      await sleep(QUIET_MS);
      assert.equal(s.ra.found.length, 0);
      assert.equal(s.rb.found.length, 0);
    },
    { a: tag, b: otherTag },
  );

  kitTest("connect gives both sides a channel that names the other", async (s) => {
    const { ta, tb } = await open(s);
    assert.equal(ta.channel.peer, s.hexB);
    assert.equal(tb.channel.peer, s.hexA);
    assert.equal(ta.channel.link, s.a.name);
    assert.equal(tb.channel.link, s.b.name);
  });

  kitTest("connect to a peer that was never seen is refused", async (s) => {
    await s.a.start(s.advA, s.ra.events);
    await assert.rejects(s.a.connect({ peer: "ab".repeat(16), link: s.a.name, address: "nowhere" }));
  });

  kitTest("delivers whole messages in order in both directions, from 1 byte up", async (s) => {
    const { ta, tb } = await open(s);
    const sizes = [1, 2, 3, 19, 20, 21, 100, 513, 1000, 4096];
    const fromA = sizes.map((n, i) => pattern(n, i));
    const fromB = sizes.map((n, i) => pattern(n, i + 100));
    for (const m of fromA) await ta.channel.send(m);
    for (const m of fromB) await tb.channel.send(m);
    for (const m of fromA) assert.deepEqual(await tb.next(), m);
    for (const m of fromB) assert.deepEqual(await ta.next(), m);
  });

  kitTest("refuses an empty message, and the channel keeps working", async (s) => {
    const { ta, tb } = await open(s);
    await assert.rejects(ta.channel.send(new Uint8Array(0)));
    await ta.channel.send(Uint8Array.of(7));
    assert.deepEqual(await tb.next(), Uint8Array.of(7));
    await sleep(QUIET_MS);
    assert.equal(ta.closeCalls, 0);
    assert.equal(tb.closeCalls, 0);
  });

  kitTest("carries a message of exactly maxMessage bytes both ways", async (s) => {
    const { ta, tb } = await open(s);
    const size = Math.min(s.a.maxMessage, s.b.maxMessage);
    const big = pattern(size, 7);
    await ta.channel.send(big);
    assert.deepEqual(await tb.next(), big);
    const back = pattern(size, 9);
    await tb.channel.send(back);
    assert.deepEqual(await ta.next(), back);
  });

  kitTest("refuses a message over maxMessage", async (s) => {
    const { ta } = await open(s);
    await assert.rejects(ta.channel.send(new Uint8Array(s.a.maxMessage + 1)));
  });

  kitTest("closing one side fires onClose on the other, and on itself once", async (s) => {
    const { ta, tb } = await open(s);
    await ta.channel.close();
    await tb.closed();
    await ta.closed();
    assert.equal(tb.closeError, undefined);
    await sleep(QUIET_MS);
    assert.equal(ta.closeCalls, 1);
    assert.equal(tb.closeCalls, 1);
    await assert.rejects(ta.channel.send(Uint8Array.of(1)));
  });

  kitTest("a close handler set after the channel has closed is still called, once", async (s) => {
    // The manager relies on this: it sets its handler when it first sees a channel,
    // which can be after the channel is already gone. No handlers are set before the close.
    await s.a.start(s.advA, s.ra.events);
    await s.b.start(s.advB, s.rb.events);
    const sighting = await s.ra.signal.wait(() => s.ra.found.find((f) => f.peer === s.hexB), "a to find b");
    const ca = await s.a.connect(sighting);
    const cb = await s.rb.signal.wait(() => s.rb.incoming[0], "b to get an incoming channel");
    await ca.close();
    await sleep(QUIET_MS * 3);
    const late = (channel: Channel): { calls: number; signal: Signal } => {
      const seen = { calls: 0, signal: new Signal() };
      channel.onClose(() => {
        seen.calls++;
        seen.signal.notify();
      });
      return seen;
    };
    const onA = late(ca);
    const onB = late(cb);
    await onA.signal.wait(() => (onA.calls > 0 ? true : undefined), "the closing side's late handler");
    await onB.signal.wait(() => (onB.calls > 0 ? true : undefined), "the other side's late handler");
    await sleep(QUIET_MS);
    assert.equal(onA.calls, 1);
    assert.equal(onB.calls, 1);
  });

  kitTest("a close handler set after stop() has closed the channel is still called", async (s) => {
    await s.a.start(s.advA, s.ra.events);
    await s.b.start(s.advB, s.rb.events);
    const sighting = await s.ra.signal.wait(() => s.ra.found.find((f) => f.peer === s.hexB), "a to find b");
    const ca = await s.a.connect(sighting);
    const cb = await s.rb.signal.wait(() => s.rb.incoming[0], "b to get an incoming channel");
    await s.a.stop();
    await sleep(QUIET_MS * 3);
    let calls = 0;
    const signal = new Signal();
    for (const c of [ca, cb]) {
      c.onClose(() => {
        calls++;
        signal.notify();
      });
    }
    await signal.wait(() => (calls >= 2 ? true : undefined), "both late handlers");
    await sleep(QUIET_MS);
    assert.equal(calls, 2);
  });

  kitTest("stop() closes channels and ends reporting", async (s) => {
    const { ta, tb } = await open(s);
    await s.a.stop();
    const before = s.ra.total;
    await tb.closed();
    await ta.closed();
    await sleep(QUIET_MS);
    assert.equal(s.ra.total, before, "a reported something after stop()");
  });
}
