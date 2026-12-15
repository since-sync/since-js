import type { Advert } from "../../../../src/link.js";

export const ADVERT_LENGTH = 25;
const ADVERT_VERSION = 1;

export function encodeAdvert(advert: Advert): Uint8Array {
  const out = new Uint8Array(ADVERT_LENGTH);
  out[0] = advert.version;
  out.set(advert.tag.subarray(0, 8), 1);
  out.set(advert.peer.subarray(0, 16), 9);
  return out;
}

export function toHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Returns the peer id (hex) if `bytes` is a version 1 advert carrying `ownAdvert`'s tag, else undefined. */
export function matchingPeer(bytes: Uint8Array, ownAdvert: Uint8Array): string | undefined {
  if (bytes.length !== ADVERT_LENGTH) return undefined;
  if (bytes[0] !== ADVERT_VERSION) return undefined;
  if (!sameBytes(bytes.subarray(1, 9), ownAdvert.subarray(1, 9))) return undefined;
  return toHex(bytes.subarray(9, 25));
}
