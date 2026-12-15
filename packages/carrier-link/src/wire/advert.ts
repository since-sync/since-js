// The advert: 25 bytes a device announces so that only matching devices connect.
//
//   version  1 byte
//   tag      8 bytes  who may talk to whom (see matchTag)
//   peer     16 bytes random, new at every start

import type { Advert } from "../../../../src/link.js";
import { nodeSha256 } from "./sha256-node.js";

/** A SHA-256 function. Node has one built in; React Native passes its own. */
export type Sha256 = (data: Uint8Array) => Uint8Array;

export const ADVERT_VERSION = 1;
export const TAG_LENGTH = 8;
export const PEER_LENGTH = 16;
export const ADVERT_LENGTH = 1 + TAG_LENGTH + PEER_LENGTH;

const PREFIX = "since-carry-v1";

/** Returns `length` random bytes. Injected so tests can be repeatable. */
export type RandomBytes = (length: number) => Uint8Array;

/**
 * The tag: the first 8 bytes of SHA-256 over
 * "since-carry-v1" 0x00 appId 0x00 serverId 0x00 database (all UTF-8).
 * It is a filter, not a secret: the core's certificate check is the security.
 */
export function matchTag(appId: string, serverId: string, database: string, sha256: Sha256 = nodeSha256): Uint8Array {
  const enc = new TextEncoder();
  const parts = [enc.encode(PREFIX), enc.encode(appId), enc.encode(serverId), enc.encode(database)];
  const total = parts.reduce((n, p) => n + p.length, 0) + parts.length - 1;
  const input = new Uint8Array(total);
  let at = 0;
  parts.forEach((p, i) => {
    if (i > 0) input[at++] = 0;
    input.set(p, at);
    at += p.length;
  });
  const hash = sha256(input);
  if (hash.length < TAG_LENGTH) throw new Error("sha256 returned too few bytes");
  return hash.slice(0, TAG_LENGTH);
}

/** Builds an advert with a fresh random peer id. `random` must give cryptographically random bytes. */
export function newAdvert(tag: Uint8Array, random: RandomBytes): Advert {
  if (tag.length !== TAG_LENGTH) throw new RangeError(`tag must be ${TAG_LENGTH} bytes`);
  const peer = random(PEER_LENGTH);
  if (peer.length !== PEER_LENGTH) throw new RangeError(`random() must return ${PEER_LENGTH} bytes`);
  return { version: ADVERT_VERSION, tag: tag.slice(), peer: peer.slice() };
}

/** Writes the advert as exactly 25 bytes. */
export function encodeAdvert(advert: Advert): Uint8Array {
  if (advert.version !== ADVERT_VERSION) throw new RangeError(`unknown advert version ${advert.version}`);
  if (advert.tag.length !== TAG_LENGTH) throw new RangeError(`tag must be ${TAG_LENGTH} bytes`);
  if (advert.peer.length !== PEER_LENGTH) throw new RangeError(`peer must be ${PEER_LENGTH} bytes`);
  const out = new Uint8Array(ADVERT_LENGTH);
  out[0] = advert.version;
  out.set(advert.tag, 1);
  out.set(advert.peer, 1 + TAG_LENGTH);
  return out;
}

/** Reads an advert. Throws on a wrong length or an unknown version. */
export function decodeAdvert(bytes: Uint8Array): Advert {
  if (bytes.length !== ADVERT_LENGTH) throw new RangeError(`advert must be ${ADVERT_LENGTH} bytes, got ${bytes.length}`);
  const version = bytes[0] as number;
  if (version !== ADVERT_VERSION) throw new RangeError(`unknown advert version ${version}`);
  return {
    version,
    tag: bytes.slice(1, 1 + TAG_LENGTH),
    peer: bytes.slice(1 + TAG_LENGTH, ADVERT_LENGTH),
  };
}

/** Lower-case hex of the peer bytes: the string every link uses to name a peer. */
export function peerHex(peer: Uint8Array): string {
  let s = "";
  for (const b of peer) s += b.toString(16).padStart(2, "0");
  return s;
}

/** Compares two tags in constant time (the time does not depend on where they differ). */
export function tagsEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
}
