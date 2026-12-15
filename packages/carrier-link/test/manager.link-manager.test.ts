import { test } from "node:test";
import assert from "node:assert/strict";

import { LinkManager, underlyingChannel, type LinkManagerOptions } from "../src/manager/index.js";
import { FakeChannel, ManualClock, Recorder, ScriptLink, flush, hexAdvert, pid } from "./manager.fakes.js";

// Our own id sits in the middle so tests can pick peers on either side.
const ME = pid(0x50);
const SMALL = pid(0x10); // smaller than us: it dials, we wait
const BIG = pid(0x90); // larger than us: we dial

async function setup(options: LinkManagerOptions = {}, specs: [string, number][] = [["ble", 1], ["wifi", 2]]) {
  const clock = new ManualClock();
  const links = specs.map(([name, priority]) => new ScriptLink(name, priority));
  const manager = new LinkManager(links, { clock, ...options });
  const rec = new Recorder(options.maxConnections ?? 3);
  await manager.start(hexAdvert(ME), rec);
  return { clock, links, manager, rec, ble: links[0]!, wifi: links[1]! };
}

async function stopClean(manager: LinkManager, clock: ManualClock, rec?: Recorder): Promise<void> {
  await manager.stop();
  if (rec) assert.deepEqual(rec.violations, []);
  await flush();
  assert.equal(clock.pending(), 0, "timers left after stop");
}

function raw(channel: { peer: string } | undefined): FakeChannel {
  const r = underlyingChannel(channel as never);
  assert.ok(r, "expected a managed channel");
  return r as FakeChannel;
}

// ---- start and unavailable ----

test("manager: start gives every link the same advert", async () => {
  const { manager, clock, links } = await setup();
  const [a, b] = links;
  assert.equal(a!.starts, 1);
  assert.equal(b!.starts, 1);
  assert.strictEqual(a!.advert, b!.advert);
  await stopClean(manager, clock);
});

test("manager: a link that fails to start does not stop the others", async () => {
  const clock = new ManualClock();
  const ble = new ScriptLink("ble", 1);
  const wifi = new ScriptLink("wifi", 2);
  wifi.startError = new Error("no wifi");
  const manager = new LinkManager([ble, wifi], { clock });
  const rec = new Recorder();
  await manager.start(hexAdvert(ME), rec);
  assert.equal(rec.unavailableCalls.length, 0);
  ble.found(BIG);
  await flush();
  assert.deepEqual(ble.dialed, [BIG]);
  ble.succeed();
  await flush();
  assert.equal(rec.open.size, 1);
  await stopClean(manager, clock);
  assert.equal(wifi.stops, 1);
});

test("manager: unavailable fires only when no link can run, and again after a recovery", async () => {
  const { manager, clock, rec, ble, wifi } = await setup();
  ble.unavailable("bluetooth off");
  assert.equal(rec.unavailableCalls.length, 0);
  wifi.unavailable("permission refused");
  assert.deepEqual(rec.unavailableCalls, [{ ble: "bluetooth off", wifi: "permission refused" }]);
  wifi.unavailable("still refused");
  assert.equal(rec.unavailableCalls.length, 1, "fires once per transition");
  // A found from a link is the sign it runs again.
  ble.found(BIG);
  await flush();
  ble.unavailable("bluetooth off again");
  assert.equal(rec.unavailableCalls.length, 2);
  assert.deepEqual(rec.unavailableCalls[1], { ble: "bluetooth off again", wifi: "still refused" });
  await stopClean(manager, clock, rec);
});

test("manager: a link whose start failed is started again after restartMs", async () => {
  const clock = new ManualClock();
  const ble = new ScriptLink("ble", 1);
  const wifi = new ScriptLink("wifi", 2);
  ble.startError = new Error("radio off");
  wifi.startError = new Error("no permission");
  const manager = new LinkManager([ble, wifi], { clock, restartMs: 5000 });
  const rec = new Recorder();
  await manager.start(hexAdvert(ME), rec);
  assert.equal(rec.unavailableCalls.length, 1);
  assert.match(rec.unavailableCalls[0]!.ble!, /radio off/);
  assert.match(rec.unavailableCalls[0]!.wifi!, /no permission/);
  ble.startError = undefined;
  await clock.advance(5000);
  assert.equal(ble.starts, 2);
  assert.equal(wifi.starts, 2);
  // ble runs now, so the set is no longer down; a new outage is reported again.
  ble.unavailable("radio off");
  assert.equal(rec.unavailableCalls.length, 2);
  // The restarted link works.
  ble.found(BIG);
  await flush();
  assert.deepEqual(ble.dialed, [BIG]);
  await stopClean(manager, clock);
});

