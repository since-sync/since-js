// Cutting a message into small packets for Bluetooth, and putting it back.
//
// Packet layout:
//   flags     1 byte   bit 0 = first packet of a message, bit 1 = last packet
//   sequence  2 bytes  big-endian, +1 for every packet, wraps from 65535 to 0
//   payload   1 or more bytes
//
// The sequence keeps counting across messages. The Assembler accepts any
// sequence number on the very first packet it sees, then insists on +1.
// Any break in the rules is a ChunkError; the caller closes the channel.

export const PACKET_HEADER_LENGTH = 3;
export const MIN_PACKET_SIZE = 20;
export const MAX_PACKET_SIZE = 512;
export const FLAG_FIRST = 0x01;
export const FLAG_LAST = 0x02;
export const DEFAULT_MAX_CHUNKED_MESSAGE = 1024 * 1024;

export type ChunkErrorCode =
  | "bad-packet"
  | "bad-sequence"
  | "unexpected-continue"
  | "unexpected-first"
  | "too-large"
  | "empty";

export class ChunkError extends Error {
  constructor(readonly code: ChunkErrorCode, message: string) {
    super(message);
    this.name = "ChunkError";
  }
}

/** Cuts messages into packets of at most `packetSize` bytes. */
export class Chunker {
  private seq = 0;

  constructor(readonly packetSize: number) {
    if (!Number.isInteger(packetSize) || packetSize < MIN_PACKET_SIZE || packetSize > MAX_PACKET_SIZE) {
      throw new RangeError(`packetSize must be an integer from ${MIN_PACKET_SIZE} to ${MAX_PACKET_SIZE}`);
    }
  }

  /** Returns the packets for one message, in the order they must be sent. */
  chunk(message: Uint8Array): Uint8Array[] {
    if (message.length === 0) throw new ChunkError("empty", "empty messages are not allowed");
    const room = this.packetSize - PACKET_HEADER_LENGTH;
    const packets: Uint8Array[] = [];
    for (let at = 0; at < message.length; at += room) {
      const end = Math.min(at + room, message.length);
      const packet = new Uint8Array(PACKET_HEADER_LENGTH + end - at);
      packet[0] = (at === 0 ? FLAG_FIRST : 0) | (end === message.length ? FLAG_LAST : 0);
      packet[1] = this.seq >> 8;
      packet[2] = this.seq & 0xff;
      this.seq = (this.seq + 1) & 0xffff;
      packet.set(message.subarray(at, end), PACKET_HEADER_LENGTH);
      packets.push(packet);
    }
    return packets;
  }
}

/** Puts packets back into messages. After it throws it stays failed. */
export class Assembler {
  private nextSeq: number | null = null;
  private parts: Uint8Array[] = [];
  private size = 0;
  private inMessage = false;
  private failure: ChunkError | null = null;

  constructor(readonly maxMessage: number = DEFAULT_MAX_CHUNKED_MESSAGE) {
    if (!Number.isInteger(maxMessage) || maxMessage < 1) throw new RangeError("maxMessage must be a positive integer");
  }

  /** Feeds one packet. Returns the whole message when this was the last packet, otherwise undefined. */
  push(packet: Uint8Array): Uint8Array | undefined {
    if (this.failure) throw this.failure;
    if (packet.length <= PACKET_HEADER_LENGTH) throw this.fail("bad-packet", "packet has no payload");
    const flags = packet[0] as number;
    if ((flags & ~(FLAG_FIRST | FLAG_LAST)) !== 0) throw this.fail("bad-packet", "unknown flag bits");
    const seq = ((packet[1] as number) << 8) | (packet[2] as number);
    if (this.nextSeq !== null && seq !== this.nextSeq) {
      throw this.fail("bad-sequence", `expected packet ${this.nextSeq}, got ${seq}`);
    }
    const first = (flags & FLAG_FIRST) !== 0;
    const last = (flags & FLAG_LAST) !== 0;
    if (first && this.inMessage) throw this.fail("unexpected-first", "a new message started before the last one ended");
    if (!first && !this.inMessage) throw this.fail("unexpected-continue", "packet continues a message that never started");

    this.nextSeq = (seq + 1) & 0xffff;
    this.inMessage = true;
    const payload = packet.subarray(PACKET_HEADER_LENGTH);
    this.size += payload.length;
    if (this.size > this.maxMessage) throw this.fail("too-large", `message is over the limit of ${this.maxMessage} bytes`);
    this.parts.push(payload.slice());
    if (!last) return undefined;

    const message = new Uint8Array(this.size);
    let at = 0;
    for (const p of this.parts) {
      message.set(p, at);
      at += p.length;
    }
    this.reset();
    return message;
  }

  private reset(): void {
    this.parts = [];
    this.size = 0;
    this.inMessage = false;
  }

  private fail(code: ChunkErrorCode, message: string): ChunkError {
    this.failure = new ChunkError(code, message);
    this.reset();
    return this.failure;
  }
}
