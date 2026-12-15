import { test } from "node:test";
import assert from "node:assert/strict";
import { OTHER_TAG, TAG, hex, nextMessage, pattern, rig, watch } from "./ble.helpers.js";
import { SERVICE_UUID, RX_CHAR_UUID, TX_CHAR_UUID, ADVERT_CHAR_UUID } from "../src/ble/index.js";

test("ble: the three characteristic ids and the service id are all different", () => {
  assert.equal(new Set([SERVICE_UUID, RX_CHAR_UUID, TX_CHAR_UUID, ADVERT_CHAR_UUID]).size, 4);
});

// Discovery

test("ble: finds a peer when the advert carries service data", async () => {
  const r = rig();
  const a = r.add("a");
  const b = r.add("b");
  await a.start();
  await b.start();
  await r.world.settle();
  assert.equal(a.found.length, 1);
  assert.equal(a.found[0]!.peer, b.peerHex);
  assert.equal(a.found[0]!.link, "ble");
  assert.equal(a.found[0]!.rssi, -60);
  assert.equal(b.found[0]!.peer, a.peerHex);
  await a.link.stop();
  await b.link.stop();
});

test("ble: finds a peer when the platform gives no service data", async () => {
  const r = rig();
  const a = r.add("a", { radio: { supportsServiceData: false } });
  const b = r.add("b", { radio: { supportsServiceData: false } });
  await a.start();
  await b.start();
  await r.world.settle();
  assert.equal(a.found[0]?.peer, b.peerHex);
  assert.equal(b.found[0]?.peer, a.peerHex);
  assert.equal(a.radio.connectCalls, 1);
  await a.link.stop();
  await b.link.stop();
});

test("ble: a different tag in service data is ignored without connecting", async () => {
  const r = rig();
  const a = r.add("a");
  const c = r.add("c", { tag: OTHER_TAG });
  await a.start();
  await c.start();
  await r.world.settle();
  r.world.tick();
  await r.world.settle();
  assert.equal(a.found.length, 0);
  assert.equal(c.found.length, 0);
  assert.equal(a.radio.connectCalls, 0);
  assert.equal(c.radio.connectCalls, 0);
  await a.link.stop();
  await c.link.stop();
});

test("ble: a different tag without service data is probed once per 10 minutes", async () => {
  const r = rig();
  const a = r.add("a", { radio: { supportsServiceData: false } });
  const c = r.add("c", { tag: OTHER_TAG, radio: { supportsServiceData: false }, link: {} });
  await a.start();
  await c.start();
  await r.world.settle();
  assert.equal(a.radio.connectCalls, 1);
  assert.equal(a.found.length, 0);
  assert.equal(a.radio.openLinks, 0, "probe connection is dropped again");

  for (let i = 0; i < 5; i++) {
    r.clock.advance(60_000);
    r.world.tick();
    await r.world.settle();
  }
  assert.equal(a.radio.connectCalls, 1, "not probed again inside 10 minutes");

  r.clock.advance(6 * 60_000);
  r.world.tick();
  await r.world.settle();
  assert.equal(a.radio.connectCalls, 2, "probed again after 10 minutes");
  assert.equal(a.found.length, 0);
  await a.link.stop();
  await c.link.stop();
});

test("ble: lost fires after no sighting for lostAfterMs and found fires again on return", async () => {
  const r = rig();
  const a = r.add("a");
  const b = r.add("b");
  await a.start();
  await b.start();
  await r.world.settle();
  assert.equal(a.found.length, 1);

  // Seen again every 5 seconds: never lost.
  for (let i = 0; i < 6; i++) {
    r.clock.advance(5000);
    r.world.tick();
    await r.world.settle();
  }
  assert.deepEqual(a.lost, []);

  r.world.setInRange("a", "b", false);
  r.clock.advance(14_000);
  assert.deepEqual(a.lost, []);
  r.clock.advance(2000);
  assert.deepEqual(a.lost, [b.peerHex]);

  const before = a.found.length;
  r.world.setInRange("a", "b", true);
  await r.world.settle();
  assert.ok(a.found.length > before);
  await a.link.stop();
  await b.link.stop();
});

test("ble: lostAfterMs can be set", async () => {
  const r = rig();
  const a = r.add("a", { link: { lostAfterMs: 3000 } });
  const b = r.add("b");
  await a.start();
  await b.start();
  await r.world.settle();
  r.world.setInRange("a", "b", false);
  r.clock.advance(3100);
  assert.deepEqual(a.lost, [b.peerHex]);
  await a.link.stop();
  await b.link.stop();
});