test("manager: with no links at all, unavailable fires at start", async () => {
  const clock = new ManualClock();
  const manager = new LinkManager([], { clock });
  const rec = new Recorder();
  await manager.start(hexAdvert(ME), rec);
  assert.deepEqual(rec.unavailableCalls, [{}]);
  await stopClean(manager, clock);
});

// ---- who dials, best link ----

test("manager: the smaller side dials at once, on the highest priority link that sees the peer", async () => {
  const { manager, clock, rec, ble, wifi } = await setup();
  ble.found(BIG);
  await flush();
  assert.deepEqual(ble.dialed, [BIG], "only ble sees it");
  // A later sighting on a better link does not start a second dial.
  wifi.found(BIG);
  ble.found(BIG);
  await flush();
  assert.equal(ble.dialed.length + wifi.dialed.length, 1);
  ble.succeed();
  await flush();
  assert.equal(rec.channels.length, 1);
  assert.equal(rec.channels[0]!.peer, BIG);
  assert.equal(rec.channels[0]!.link, "ble");
  await stopClean(manager, clock, rec);
});

test("manager: found on two links at once dials once, on the best link", async () => {
  const { manager, clock, rec, ble, wifi } = await setup();
  // Both sightings arrive before the manager gets a turn, the weaker link first.
  ble.found(BIG);
  wifi.found(BIG);
  await flush();
  assert.deepEqual(wifi.dialed, [BIG]);
  assert.deepEqual(ble.dialed, []);
  wifi.succeed();
  await flush();
  assert.equal(rec.channels.length, 1);
  assert.equal(rec.channels[0]!.link, "wifi");
  await stopClean(manager, clock, rec);
});

test("manager: the larger side waits dialWaitMs, then dials anyway", async () => {
  const { manager, clock, ble, wifi } = await setup();
  ble.found(SMALL);
  wifi.found(SMALL);
  await flush();
  await clock.advance(2999);
  assert.equal(ble.dialed.length + wifi.dialed.length, 0);
  await clock.advance(1);
  assert.deepEqual(wifi.dialed, [SMALL]);
  assert.deepEqual(ble.dialed, []);
  await stopClean(manager, clock);
});

test("manager: the larger side takes an incoming channel during the wait and does not dial", async () => {
  const { manager, clock, rec, ble } = await setup();
  ble.found(SMALL);
  await flush();
  ble.incoming(SMALL);
  await flush();
  assert.equal(rec.channels.length, 1);
  assert.equal(clock.pending(), 0, "wait timer cancelled");
  await clock.advance(10000);
  assert.deepEqual(ble.dialed, []);
  await stopClean(manager, clock, rec);
});

test("manager: dial falls back to the next link, then backs off from 1 s doubling to 60 s, reset on success", async () => {
  const { manager, clock, rec, ble, wifi } = await setup();
  ble.found(BIG);
  wifi.found(BIG);
  await flush();
  // wifi is tried first; it fails, ble is next.
  wifi.fail();
  await flush();
  assert.deepEqual(ble.dialed, [BIG]);
  ble.fail();
  await flush();
  const waits = [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000];
  for (const wait of waits) {
    const before = wifi.dialed.length;
    await clock.advance(wait - 1);
    assert.equal(wifi.dialed.length, before, `no dial before ${wait} ms`);
    await clock.advance(1);
    assert.equal(wifi.dialed.length, before + 1, `dial after ${wait} ms`);
    wifi.fail();
    await flush();
    ble.fail();
    await flush();
  }
  // Success resets the wait.
  await clock.advance(60000);
  wifi.succeed();
  await flush();
  assert.equal(rec.open.size, 1);
  await clock.advance(5000);
  raw(rec.channels[0]).remoteClose();
  await flush();
  // Still sighted and we are the smaller side: dial again at once.
  assert.equal(wifi.connects.length, 1);
  wifi.fail();
  await flush();
  ble.fail();
  await flush();
  const before = wifi.dialed.length;
  await clock.advance(1000);
  assert.equal(wifi.dialed.length, before + 1, "back to a 1 s wait");
  await stopClean(manager, clock, rec);
});

