import { test } from "node:test";
import assert from "node:assert/strict";
import { FrameError, FrameReader, FrameWriter } from "../src/wire/index.js";
import { randomBytes, randomInt, rng } from "./wire.helpers.js";

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

test("wire: frame has a 4-byte big-endian length", () => {
  const framed = new FrameWriter().frame(Uint8Array.from([9, 8, 7]));
  assert.deepEqual([...framed], [0, 0, 0, 3, 9, 8, 7]);
});

test("wire: random messages split at random boundaries come out identical and in order", () => {
  const next = rng(12345);
  for (let round = 0; round < 200; round++) {
    const messages: Uint8Array[] = [];
    const count = randomInt(next, 1, 12);
    for (let i = 0; i < count; i++) {
      const size = next() < 0.1 ? randomInt(next, 1000, 70000) : randomInt(next, 1, 300);
      messages.push(randomBytes(next, size));
    }
    const writer = new FrameWriter(100000);
    const stream = concat(messages.map((m) => writer.frame(m)));
    const reader = new FrameReader(100000);
    const out: Uint8Array[] = [];
    let at = 0;
    while (at < stream.length) {
      // Pieces from 1 byte up, so headers get split too.
      const take = Math.min(stream.length - at, next() < 0.5 ? randomInt(next, 1, 5) : randomInt(next, 1, 9000));
      out.push(...reader.push(stream.subarray(at, at + take)));
      at += take;
    }
    assert.equal(out.length, messages.length);
    out.forEach((m, i) => assert.deepEqual(m, messages[i]));
    assert.equal(reader.pending, 0);
  }
});

test("wire: one byte at a time works", () => {
  const writer = new FrameWriter();
  const stream = concat([writer.frame(Uint8Array.from([1])), writer.frame(Uint8Array.from([2, 3]))]);
  const reader = new FrameReader();
  const out: Uint8Array[] = [];
  for (const b of stream) out.push(...reader.push(Uint8Array.of(b)));
  assert.deepEqual(out.map((m) => [...m]), [[1], [2, 3]]);
});

test("wire: a message at exactly the limit passes, one byte over is refused", () => {
  const writer = new FrameWriter(10);
  const reader = new FrameReader(10);
  assert.equal(reader.push(writer.frame(new Uint8Array(10)))[0]?.length, 10);
  assert.throws(() => writer.frame(new Uint8Array(11)), (e) => e instanceof FrameError && e.code === "too-large");
});

test("wire: reader refuses a larger length as soon as the header is read, and stays failed", () => {
  const reader = new FrameReader(100);
  const header = Uint8Array.from([0, 0, 0, 101]);
  assert.throws(() => reader.push(header), (e) => e instanceof FrameError && e.code === "too-large");
  assert.throws(() => reader.push(Uint8Array.of(1)), FrameError);
});

test("wire: a huge length does not allocate memory", () => {
  const reader = new FrameReader(1000);
  assert.throws(() => reader.push(Uint8Array.from([0xff, 0xff, 0xff, 0xff])), (e) => e instanceof FrameError && e.code === "too-large");
});

test("wire: zero-length frames are refused on both sides", () => {
  assert.throws(() => new FrameWriter().frame(new Uint8Array(0)), (e) => e instanceof FrameError && e.code === "empty");
  const reader = new FrameReader();
  assert.throws(() => reader.push(new Uint8Array(4)), (e) => e instanceof FrameError && e.code === "empty");
  // Even when it arrives after a good message in the same chunk.
  const r2 = new FrameReader();
  const good = new FrameWriter().frame(Uint8Array.of(5));
  assert.throws(() => r2.push(Uint8Array.from([...good, 0, 0, 0, 0])), FrameError);
});

test("wire: limits must be sensible", () => {
  assert.throws(() => new FrameReader(0), RangeError);
  assert.throws(() => new FrameWriter(1.5), RangeError);
});