// Connecting and exchanging

async function connected(mtu: number, max?: number) {
  const r = rig(mtu);
  const link = max ? { maxMessage: max } : {};
  const a = r.add("a", { link });
  const b = r.add("b", { link });
  await a.start();
  await b.start();
  await r.world.settle();
  const ca = await a.link.connect(a.sightingOf(b));
  await r.world.settle();
  assert.equal(b.incoming.length, 1);
  const cb = b.incoming[0]!;
  return { r, a, b, ca, cb, wa: watch(ca), wb: watch(cb) };
}

test("ble: connect uses the probe connection and tells the peripheral who we are", async () => {
  const { r, a, b, ca, cb } = await connected(517);
  assert.equal(a.radio.connectCalls, 1, "one connection: the probe is reused");
  assert.equal(ca.peer, b.peerHex);
  assert.equal(cb.peer, a.peerHex);
  assert.equal(ca.link, "ble");
  assert.equal(a.radio.openLinks, 2, "our probe to b and b's probe to us");
  await ca.close();
  await r.world.settle();
  await a.link.stop();
  await b.link.stop();
});

test("ble: a probe kept too long is let go and connect dials again", async () => {
  const r = rig();
  const a = r.add("a");
  const b = r.add("b");
  await a.start();
  await b.start();
  await r.world.settle();
  assert.equal(a.radio.openLinks, 2, "our probe to b and b's probe to us");
  r.clock.advance(10_500);
  r.world.tick();
  await r.world.settle();
  assert.equal(a.radio.openLinks, 0);
  const ca = await a.link.connect(a.sightingOf(b));
  assert.equal(a.radio.connectCalls, 2);
  await ca.close();
  await r.world.settle();
  await a.link.stop();
  await b.link.stop();
});

for (const [mtu, size] of [
  [517, 1],
  [23, 1],
  [23, 10 * 1024],
  [185, 10 * 1024],
  [517, 256 * 1024],
] as const) {
  test(`ble: ${size} bytes both ways at mtu ${mtu}`, async () => {
    const { r, a, b, ca, cb, wa, wb } = await connected(mtu);
    const data = pattern(size);
    await ca.send(data);
    assert.deepEqual(await nextMessage(wb, r.world), data);
    const back = pattern(size).map((x) => x ^ 0x5a);
    await cb.send(back);
    assert.deepEqual(await nextMessage(wa, r.world), back);
    // Two in a row stay in order.
    await Promise.all([ca.send(new Uint8Array([1])), ca.send(new Uint8Array([2, 2]))]);
    await r.world.settle();
    assert.deepEqual(wb.messages.map((m) => m.length), [1, 2]);
    await ca.close();
    await r.world.settle();
    assert.ok(wb.closed.done);
    assert.equal(wb.closed.error, undefined, "a clean close is not an error");
    await a.link.stop();
    await b.link.stop();
  });
}

test("ble: an empty message is refused and the channel stays usable", async () => {
  const { r, a, b, ca, wb } = await connected(23);
  await assert.rejects(ca.send(new Uint8Array(0)));
  await ca.send(Uint8Array.of(5));
  await r.world.settle();
  assert.deepEqual(wb.messages, [Uint8Array.of(5)]);
  await a.link.stop();
  await b.link.stop();
});

test("ble: packets never exceed mtu minus 3", async () => {
  const { r, a, b, ca, wb } = await connected(23);
  const sizes: number[] = [];
  // Watch what the peripheral receives.
  b.radio.onWrite((_c, _id, bytes) => sizes.push(bytes.length));
  await ca.send(pattern(200));
  await r.world.settle();
  assert.ok(sizes.length > 5);
  assert.ok(Math.max(...sizes) <= 20);
  assert.equal(wb.messages.length, 1);
  await a.link.stop();
  await b.link.stop();
});

test("ble: an oversize message is rejected and the channel stays usable", async () => {
  const { r, a, b, ca, wb } = await connected(517);
  assert.equal(a.link.maxMessage, 256 * 1024);
  await assert.rejects(ca.send(new Uint8Array(256 * 1024 + 1)), /over the limit/);
  await ca.send(new Uint8Array([7]));
  assert.deepEqual(await nextMessage(wb, r.world), new Uint8Array([7]));
  await a.link.stop();
  await b.link.stop();
});

