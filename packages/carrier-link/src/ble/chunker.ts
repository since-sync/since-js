// Private minimal packet chunker for the Bluetooth link.
// To be swapped for wire/chunks.ts at integration.
//
// Packet: flags (1 byte), sequence number (2 bytes, big endian, wraps), data.
// Flags: 0x01 first packet of a message, 0x02 last packet of a message,
// 0x04 the sender is closing the channel (no data), 0x08 together with it:
// the close is because of an error.
// The sequence number counts every packet sent in one direction on one
// connection, across messages.

const FIRST = 0x01;
const LAST = 0x02;
const CLOSE = 0x04;
const ERROR = 0x08;
export const HEADER = 3;

export class ChunkError extends Error {}

export function seqNext(seq: number): number {
  return (seq + 1) & 0xffff;
}

function packet(flags: number, seq: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(HEADER + data.length);
  out[0] = flags;
  out[1] = seq >> 8;
  out[2] = seq & 0xff;
  out.set(data, HEADER);
  return out;
}

/** Cut a message into packets of at most packetSize bytes each. */
export function chunkMessage(
  message: Uint8Array,
  packetSize: number,
  startSeq: number,
): { packets: Uint8Array[]; nextSeq: number } {
  const room = packetSize - HEADER;
  if (room < 1) throw new ChunkError("Packet size too small");
  const packets: Uint8Array[] = [];
  let seq = startSeq;
  let offset = 0;
  do {
    const end = Math.min(message.length, offset + room);
    let flags = 0;
    if (offset === 0) flags |= FIRST;
    if (end === message.length) flags |= LAST;
    packets.push(packet(flags, seq, message.subarray(offset, end)));
    seq = seqNext(seq);
    offset = end;
  } while (offset < message.length);
  return { packets, nextSeq: seq };
}

export function closePacket(seq: number, error: boolean): Uint8Array {
  return packet(error ? CLOSE | ERROR : CLOSE, seq, new Uint8Array(0));
}

export type Piece = { kind: "message"; data: Uint8Array } | { kind: "close"; error: boolean } | { kind: "partial" };

/** Puts packets back together. Throws ChunkError on anything out of order. */
export class Assembler {
  private expected: number | undefined;
  private parts: Uint8Array[] = [];
  private size = 0;
  private inMessage = false;

  constructor(private readonly maxMessage: number) {}

  push(bytes: Uint8Array): Piece {
    if (bytes.length < HEADER) throw new ChunkError("Packet too short");
    const flags = bytes[0]!;
    const seq = (bytes[1]! << 8) | bytes[2]!;
    if (this.expected !== undefined && seq !== this.expected) {
      throw new ChunkError("Packet missing or out of order");
    }
    this.expected = seqNext(seq);

    if (flags & CLOSE) {
      if (this.inMessage) throw new ChunkError("Peer closed in the middle of a message");
      return { kind: "close", error: (flags & ERROR) !== 0 };
    }
    if (flags & FIRST) {
      if (this.inMessage) throw new ChunkError("A new message started before the last one ended");
      this.inMessage = true;
      this.parts = [];
      this.size = 0;
    } else if (!this.inMessage) {
      throw new ChunkError("Packet without the start of a message");
    }
    const data = bytes.subarray(HEADER);
    this.size += data.length;
    if (this.size > this.maxMessage) throw new ChunkError("Message is larger than the maximum");
    this.parts.push(data);
    if (!(flags & LAST)) return { kind: "partial" };

    const message = new Uint8Array(this.size);
    let at = 0;
    for (const p of this.parts) {
      message.set(p, at);
      at += p.length;
    }
    this.parts = [];
    this.size = 0;
    this.inMessage = false;
    return { kind: "message", data: message };
  }
}