test("manager: backoff retries only while some link still sees the peer", async () => {
  const { manager, clock, ble, wifi } = await setup();
  wifi.found(BIG);
  ble.found(BIG);
  await flush();
  wifi.fail();
  await flush();
  ble.fail();
  await flush();
  assert.equal(clock.pending(), 1, "one backoff timer");
  ble.lost(BIG);
  assert.equal(clock.pending(), 1, "wifi still sees it");
  wifi.lost(BIG);
  assert.equal(clock.pending(), 0, "backoff cancelled");
  await clock.advance(120000);
  assert.equal(ble.dialed.length + wifi.dialed.length, 2);
  await stopClean(manager, clock);
});

// ---- races ----

test("manager: race, incoming arrives during our dial on the smaller side: our dial wins", async () => {
  const { manager, clock, rec, ble, wifi } = await setup();
  wifi.found(BIG);
  await flush();
  const theirs = ble.incoming(BIG);
  await flush();
  assert.equal(rec.channels.length, 0, "held aside until our dial settles");
  const ours = wifi.succeed();
  await flush();
  assert.equal(rec.channels.length, 1);
  assert.strictEqual(raw(rec.channels[0]), ours);
  assert.equal(theirs.closedBy, "local");
  assert.equal(ours.closed, false);
  await stopClean(manager, clock, rec);
});

test("manager: race, incoming arrives during our dial on the smaller side and our dial fails: the incoming is used", async () => {
  const { manager, clock, rec, ble, wifi } = await setup();
  wifi.found(BIG);
  await flush();
  const theirs = ble.incoming(BIG);
  await flush();
  wifi.fail();
  await flush();
  assert.equal(rec.channels.length, 1);
  assert.strictEqual(raw(rec.channels[0]), theirs);
  assert.equal(clock.pending(), 0, "no backoff when a channel exists");
  await stopClean(manager, clock, rec);
});

test("manager: race, incoming arrives during our dial on the larger side: the incoming wins and our late result is closed", async () => {
  const { manager, clock, rec, ble, wifi } = await setup();
  wifi.found(SMALL);
  await clock.advance(3000);
  assert.deepEqual(wifi.dialed, [SMALL]);
  const theirs = ble.incoming(SMALL);
  await flush();
  assert.equal(rec.channels.length, 1);
  assert.strictEqual(raw(rec.channels[0]), theirs);
  const ours = wifi.succeed();
  await flush();
  assert.equal(ours.closedBy, "local");
  assert.equal(rec.channels.length, 1);
  assert.equal(theirs.closed, false);
  await stopClean(manager, clock, rec);
});

test("manager: race, both channels complete in either order: each side keeps the one the smaller side dialed", async () => {
  // Larger side holds its own dial, then the smaller side's channel arrives: swap.
  {
    const { manager, clock, rec, ble, wifi } = await setup();
    wifi.found(SMALL);
    await clock.advance(3000);
    const ours = wifi.succeed();
    await flush();
    assert.equal(rec.open.size, 1);
    const first = rec.channels[0]!;
    const theirs = ble.incoming(SMALL);
    await flush();
    // The Recorder throws if the new channel is reported before the old one is closed.
    assert.equal(rec.channels.length, 2);
    assert.ok(!rec.open.has(first));
    assert.equal(rec.closeErrors.get(first), undefined, "replaced, not broken");
    assert.equal(ours.closedBy, "local");
    assert.strictEqual(raw(rec.openTo(SMALL)), theirs);
    await stopClean(manager, clock, rec);
  }
  // Smaller side holds its own dial, then the larger side's channel arrives: refuse it.
  {
    const { manager, clock, rec, ble, wifi } = await setup();
    wifi.found(BIG);
    await flush();
    const ours = wifi.succeed();
    await flush();
    const theirs = ble.incoming(BIG);
    await flush();
    assert.equal(theirs.closedBy, "local");
    assert.equal(rec.channels.length, 1);
    assert.strictEqual(raw(rec.openTo(BIG)), ours);
    await stopClean(manager, clock, rec);
  }
  // Two channels dialed by the same side: the newer one wins.
  {
    const { manager, clock, rec, ble } = await setup();
    const older = ble.incoming(BIG);
    await flush();
    const newer = ble.incoming(BIG);
    await flush();
    assert.equal(older.closedBy, "local");
    assert.strictEqual(raw(rec.openTo(BIG)), newer);
    await stopClean(manager, clock, rec);
  }
});

