import { test } from "node:test";
import assert from "node:assert/strict";
import { Assembler, ChunkError, Chunker, FLAG_CLOSE, FLAG_ERROR, FLAG_FIRST, FLAG_LAST } from "../src/wire/index.js";
import { randomBytes, randomInt, rng } from "./wire.helpers.js";

const code = (c: string) => (e: unknown) => e instanceof ChunkError && e.code === c;

function roundTrip(size: number, packetSize: number, seed: number): void {
  const next = rng(seed);
  const message = randomBytes(next, size);
  const packets = new Chunker(packetSize).chunk(message);
  for (const p of packets) assert.ok(p.length <= packetSize);
  const asm = new Assembler(size);
  let result: Uint8Array | undefined;
  packets.forEach((p, i) => {
    const r = asm.push(p);
    if (i < packets.length - 1) assert.equal(r, undefined);
    else result = r;
  });
  assert.deepEqual(result, message);
}

test("wire: N=20 round trip, 200 KB message", () => {
  roundTrip(200 * 1024, 20, 1);
});

test("wire: round trips across sizes and packet sizes, including the edges", () => {
  const next = rng(77);
  for (const n of [20, 21, 23, 24, 100, 185, 512]) {
    for (const size of [1, 2, n - 4, n - 3, n - 2, n, n * 2 - 6, n * 2 - 5, 1000]) {
      roundTrip(size, n, randomInt(next, 1, 1e6));
    }
  }
});

test("wire: packet flags and sizes", () => {
  const packets = new Chunker(20).chunk(new Uint8Array(40));
  // 17 payload bytes per packet: 17 + 17 + 6.
  assert.deepEqual(packets.map((p) => p.length), [20, 20, 9]);
  assert.deepEqual(packets.map((p) => p[0]), [FLAG_FIRST, 0, FLAG_LAST]);
  const single = new Chunker(20).chunk(Uint8Array.of(1));
  assert.equal(single.length, 1);
  assert.equal(single[0]?.[0], FLAG_FIRST | FLAG_LAST);
});

test("wire: sequence number is big-endian, keeps counting across messages and wraps", () => {
  const chunker = new Chunker(20);
  const asm = new Assembler(1000);
  const msg = new Uint8Array(1);
  let n = 0;
  for (let i = 0; i < 70000; i++) {
    const [p] = chunker.chunk(msg);
    assert.ok(p);
    assert.equal(((p[1] as number) << 8) | (p[2] as number), n & 0xffff);
    assert.deepEqual(asm.push(p), msg);
    n++;
  }
  assert.equal(n & 0xffff, 70000 - 65536);
});

test("wire: many messages in a row come out in order", () => {
  const next = rng(5);
  const chunker = new Chunker(23);
  const asm = new Assembler(5000);
  for (let i = 0; i < 300; i++) {
    const m = randomBytes(next, randomInt(next, 1, 400));
    let r: Uint8Array | undefined;
    for (const p of chunker.chunk(m)) r = asm.push(p);
    assert.deepEqual(r, m);
  }
});

test("wire: assembler accepts any starting sequence number, then insists on +1", () => {
  const chunker = new Chunker(20);
  for (let i = 0; i < 5; i++) chunker.chunk(Uint8Array.of(1)); // skip ahead to seq 5
  const asm = new Assembler();
  assert.deepEqual(asm.push(chunker.chunk(Uint8Array.of(7))[0] as Uint8Array), Uint8Array.of(7));
});

test("wire: a missing packet is an error", () => {
  const packets = new Chunker(20).chunk(new Uint8Array(60));
  const asm = new Assembler();
  asm.push(packets[0] as Uint8Array);
  assert.throws(() => asm.push(packets[2] as Uint8Array), code("bad-sequence"));
  assert.throws(() => asm.push(packets[1] as Uint8Array), ChunkError); // stays failed
});

test("wire: out-of-order and repeated packets are errors", () => {
  const packets = new Chunker(20).chunk(new Uint8Array(60));
  const a = new Assembler();
  a.push(packets[0] as Uint8Array);
  assert.throws(() => a.push(packets[0] as Uint8Array), ChunkError);
  const b = new Assembler();
  b.push(packets[0] as Uint8Array);
  b.push(packets[1] as Uint8Array);
  assert.throws(() => b.push(packets[1] as Uint8Array), code("bad-sequence"));
});

test("wire: a second first before a last is an error", () => {
  const chunker = new Chunker(20);
  const one = chunker.chunk(new Uint8Array(40)); // first, middle, last
  const two = chunker.chunk(new Uint8Array(40));
  const asm = new Assembler();
  asm.push(one[0] as Uint8Array);
  // Sequence is right (the next packet), but it starts a message too early.
  const early = one[1]!.slice();
  early[0] = FLAG_FIRST;
  assert.throws(() => asm.push(early), code("unexpected-first"));
  void two;
});

test("wire: a continue with no first is an error", () => {
  const packets = new Chunker(20).chunk(new Uint8Array(60));
  const asm = new Assembler();
  assert.throws(() => asm.push(packets[1] as Uint8Array), code("unexpected-continue"));
});

