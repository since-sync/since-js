// Message framing over a byte stream: 4-byte big-endian length, then the message.
//
// Rules:
// - A message must be 1 to maxMessage bytes. A zero-length message is refused
//   on both sides: nothing in the protocol needs one, and a stream of zero
//   lengths would let a peer make the reader spin without ever sending data.
// - A length above maxMessage is refused before any memory is set aside for it.
// - After the reader throws it stays failed. The caller closes the channel.

export const FRAME_HEADER_LENGTH = 4;
export const DEFAULT_MAX_FRAME = 16 * 1024 * 1024;

export type FrameErrorCode = "too-large" | "empty";

export class FrameError extends Error {
  constructor(readonly code: FrameErrorCode, message: string) {
    super(message);
    this.name = "FrameError";
  }
}

function checkMax(maxMessage: number): void {
  if (!Number.isInteger(maxMessage) || maxMessage < 1 || maxMessage > 0xffffffff) {
    throw new RangeError("maxMessage must be an integer from 1 to 4294967295");
  }
}

/** Turns messages into bytes for the stream. */
export class FrameWriter {
  constructor(readonly maxMessage: number = DEFAULT_MAX_FRAME) {
    checkMax(maxMessage);
  }

  /** Returns the length prefix followed by the message, as one array. */
  frame(message: Uint8Array): Uint8Array {
    if (message.length === 0) throw new FrameError("empty", "empty messages are not allowed");
    if (message.length > this.maxMessage) {
      throw new FrameError("too-large", `message of ${message.length} bytes is over the limit of ${this.maxMessage}`);
    }
    const out = new Uint8Array(FRAME_HEADER_LENGTH + message.length);
    new DataView(out.buffer).setUint32(0, message.length, false);
    out.set(message, FRAME_HEADER_LENGTH);
    return out;
  }
}

/** Takes bytes in any size of piece and gives back whole messages. */
export class FrameReader {
  private readonly header = new Uint8Array(FRAME_HEADER_LENGTH);
  private headerFill = 0;
  private body: Uint8Array | null = null;
  private bodyFill = 0;
  private failure: FrameError | null = null;

  constructor(readonly maxMessage: number = DEFAULT_MAX_FRAME) {
    checkMax(maxMessage);
  }

  /** Bytes of a message that has started but is not finished. */
  get pending(): number {
    return this.headerFill + this.bodyFill;
  }

  /** Feeds a chunk. Returns every message that is now complete, in order. Throws FrameError on a bad length. */
  push(chunk: Uint8Array): Uint8Array[] {
    if (this.failure) throw this.failure;
    const out: Uint8Array[] = [];
    let at = 0;
    while (at < chunk.length) {
      if (this.body === null) {
        const take = Math.min(FRAME_HEADER_LENGTH - this.headerFill, chunk.length - at);
        this.header.set(chunk.subarray(at, at + take), this.headerFill);
        this.headerFill += take;
        at += take;
        if (this.headerFill < FRAME_HEADER_LENGTH) break;
        const length = new DataView(this.header.buffer).getUint32(0, false);
        if (length === 0) throw this.fail("empty", "zero-length frame");
        if (length > this.maxMessage) throw this.fail("too-large", `frame of ${length} bytes is over the limit of ${this.maxMessage}`);
        this.body = new Uint8Array(length);
        this.bodyFill = 0;
        this.headerFill = 0;
      } else {
        const take = Math.min(this.body.length - this.bodyFill, chunk.length - at);
        this.body.set(chunk.subarray(at, at + take), this.bodyFill);
        this.bodyFill += take;
        at += take;
        if (this.bodyFill === this.body.length) {
          out.push(this.body);
          this.body = null;
          this.bodyFill = 0;
        }
      }
    }
    return out;
  }

  private fail(code: FrameErrorCode, message: string): FrameError {
    this.failure = new FrameError(code, message);
    this.body = null;
    return this.failure;
  }
}
