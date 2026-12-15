import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  ADVERT_LENGTH,
  decodeAdvert,
  encodeAdvert,
  matchTag as matchTagWith,
  newAdvert,
  peerHex,
  tagsEqual,
} from "../src/wire/index.js";
import { nodeSha256 } from "../src/wire/sha256-node.js";
import type { Sha256 } from "../src/wire/index.js";

const matchTag = (app: string, server: string, db: string, sha: Sha256 = nodeSha256) => matchTagWith(app, server, db, sha);

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

test("wire: matchTag fixed vectors", () => {
  assert.equal(hex(matchTag("app", "server-1", "main")), "2836afff2b0bf0eb");
  assert.equal(hex(matchTag("", "", "")), "df3ac033fe7d300a");
  // Non-ASCII text is hashed as UTF-8.
  assert.equal(hex(matchTag("com.example.mines", "https://sync.example.com", "site-é")), "e2ae92cfb61e3883");
});

test("wire: matchTag changes when any part changes, and parts cannot slide into each other", () => {
  const base = hex(matchTag("a", "b", "c"));
  assert.notEqual(hex(matchTag("x", "b", "c")), base);
  assert.notEqual(hex(matchTag("a", "x", "c")), base);
  assert.notEqual(hex(matchTag("a", "b", "x")), base);
  assert.notEqual(hex(matchTag("ab", "", "c")), hex(matchTag("a", "b", "c")));
  assert.notEqual(hex(matchTag("a", "bc", "")), hex(matchTag("a", "b", "c")));
});

test("wire: matchTag uses the hash function it is given", () => {
  let seen: Uint8Array | undefined;
  const fake: Sha256 = (data) => {
    seen = data;
    return createHash("sha256").update(data).digest();
  };
  const tag = matchTag("app", "server-1", "main", fake);
  assert.equal(hex(tag), "2836afff2b0bf0eb");
  assert.equal(tag.length, 8);
  assert.deepEqual([...(seen as Uint8Array)], [...Buffer.from("since-carry-v1\0app\0server-1\0main")]);
});

test("wire: newAdvert and encode/decode round trip as exactly 25 bytes", () => {
  const tag = matchTag("app", "server-1", "main");
  const peer = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
  const advert = newAdvert(tag, (n) => peer.slice(0, n));
  assert.equal(advert.version, 1);
  const bytes = encodeAdvert(advert);
  assert.equal(bytes.length, ADVERT_LENGTH);
  assert.equal(bytes.length, 25);
  assert.equal(bytes[0], 1);
  const back = decodeAdvert(bytes);
  assert.deepEqual(back, advert);
  assert.equal(peerHex(back.peer), "0102030405060708090a0b0c0d0e0f10");
});

test("wire: newAdvert copies its inputs and checks sizes", () => {
  const tag = matchTag("a", "b", "c");
  const advert = newAdvert(tag, (n) => new Uint8Array(n));
  tag[0] = (tag[0] as number) ^ 0xff;
  assert.notEqual(advert.tag[0], tag[0]);
  assert.throws(() => newAdvert(new Uint8Array(7), (n) => new Uint8Array(n)), RangeError);
  assert.throws(() => newAdvert(tag, () => new Uint8Array(15)), RangeError);
});

test("wire: decodeAdvert rejects wrong length and unknown version", () => {
  const good = encodeAdvert(newAdvert(matchTag("a", "b", "c"), (n) => new Uint8Array(n)));
  assert.throws(() => decodeAdvert(good.slice(0, 24)), RangeError);
  assert.throws(() => decodeAdvert(new Uint8Array(26)), RangeError);
  assert.throws(() => decodeAdvert(new Uint8Array(0)), RangeError);
  const v2 = good.slice();
  v2[0] = 2;
  assert.throws(() => decodeAdvert(v2), /version/);
  const v0 = good.slice();
  v0[0] = 0;
  assert.throws(() => decodeAdvert(v0), /version/);
});

test("wire: encodeAdvert rejects a bad advert", () => {
  const ok = newAdvert(matchTag("a", "b", "c"), (n) => new Uint8Array(n));
  assert.throws(() => encodeAdvert({ ...ok, version: 2 }), RangeError);
  assert.throws(() => encodeAdvert({ ...ok, tag: new Uint8Array(4) }), RangeError);
  assert.throws(() => encodeAdvert({ ...ok, peer: new Uint8Array(4) }), RangeError);
});

test("wire: tagsEqual", () => {
  const a = matchTag("a", "b", "c");
  assert.equal(tagsEqual(a, a.slice()), true);
  assert.equal(tagsEqual(a, matchTag("a", "b", "d")), false);
  assert.equal(tagsEqual(a, a.slice(0, 7)), false);
  for (let i = 0; i < 8; i++) {
    const b = a.slice();
    b[i] = (b[i] as number) ^ 1;
    assert.equal(tagsEqual(a, b), false);
  }
});
