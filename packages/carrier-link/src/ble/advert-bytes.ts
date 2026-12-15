// The 25-byte advert as bytes: version (1), tag (8), peer (16).
// Private to the Bluetooth link; swap for the shared wire code at integration.

import type { Advert } from "../../../../src/link.js";
import { ADVERT_LENGTH, TAG_LENGTH } from "./constants.js";

export function encodeAdvert(advert: Advert): Uint8Array {
  if (advert.tag.length !== TAG_LENGTH || advert.peer.length !== 16) {
    throw new Error("Advert must have an 8-byte tag and a 16-byte peer");
  }
  const out = new Uint8Array(ADVERT_LENGTH);
  out[0] = advert.version;
  out.set(advert.tag, 1);
  out.set(advert.peer, 1 + TAG_LENGTH);
  return out;
}

/** Returns undefined when the bytes are not a well-formed advert. */
export function decodeAdvert(bytes: Uint8Array): Advert | undefined {
  if (bytes.length !== ADVERT_LENGTH) return undefined;
  return {
    version: bytes[0]!,
    tag: bytes.slice(1, 1 + TAG_LENGTH),
    peer: bytes.slice(1 + TAG_LENGTH),
  };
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