test("manager: race, lost during a dial closes the late result and leaves no timers", async () => {
  const { manager, clock, rec, ble, wifi } = await setup();
  ble.found(BIG);
  wifi.found(BIG);
  await flush();
  ble.lost(BIG);
  wifi.lost(BIG);
  await flush();
  const late = wifi.succeed();
  await flush();
  assert.equal(late.closedBy, "local");
  assert.equal(rec.channels.length, 0);
  assert.equal(clock.pending(), 0);
  // A failure after a lost does not start a backoff either.
  wifi.found(BIG);
  await flush();
  wifi.lost(BIG);
  wifi.fail();
  await flush();
  assert.equal(clock.pending(), 0);
  await stopClean(manager, clock, rec);
});

test("manager: lost from one link keeps the peer; lost from every link cancels the wait", async () => {
  const { manager, clock, ble, wifi } = await setup();
  ble.found(SMALL);
  wifi.found(SMALL);
  await flush();
  assert.equal(clock.pending(), 1);
  wifi.lost(SMALL);
  assert.equal(clock.pending(), 1);
  ble.lost(SMALL);
  assert.equal(clock.pending(), 0);
  await clock.advance(10000);
  assert.equal(ble.dialed.length + wifi.dialed.length, 0);
  // Lost for a peer a link never reported changes nothing.
  ble.lost(BIG);
  await stopClean(manager, clock);
});

test("manager: race, close during backoff: the incoming that ended the backoff closes and the peer is dialed once", async () => {
  const { manager, clock, rec, ble } = await setup();
  ble.found(BIG);
  await flush();
  ble.fail();
  await flush();
  assert.equal(clock.pending(), 1, "in backoff");
  const theirs = ble.incoming(BIG);
  await flush();
  assert.equal(rec.open.size, 1);
  assert.equal(clock.pending(), 0, "backoff cancelled by the connection");
  await clock.advance(5000);
  theirs.remoteClose();
  await flush();
  assert.equal(rec.open.size, 0);
  assert.equal(ble.connects.length, 1, "dialed again at once");
  await clock.advance(120000);
  assert.equal(ble.dialed.length, 2, "no stale timer dialed a second time");
  await stopClean(manager, clock, rec);
});

test("manager: a channel that closes right after opening waits one backoff step before the next dial", async () => {
  const { manager, clock, rec, ble } = await setup();
  ble.found(BIG);
  await flush();
  const first = ble.succeed();
  await flush();
  first.remoteClose();
  await flush();
  assert.equal(rec.open.size, 0);
  assert.equal(ble.connects.length, 0);
  await clock.advance(999);
  assert.equal(ble.connects.length, 0);
  await clock.advance(1);
  assert.equal(ble.connects.length, 1);
  await stopClean(manager, clock, rec);
});

test("manager: race, stop during a dial: the late result is closed and start after stop works", async () => {
  const { manager, clock, rec, ble, wifi } = await setup();
  ble.found(BIG);
  wifi.found(SMALL);
  await flush();
  await manager.stop();
  assert.equal(clock.pending(), 0);
  assert.equal(ble.stops, 1);
  assert.equal(wifi.stops, 1);
  const late = ble.succeed();
  await flush();
  assert.equal(late.closedBy, "local");
  assert.equal(rec.channels.length, 0);
  // Events from the stopped run are ignored; channels from it are closed.
  const stray = ble.incoming(SMALL);
  await flush();
  assert.equal(stray.closedBy, "local");
  ble.found(BIG);
  await flush();
  assert.equal(ble.connects.length, 0);

  const rec2 = new Recorder();
  await manager.start(hexAdvert(pid(0x51)), rec2);
  assert.equal(ble.starts, 2);
  assert.equal(ble.advert!.peer[0], 0x51);
  ble.found(BIG);
  await flush();
  ble.succeed();
  await flush();
  assert.equal(rec2.open.size, 1);
  await stopClean(manager, clock, rec);
  assert.equal(rec2.open.size, 0);
});

test("manager: stop closes every channel, stops every link and cancels every timer", async () => {
  const { manager, clock, rec, ble, wifi } = await setup({ restartMs: 1000 });
  ble.found(BIG);
  await flush();
  const a = ble.succeed();
  await flush();
  const b = wifi.incoming(SMALL);
  ble.found(pid(0x20)); // wait timer
  ble.found(pid(0xa0)); // dial pending
  await flush();
  ble.fail(pid(0xa0)); // no other link sees it: backoff
  await flush();
  assert.ok(clock.pending() >= 2);
  await manager.stop();
  await flush();
  assert.equal(rec.open.size, 0);
  assert.equal(a.closedBy, "local");
  assert.equal(b.closedBy, "local");
  assert.equal(ble.stops, 1);
  assert.equal(wifi.stops, 1);
  assert.equal(clock.pending(), 0);
  await manager.stop(); // a second stop is harmless
});

