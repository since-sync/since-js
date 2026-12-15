import { test } from "node:test";
import assert from "node:assert/strict";
import { Assembler, ChunkError, chunkMessage, closePacket } from "../src/ble/chunker.js";
import { pattern } from "./ble.helpers.js";

function roundTrip(size: number, packet: number, max = 1 << 20): Uint8Array {
  const { packets } = chunkMessage(pattern(size), packet, 0);
  for (const p of packets) assert.ok(p.length <= packet);
  const a = new Assembler(max);
  let last;
  for (const p of packets) last = a.push(p);
  assert.equal(last?.kind, "message");
  return (last as { data: Uint8Array }).data;
}

test("ble chunker: messages of every size survive", () => {
  for (const size of [0, 1, 17, 18, 19, 1000]) assert.deepEqual(roundTrip(size, 20), pattern(size));
});

test("ble chunker: sequence numbers wrap and keep counting across messages", () => {
  const a = new Assembler(100);
  let seq = 65534;
  for (let i = 0; i < 4; i++) {
    const { packets, nextSeq } = chunkMessage(new Uint8Array([i]), 20, seq);
    seq = nextSeq;
    for (const p of packets) assert.equal(a.push(p).kind, "message");
  }
  assert.equal(seq, 2);
});

test("ble chunker: a gap is an error", () => {
  const { packets } = chunkMessage(pattern(100), 20, 0);
  const a = new Assembler(1000);
  a.push(packets[0]!);
  assert.throws(() => a.push(packets[2]!), ChunkError);
});

test("ble chunker: a repeated first packet is an error", () => {
  const one = chunkMessage(pattern(100), 20, 0).packets;
  const again = chunkMessage(pattern(100), 20, 1).packets;
  const a = new Assembler(1000);
  a.push(one[0]!);
  assert.throws(() => a.push(again[0]!), ChunkError);
});

test("ble chunker: a message over the maximum is an error", () => {
  const { packets } = chunkMessage(pattern(100), 20, 0);
  const a = new Assembler(50);
  assert.throws(() => packets.forEach((p) => a.push(p)), ChunkError);
});

test("ble chunker: a middle packet without a start is an error, and close mid message too", () => {
  const { packets } = chunkMessage(pattern(100), 20, 0);
  assert.throws(() => new Assembler(1000).push(packets[1]!), ChunkError);
  const a = new Assembler(1000);
  a.push(packets[0]!);
  assert.throws(() => a.push(closePacket(1, false)), ChunkError);
});
