// Private minimal framing: 4-byte big-endian length, then the payload.
// To be swapped for wire/frames.ts when the packages are put together.

export const FRAME_HEADER = 4;

export class FrameError extends Error {}

/** Header plus payload in one buffer, so one write carries a whole frame. */
export function encodeFrame(payload: Uint8Array, maxSize: number): Uint8Array {
  if (payload.length > maxSize) {
    throw new FrameError(`message of ${payload.length} bytes is over the limit of ${maxSize}`);
  }
  const out = new Uint8Array(FRAME_HEADER + payload.length);
  new DataView(out.buffer).setUint32(0, payload.length, false);
  out.set(payload, FRAME_HEADER);
  return out;
}

/** Collects bytes and hands out whole frames. Throws FrameError on a frame over `maxFrame`. */
export class FrameReader {
  private chunks: Uint8Array[] = [];
  private total = 0;

  constructor(public maxFrame: number) {}

  push(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    this.chunks.push(bytes);
    this.total += bytes.length;
  }

  /** The next whole frame, or undefined if more bytes are needed. */
  next(): Uint8Array | undefined {
    if (this.total < FRAME_HEADER) return undefined;
    const header = this.take(FRAME_HEADER, false);
    const length = new DataView(header.buffer, header.byteOffset, 4).getUint32(0, false);
    if (length > this.maxFrame) {
      throw new FrameError(`frame of ${length} bytes is over the limit of ${this.maxFrame}`);
    }
    if (this.total < FRAME_HEADER + length) return undefined;
    this.take(FRAME_HEADER, true);
    return this.take(length, true);
  }

  /** Copy the first n bytes; when `consume` is set, remove them too. */
  private take(n: number, consume: boolean): Uint8Array {
    const out = new Uint8Array(n);
    let filled = 0;
    for (const chunk of this.chunks) {
      if (filled >= n) break;
      const part = Math.min(chunk.length, n - filled);
      out.set(chunk.subarray(0, part), filled);
      filled += part;
    }
    if (consume) {
      this.chunks = this.drop(n);
      this.total -= n;
    }
    return out;
  }

  private drop(n: number): Uint8Array[] {
    let left = n;
    const rest = this.chunks.slice();
    while (left > 0 && rest.length > 0) {
      const head = rest[0]!;
      if (head.length <= left) {
        left -= head.length;
        rest.shift();
      } else {
        rest[0] = head.subarray(left);
        left = 0;
      }
    }
    return rest;
  }
}