test("manager: start twice without stop throws", async () => {
  const { manager, clock, rec } = await setup();
  await assert.rejects(manager.start(hexAdvert(ME), rec));
  await stopClean(manager, clock, rec);
});

// ---- limits ----

test("manager: maxConnections; waiting peers get freed slots nearest first, then oldest sighting first", async () => {
  const { manager, clock, rec, ble } = await setup({ maxConnections: 2 }, [["ble", 1]]);
  const p = (n: number) => pid(0x90 + n);
  ble.found(p(1), -80);
  ble.found(p(2), -70);
  await flush();
  ble.found(p(3)); // no rssi, seen first among the rest
  ble.found(p(4), -50);
  ble.found(p(5));
  ble.found(p(6), -60);
  await flush();
  assert.deepEqual([...ble.dialed].sort(), [p(1), p(2)]);
  const c1 = ble.succeed(p(1));
  ble.succeed(p(2));
  await flush();
  assert.equal(rec.open.size, 2);
  // An incoming from yet another peer is over the limit.
  const extra = ble.incoming(pid(0xf0));
  await flush();
  assert.equal(extra.closedBy, "local");
  assert.equal(rec.open.size, 2);

  await clock.advance(5000);
  ble.lost(p(1)); // gone, so it does not queue again
  c1.remoteClose();
  await flush();
  assert.equal(ble.dialed.at(-1), p(4), "strongest signal first");
  ble.fail(p(4));
  await flush();
  assert.equal(ble.dialed.at(-1), p(6));
  ble.fail(p(6));
  await flush();
  assert.equal(ble.dialed.at(-1), p(3), "then the oldest sighting without rssi");
  ble.fail(p(3));
  await flush();
  assert.equal(ble.dialed.at(-1), p(5));
  ble.succeed(p(5));
  await flush();
  assert.equal(rec.open.size, 2);
  await stopClean(manager, clock, rec);
});

test("manager: connected fires once per connection; a closed peer is dialed again only if still sighted", async () => {
  const { manager, clock, rec, ble } = await setup({}, [["ble", 1]]);
  ble.found(BIG);
  ble.found(pid(0x99));
  await flush();
  const a = ble.succeed(BIG);
  const b = ble.succeed(pid(0x99));
  await flush();
  assert.equal(rec.channels.length, 2);
  ble.lost(pid(0x99));
  await clock.advance(5000);
  a.remoteClose();
  b.remoteClose();
  await flush();
  assert.equal(rec.open.size, 0);
  assert.deepEqual(ble.connects.map((c) => c.sighting.peer), [BIG]);
  assert.ok(rec.closeErrors.get(rec.channels[0]!) instanceof Error, "a broken channel reports its error");
  await stopClean(manager, clock, rec);
});

test("manager: the core closing a channel frees its slot", async () => {
  const { manager, clock, rec, ble } = await setup({ maxConnections: 1 }, [["ble", 1]]);
  ble.found(BIG);
  ble.found(pid(0x99));
  await flush();
  const a = ble.succeed(BIG);
  await flush();
  await clock.advance(5000);
  await rec.channels[0]!.close();
  await flush();
  assert.equal(a.closedBy, "local");
  assert.equal(rec.open.size, 0);
  assert.deepEqual(ble.connects.map((c) => c.sighting.peer), [pid(0x99)], "the peer that waited goes first");
  await stopClean(manager, clock, rec);
});

test("manager: a sighting of our own id is ignored", async () => {
  const { manager, clock, ble } = await setup();
  ble.found(ME);
  await clock.advance(10000);
  assert.deepEqual(ble.dialed, []);
  await stopClean(manager, clock);
});

test("manager: a channel that closes before the manager has recorded it is never reported, and the peer is dialed again", async () => {
  const { manager, clock, rec, ble } = await setup({ quickCloseMs: 1000, backoffStartMs: 1000 }, [["ble", 1]]);
  ble.found(BIG);
  await flush();
  const channel = ble.succeed();
  // Closed in the same breath: the link reports it as soon as the manager sets its handler.
  channel.remoteClose();
  await flush();
  assert.equal(rec.channels.length, 0, "the core must not be told about a channel that is already dead");
  assert.equal(rec.open.size, 0);
  await clock.advance(1000);
  assert.deepEqual(ble.dialed, [BIG, BIG], "dialed again after the back-off");
  ble.succeed();
  await flush();
  assert.equal(rec.open.size, 1);
  await stopClean(manager, clock, rec);
});