test("ble: a message over the receiver's maximum closes both channels with an error", async () => {
  const r = rig();
  const a = r.add("a");
  const b = r.add("b", { link: { maxMessage: 1000 } });
  await a.start();
  await b.start();
  await r.world.settle();
  const ca = await a.link.connect(a.sightingOf(b));
  await r.world.settle();
  const wa = watch(ca);
  const wb = watch(b.incoming[0]!);
  await ca.send(pattern(5000)).catch(() => undefined);
  await r.world.settle();
  assert.ok(wb.closed.error);
  assert.ok(wa.closed.error);
  assert.equal(wb.messages.length, 0);
  await a.link.stop();
  await b.link.stop();
});

test("ble: send resolves only when the radio has accepted the last packet", async () => {
  const { r, a, b, ca, wb } = await connected(23);
  r.world.setStalled(true);
  let done = false;
  const p = ca.send(pattern(100)).then(() => (done = true));
  await r.world.settle();
  assert.equal(done, false);
  r.world.setStalled(false);
  await p;
  await r.world.settle();
  assert.equal(wb.messages.length, 1);
  await a.link.stop();
  await b.link.stop();
});

test("ble: a lost packet closes the receiving channel with an error, and the sender hears of it", async () => {
  const { r, a, b, ca, cb, wa, wb } = await connected(23);
  void cb;
  r.world.dropNext(1);
  await ca.send(pattern(100)).catch(() => undefined);
  await r.world.settle();
  assert.ok(wb.closed.error, "receiver saw the gap");
  assert.ok(wa.closed.error, "sender is told the other side failed");
  assert.equal(wb.messages.length, 0);
  await a.link.stop();
  await b.link.stop();
});

test("ble: with total packet loss the sender gets no message through but nothing crashes", async () => {
  const { r, a, b, ca, wb } = await connected(517);
  r.world.lossy = true;
  await ca.send(new Uint8Array([1]));
  await r.world.settle();
  assert.equal(wb.messages.length, 0);
  r.world.lossy = false;
  await ca.send(new Uint8Array([2]));
  await r.world.settle();
  assert.ok(wb.closed.error, "the next packet shows a gap");
  await a.link.stop();
  await b.link.stop();
});

test("ble: out of range in the middle of a message closes both channels with an error and fires lost", async () => {
  const { r, a, b, ca, wa, wb } = await connected(23);
  r.world.setStalled(true);
  const sending = ca.send(pattern(10 * 1024));
  sending.catch(() => undefined);
  await r.world.settle();
  r.world.setInRange("a", "b", false);
  r.world.setStalled(false);
  await assert.rejects(sending);
  await r.world.settle();
  assert.ok(wa.closed.error);
  assert.ok(wb.closed.error);
  assert.equal(wb.messages.length, 0);
  await assert.rejects(ca.send(new Uint8Array([1])), /closed/);
  r.clock.advance(15_000);
  assert.deepEqual(a.lost, [b.peerHex]);
  assert.deepEqual(b.lost, [a.peerHex]);
  await a.link.stop();
  await b.link.stop();
});

test("ble: the peripheral closing tells the central, which lets the connection go", async () => {
  const { r, a, b, cb, wa, wb } = await connected(517);
  await cb.close();
  await r.world.settle();
  assert.ok(wb.closed.done);
  assert.ok(wa.closed.done);
  assert.equal(wa.closed.error, undefined);
  assert.equal(a.radio.openLinks, 1, "only b's probe into a is left");
  await a.link.stop();
  await b.link.stop();
});

// Radio state

test("ble: radio off fires unavailable, closes channels, stops; radio on restarts by itself", async () => {
  const { r, a, b, ca, wa } = await connected(517);
  a.radio.setState("poweredOff");
  await r.world.settle();
  assert.deepEqual(a.unavailable, ["Bluetooth is turned off"]);
  assert.ok(wa.closed.error);
  assert.deepEqual(a.lost, [b.peerHex]);
  assert.equal(a.radio.scanning, undefined);
  assert.equal(a.radio.advertising, undefined);
  assert.equal(r.clock.runningTimers, 1, "only b's timer is left");
  await assert.rejects(a.link.connect(a.sightingOf(b)), /turned off/);
  void ca;

  const before = a.found.length;
  a.radio.setState("poweredOn");
  await r.world.settle();
  assert.ok(a.radio.scanning);
  assert.ok(a.radio.advertising);
  assert.equal(a.unavailable.length, 1);
  assert.ok(a.found.length > before, "finds b again");
  const again = await a.link.connect(a.sightingOf(b));
  const wb2 = watch(b.incoming[b.incoming.length - 1]!);
  await again.send(new Uint8Array([9]));
  assert.deepEqual(await nextMessage(wb2, r.world), new Uint8Array([9]));
  await a.link.stop();
  await b.link.stop();
});

