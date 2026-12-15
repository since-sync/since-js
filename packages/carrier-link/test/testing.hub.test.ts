import { test } from "node:test";
import assert from "node:assert/strict";
import type { Channel, LinkEvents, PeerSighting } from "../../../src/link.js";
import { MemoryHub } from "../src/testing/index.js";
import type { MemoryLink } from "../src/testing/index.js";
import { matchTag as matchTagWith, newAdvert, peerHex } from "../src/wire/index.js";
import { nodeSha256 } from "../src/wire/sha256-node.js";

const matchTag = (app: string, server: string, db: string) => matchTagWith(app, server, db, nodeSha256);

const tag = matchTag("app", "srv", "db");
let counter = 0;
const advert = (t = tag) => newAdvert(t, (n) => Uint8Array.from({ length: n }, (_, i) => (i === 0 ? ++counter : 0)));
const tick = () => new Promise<void>((r) => setImmediate(r));

function recorder() {
  const log = { found: [] as PeerSighting[], lost: [] as string[], incoming: [] as Channel[], unavailable: [] as string[] };
  const events: LinkEvents = {
    found: (s) => log.found.push(s),
    lost: (p) => log.lost.push(p),
    incoming: (c) => log.incoming.push(c),
    unavailable: (r) => log.unavailable.push(r),
  };
  return { log, events };
}

async function connected(hub: MemoryHub) {
  const a = hub.link();
  const b = hub.link();
  const ra = recorder();
  const rb = recorder();
  const advA = advert();
  const advB = advert();
  await a.start(advA, ra.events);
  await b.start(advB, rb.events);
  await tick();
  const ca = await a.connect(ra.log.found[0] as PeerSighting);
  const cb = rb.log.incoming[0] as Channel;
  return { a, b, ra, rb, ca, cb, hexA: peerHex(advA.peer), hexB: peerHex(advB.peer) };
}

test("testing: only links with the same tag see each other on a hub", async () => {
  const hub = new MemoryHub();
  const [a, b, c] = [hub.link(), hub.link(), hub.link()] as [MemoryLink, MemoryLink, MemoryLink];
  const [ra, rb, rc] = [recorder(), recorder(), recorder()];
  const advB = advert();
  await a.start(advert(), ra.events);
  await b.start(advB, rb.events);
  await c.start(advert(matchTag("app", "srv", "other")), rc.events);
  await tick();
  assert.deepEqual(ra.log.found.map((f) => f.peer), [peerHex(advB.peer)]);
  assert.equal(rb.log.found.length, 1);
  assert.equal(rc.log.found.length, 0);
  await assert.rejects(c.connect({ peer: peerHex(advB.peer), link: "memory", address: null }));
});

test("testing: separate closes channels with an error and fires lost; rejoin fires found again", async () => {
  const hub = new MemoryHub();
  const { a, b, ra, rb, ca, cb, hexA, hexB } = await connected(hub);
  const errors: Array<Error | undefined> = [];
  ca.onClose((e) => errors.push(e));
  cb.onClose((e) => errors.push(e));
  hub.separate(hexA, b);
  await tick();
  assert.equal(errors.length, 2);
  assert.ok(errors.every((e) => e instanceof Error));
  assert.deepEqual(ra.log.lost, [hexB]);
  assert.deepEqual(rb.log.lost, [hexA]);
  await assert.rejects(ca.send(Uint8Array.of(1)));
  await assert.rejects(a.connect(ra.log.found[0] as PeerSighting));
  hub.rejoin(a, b);
  await tick();
  assert.equal(ra.log.found.length, 2);
  assert.equal(rb.log.found.length, 2);
  const again = await a.connect(ra.log.found[1] as PeerSighting);
  assert.equal(again.peer, hexB);
});

test("testing: setUnavailable fires unavailable, closes channels, hides the peer; setAvailable brings it back", async () => {
  const hub = new MemoryHub();
  const { a, ra, rb, ca, cb, hexA, hexB } = await connected(hub);
  let error: Error | undefined;
  cb.onClose((e) => (error = e));
  hub.setUnavailable(a, "bluetooth is off");
  await tick();
  assert.deepEqual(ra.log.unavailable, ["bluetooth is off"]);
  assert.equal(error?.message, "bluetooth is off");
  assert.deepEqual(ra.log.lost, [hexB]);
  assert.deepEqual(rb.log.lost, [hexA]);
  await assert.rejects(a.connect(ra.log.found[0] as PeerSighting), /unavailable/);
  hub.setAvailable(a);
  await tick();
  assert.equal(ra.log.found.length, 2);
  assert.equal(rb.log.found.length, 2);
  void ca;
});