test("wire: a message over the maximum is an error", () => {
  const packets = new Chunker(20).chunk(new Uint8Array(100));
  const asm = new Assembler(99);
  assert.throws(
    () => {
      for (const p of packets) asm.push(p);
    },
    code("too-large"),
  );
  const ok = new Assembler(100);
  let r: Uint8Array | undefined;
  for (const p of new Chunker(20).chunk(new Uint8Array(100))) r = ok.push(p);
  assert.equal(r?.length, 100);
});

test("wire: bad packets are errors", () => {
  const asm = () => new Assembler();
  assert.throws(() => asm().push(new Uint8Array(0)), code("bad-packet"));
  assert.throws(() => asm().push(Uint8Array.from([FLAG_FIRST | FLAG_LAST, 0, 0])), code("bad-packet")); // no payload
  assert.throws(() => asm().push(Uint8Array.from([0x80 | FLAG_FIRST, 0, 0, 1])), code("bad-packet")); // unknown flag
});

test("wire: chunker rejects bad packet sizes and empty messages", () => {
  assert.throws(() => new Chunker(19), RangeError);
  assert.throws(() => new Chunker(513), RangeError);
  assert.throws(() => new Chunker(20.5), RangeError);
  assert.doesNotThrow(() => new Chunker(20));
  assert.doesNotThrow(() => new Chunker(512));
  assert.throws(() => new Chunker(20).chunk(new Uint8Array(0)), code("empty"));
});

test("wire: a close packet says goodbye, with or without an error", () => {
  const chunker = new Chunker(20);
  const asm = new Assembler();
  assert.deepEqual(asm.read(chunker.chunk(Uint8Array.of(1))[0] as Uint8Array), { kind: "message", data: Uint8Array.of(1) });
  const bye = chunker.close();
  assert.deepEqual([...bye], [FLAG_CLOSE, 0, 1]);
  assert.deepEqual(asm.read(bye), { kind: "close", error: false });

  const second = new Chunker(20);
  const asm2 = new Assembler();
  const bad = second.close(true);
  assert.equal(bad[0], FLAG_CLOSE | FLAG_ERROR);
  assert.deepEqual(asm2.read(bad), { kind: "close", error: true });
});

test("wire: the close packet uses the next sequence number and counts like any other", () => {
  const chunker = new Chunker(20);
  chunker.chunk(new Uint8Array(40)); // 3 packets: 0, 1, 2
  assert.equal(chunker.close()[2], 3);
  assert.equal(chunker.chunk(Uint8Array.of(1))[0]?.[2], 4);
  const wrap = new Chunker(20);
  for (let i = 0; i < 65535; i++) wrap.chunk(Uint8Array.of(1));
  const last = wrap.close();
  assert.equal(((last[1] as number) << 8) | (last[2] as number), 65535);
  assert.equal(wrap.chunk(Uint8Array.of(1))[0]?.[2], 0);
});

test("wire: after a close the assembler refuses more, and push() reports it as a closed error", () => {
  const chunker = new Chunker(20);
  const asm = new Assembler();
  assert.throws(() => asm.push(chunker.close()), code("closed"));
  assert.throws(() => asm.read(chunker.chunk(Uint8Array.of(1))[0] as Uint8Array), ChunkError);
});

test("wire: a close packet in the middle of a message, with data, or with first or last is an error", () => {
  const packets = new Chunker(20).chunk(new Uint8Array(60));
  const mid = new Assembler();
  mid.read(packets[0] as Uint8Array);
  // The first packet had sequence 0, so the next one must be 1.
  const closeNext = Uint8Array.from([FLAG_CLOSE, 0, 1]);
  assert.throws(() => mid.read(closeNext), code("bad-packet"));

  assert.throws(() => new Assembler().read(Uint8Array.from([FLAG_CLOSE, 0, 0, 9])), code("bad-packet"));
  assert.throws(() => new Assembler().read(Uint8Array.from([FLAG_CLOSE | FLAG_FIRST, 0, 0])), code("bad-packet"));
  assert.throws(() => new Assembler().read(Uint8Array.from([FLAG_CLOSE | FLAG_LAST, 0, 0])), code("bad-packet"));
  // The error bit means nothing without close.
  assert.throws(() => new Assembler().read(Uint8Array.from([FLAG_ERROR | FLAG_FIRST | FLAG_LAST, 0, 0, 1])), code("bad-packet"));
});

test("wire: a close packet with a gap in the sequence is an error", () => {
  const asm = new Assembler();
  asm.read(new Chunker(20).chunk(Uint8Array.of(1))[0] as Uint8Array); // seq 0
  assert.throws(() => asm.read(Uint8Array.from([FLAG_CLOSE, 0, 5])), code("bad-sequence"));
});

test("wire: chunk() can use a different packet size for one message", () => {
  const chunker = new Chunker(512);
  assert.deepEqual(chunker.chunk(new Uint8Array(40), 20).map((p) => p.length), [20, 20, 9]);
  assert.throws(() => chunker.chunk(Uint8Array.of(1), 19), RangeError);
});