test("ble: starting with the radio off waits, says why, and starts when it comes on", async () => {
  const r = rig();
  const a = r.add("a");
  const b = r.add("b");
  a.radio.setState("unauthorized");
  await a.start();
  await b.start();
  await r.world.settle();
  assert.deepEqual(a.unavailable, ["Bluetooth permission was refused"]);
  assert.equal(a.radio.scanning, undefined);
  a.radio.setState("unsupported");
  assert.equal(a.unavailable.length, 2);
  a.radio.setState("poweredOn");
  await r.world.settle();
  assert.equal(a.found[0]?.peer, b.peerHex);
  await a.link.stop();
  await b.link.stop();
});

// Both sides dial

test("ble: two devices that both connect as central each end with two usable channels", async () => {
  const r = rig(185);
  const a = r.add("a");
  const b = r.add("b");
  await a.start();
  await b.start();
  await r.world.settle();
  const [ab, ba] = await Promise.all([a.link.connect(a.sightingOf(b)), b.link.connect(b.sightingOf(a))]);
  await r.world.settle();
  assert.equal(a.incoming.length, 1);
  assert.equal(b.incoming.length, 1);
  assert.equal(a.incoming[0]!.peer, b.peerHex);
  assert.equal(b.incoming[0]!.peer, a.peerHex);

  const w = { ab: watch(ab), ba: watch(ba), ai: watch(a.incoming[0]!), bi: watch(b.incoming[0]!) };
  const x = pattern(3000);
  const y = pattern(3000).map((v) => v ^ 0xff);
  // ab (a as central) pairs with b's incoming; ba (b as central) pairs with a's incoming.
  await ab.send(x);
  await b.incoming[0]!.send(y);
  await ba.send(y);
  await a.incoming[0]!.send(x);
  assert.deepEqual(await nextMessage(w.bi, r.world), x);
  assert.deepEqual(await nextMessage(w.ab, r.world), y);
  assert.deepEqual(await nextMessage(w.ai, r.world), y);
  assert.deepEqual(await nextMessage(w.ba, r.world), x);

  // The manager picks one and closes the other; the kept one is unaffected.
  await ba.close();
  await r.world.settle();
  assert.ok(w.ai.closed.done);
  assert.equal(w.ab.closed.done, false);
  await ab.send(new Uint8Array([1]));
  assert.deepEqual(await nextMessage(w.bi, r.world), new Uint8Array([1]));
  await a.link.stop();
  await b.link.stop();
});

// Stopping

test("ble: stop leaves nothing running", async () => {
  const { r, a, b, ca, wa, wb } = await connected(517);
  await ca.send(new Uint8Array([1]));
  await r.world.settle();
  const foundBefore = a.found.length;
  await a.link.stop();
  await b.link.stop();
  await r.world.settle();
  for (const n of [a, b]) {
    assert.equal(n.radio.scanning, undefined);
    assert.equal(n.radio.advertising, undefined);
    assert.equal(n.radio.openLinks, 0);
    assert.equal(n.radio.handlerCount, 0);
    assert.ok(n.radio.idle);
  }
  assert.equal(r.clock.runningTimers, 0);
  assert.ok(wa.closed.done && wb.closed.done);
  assert.equal(wa.closed.error, undefined);
  r.world.tick();
  r.clock.advance(60_000);
  await r.world.settle();
  assert.equal(a.found.length, foundBefore);
  assert.deepEqual(a.lost, []);
  assert.deepEqual(a.unavailable, []);
  await a.link.stop();
  assert.equal(hex(a.advert.tag), hex(TAG));
});

test("ble: stop works while a probe is in flight, and the link can start again", async () => {
  const r = rig();
  const a = r.add("a");
  const b = r.add("b");
  await a.start();
  await b.start();
  await a.link.stop();
  await r.world.settle();
  assert.ok(a.radio.idle);
  assert.equal(a.found.length, 0);
  await a.start();
  await r.world.settle();
  assert.equal(a.found.length, 1);
  await a.link.stop();
  await b.link.stop();
});