test("testing: starting an unavailable link reports it and finds nobody", async () => {
  const hub = new MemoryHub();
  const a = hub.link();
  const b = hub.link();
  hub.setUnavailable(a, "no permission");
  const [ra, rb] = [recorder(), recorder()];
  await a.start(advert(), ra.events);
  await b.start(advert(), rb.events);
  await tick();
  assert.deepEqual(ra.log.unavailable, ["no permission"]);
  assert.equal(ra.log.found.length + rb.log.found.length, 0);
});

test("testing: stopping a link fires lost on the other side and nothing on itself", async () => {
  const hub = new MemoryHub();
  const { a, ra, rb, hexA } = await connected(hub);
  const before = ra.log.found.length;
  await a.stop();
  await tick();
  assert.deepEqual(rb.log.lost, [hexA]);
  assert.equal(ra.log.lost.length, 0);
  assert.equal(ra.log.found.length, before);
});

test("testing: messages sent before onMessage is set are kept, and a close is remembered", async () => {
  const hub = new MemoryHub();
  const { ca, cb } = await connected(hub);
  await ca.send(Uint8Array.of(1));
  await ca.send(Uint8Array.of(2));
  await ca.close();
  const got: number[] = [];
  cb.onMessage((m) => got.push(m[0] as number));
  let closed = 0;
  cb.onClose(() => closed++);
  assert.deepEqual(got, [1, 2]);
  assert.equal(closed, 1);
});

test("testing: close() lets queued messages arrive before the other side sees the close", async () => {
  const hub = new MemoryHub();
  const { ca, cb } = await connected(hub);
  const order: string[] = [];
  cb.onMessage((m) => order.push(`m${m[0]}`));
  cb.onClose(() => order.push("closed"));
  void ca.send(Uint8Array.of(1));
  void ca.send(Uint8Array.of(2));
  await ca.close();
  assert.deepEqual(order, ["m1", "m2", "closed"]);
});

test("testing: send applies backpressure when the queue is full", async () => {
  const hub = new MemoryHub();
  const a = hub.link({ queueLimit: 2 });
  const b = hub.link();
  const [ra, rb] = [recorder(), recorder()];
  await a.start(advert(), ra.events);
  await b.start(advert(), rb.events);
  await tick();
  const ca = await a.connect(ra.log.found[0] as PeerSighting);
  const cb = rb.log.incoming[0] as Channel;
  const got: number[] = [];
  cb.onMessage((m) => got.push(m[0] as number));
  const done: number[] = [];
  const sends = [1, 2, 3, 4, 5, 6].map((n) => ca.send(Uint8Array.of(n)).then(() => done.push(n)));
  assert.deepEqual(done, []); // nothing is handed over before the first turn
  await Promise.all(sends);
  assert.deepEqual(got, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(done, [1, 2, 3, 4, 5, 6]);
});

test("testing: a delivery delay holds messages back, and closing clears the timer", async () => {
  const hub = new MemoryHub({ delayMs: 5 });
  const { a, b, ca, cb } = await connected(hub);
  const got: number[] = [];
  cb.onMessage((m) => got.push(m[0] as number));
  const first = ca.send(Uint8Array.of(1));
  await Promise.resolve();
  assert.deepEqual(got, []);
  await first;
  assert.deepEqual(got, [1]);
  // A long delay would keep the process alive if the timer were left behind.
  hub.delayMs = 600_000;
  const stuck = ca.send(Uint8Array.of(2));
  const outcome = assert.rejects(stuck);
  await tick();
  hub.separate(a, b);
  await outcome;
  assert.deepEqual(got, [1]);
});

test("testing: send refuses empty and oversize messages and copies what it is given", async () => {
  const hub = new MemoryHub();
  const a = hub.link({ maxMessage: 10 });
  const b = hub.link();
  const [ra, rb] = [recorder(), recorder()];
  await a.start(advert(), ra.events);
  await b.start(advert(), rb.events);
  await tick();
  const ca = await a.connect(ra.log.found[0] as PeerSighting);
  const cb = rb.log.incoming[0] as Channel;
  const got: Uint8Array[] = [];
  cb.onMessage((m) => got.push(m));
  await assert.rejects(ca.send(new Uint8Array(0)), RangeError);
  await assert.rejects(ca.send(new Uint8Array(11)), RangeError);
  const m = Uint8Array.of(1, 2, 3);
  const p = ca.send(m);
  m[0] = 99;
  await p;
  assert.deepEqual([...(got[0] as Uint8Array)], [1, 2, 3]);
});

test("testing: a throwing message handler closes the channel with that error", async () => {
  const hub = new MemoryHub();
  const { ca, cb } = await connected(hub);
  let error: Error | undefined;
  ca.onClose((e) => (error = e));
  cb.onMessage(() => {
    throw new Error("handler broke");
  });
  await ca.send(Uint8Array.of(1));
  assert.equal(error?.message, "handler broke");
});
