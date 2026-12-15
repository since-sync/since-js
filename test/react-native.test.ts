// The client under what React Native's JavaScript engine (Hermes) lacks:
// no TextDecoder, TextEncoder, CompressionStream or DecompressionStream, a
// URLSearchParams whose methods throw, and an AbortController that drops the
// abort reason. Runs in its own process (node --test runs each file apart),
// so changing the globals here touches no other test.

import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { SinceClient, expoSqliteDriver, utf8Decode, utf8Encode } from "../src/index.js";
import { tempFile } from "./sqlite-host.js";

// What the real URLSearchParams would write, taken before it is replaced.
const expectedQuery = new URLSearchParams({ cursor: "a b/c+d=e!'()~*é", limit: "500" }).toString();
const RealTextEncoder = TextEncoder;
const RealTextDecoder = TextDecoder;
const RealAbortController = AbortController;

class ReasonlessController {
  private readonly real = new RealAbortController();
  readonly signal: AbortSignal;
  constructor() {
    const real = this.real;
    // A signal that has aborted and addEventListener, and no reason.
    this.signal = {
      get aborted() {
        return real.signal.aborted;
      },
      addEventListener: (t: string, f: () => void, o?: unknown) => real.signal.addEventListener(t, f, o as AddEventListenerOptions),
      removeEventListener: (t: string, f: () => void) => real.signal.removeEventListener(t, f),
    } as unknown as AbortSignal;
  }
  abort(): void {
    this.real.abort();
  }
}

function hermesLike(): void {
  // Node loads fetch's classes on first use and they need these globals.
  void new Response("").arrayBuffer();
  void new Headers();
  const g = globalThis as Record<string, unknown>;
  for (const k of ["TextDecoder", "TextEncoder", "CompressionStream", "DecompressionStream"]) delete g[k];
  g.URLSearchParams = class {
    constructor() {
      throw new Error("URLSearchParams is not implemented");
    }
  };
  g.AbortController = ReasonlessController;
}

test("the UTF-8 fallbacks agree with TextEncoder and TextDecoder", () => {
  const samples = ["", "plain", "café", "日本語", "emoji 😀 and 𝄞", "a\u0000b", "﻿bom"];
  for (const s of samples) {
    const want = new RealTextEncoder().encode(s);
    hermesLike();
    const got = utf8Encode(s);
    assert.deepEqual(got, want, s);
    assert.equal(utf8Decode(want), new RealTextDecoder().decode(want), s);
  }
  // Bad bytes become U+FFFD, as TextDecoder does.
  for (const bad of [[0xff], [0xc0, 0x80], [0xe2, 0x82], [0xf0, 0x9f, 0x98], [0xed, 0xa0, 0x80], [0x61, 0x80, 0x62]]) {
    const b = Uint8Array.from(bad);
    assert.equal(utf8Decode(b), new RealTextDecoder().decode(b), String(bad));
  }
});

test("a sync works without TextDecoder, compression streams, URLSearchParams or abort reasons", async () => {
  hermesLike();
  const seen: { url: string; headers: Record<string, string>; body?: Uint8Array }[] = [];
  const title = "Café 😀 " + "x".repeat(5000); // over the compression threshold
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    seen.push({ url, headers: { ...(init?.headers as Record<string, string>) }, body: init?.body as Uint8Array | undefined });
    if (url.includes("/sync/push")) {
      const body = JSON.parse(Buffer.from(init?.body as Uint8Array).toString("utf8")) as { changes: { table: string; key: unknown; values: unknown }[] };
      const results = body.changes.map((c) => ({ table: c.table, key: c.key, status: "applied", version: "h:new", row: c.values }));
      return new Response(JSON.stringify({ results }), { status: 200 });
    }
    const page = { cursor: "c1", more: false, changes: [{ table: "tasks", key: { id: "1" }, op: "upsert", version: "h:1", row: { id: "1", title, done: false } }] };
    return new Response(Buffer.from(JSON.stringify(page), "utf8"), { status: 200 });
  };
  const since = new SinceClient({ baseUrl: "http://since.test", sqlite: { path: tempFile() }, token: () => "t", autoSync: false, fetch: fetchFn });
  await since.syncOnce();
  const db = since.db as Database.Database;
  assert.equal((db.prepare("SELECT title FROM tasks WHERE id = '1'").get() as { title: string }).title, title);

  db.prepare("UPDATE tasks SET title = ? WHERE id = '1'").run(title + " edited");
  await since.syncOnce();
  const push = seen.find((r) => r.url.includes("/sync/push"))!;
  assert.equal(push.headers["Content-Encoding"], undefined, "an uncompressed push, not an error");
  assert.ok(push.body!.length > 4096);
  for (const r of seen) assert.equal(r.headers["Accept-Encoding"], undefined, "no Accept-Encoding the platform cannot honour");
  assert.equal(JSON.parse(Buffer.from(push.body!).toString("utf8")).changes[0].values.title, title + " edited");
  since.stop();
});

test("the query string is the same text URLSearchParams writes", async () => {
  hermesLike();
  const urls: string[] = [];
  const fetchFn: typeof fetch = async (input) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ cursor: "c", more: false, changes: [] }), { status: 200 });
  };
  const since = new SinceClient({ baseUrl: "http://since.test", sqlite: { path: tempFile() }, token: () => "t", autoSync: false, fetch: fetchFn });
  await since.core.sync();
  since.stop();
  // The first pull has no cursor; ask the transport directly for one with.
  const tr = (since.core as unknown as { tr: { pull(s: AbortSignal, c: string, l: number, r: boolean): Promise<unknown> } }).tr;
  await tr.pull(new AbortController().signal, "a b/c+d=e!'()~*é", 500, false);
  assert.equal(urls[urls.length - 1], "http://since.test/sync/pull?" + expectedQuery);
});

test("aborting a signal that carries no reason still rejects the sync", async () => {
  hermesLike();
  const ctl = new ReasonlessController();
  const fetchFn: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("fetch aborted")));
    });
  const since = new SinceClient({ baseUrl: "http://since.test", sqlite: { path: tempFile() }, token: () => "t", autoSync: false, fetch: fetchFn, random: { int63n: () => 0 } });
  const done = since.syncOnce(ctl.signal);
  setTimeout(() => ctl.abort(), 50);
  await assert.rejects(done, (e: unknown) => e instanceof Error, "the sync rejects with an Error, never undefined");
  since.stop();
});

test("the expo-sqlite change listener matches the file whichever way its path is written", () => {
  const events: ((e: { databaseFilePath: string; tableName: string }) => void)[] = [];
  const add = (l: (e: { databaseFilePath: string; tableName: string }) => void) => {
    events.push(l);
    return { remove: () => undefined };
  };
  const db = {
    databasePath: "file:///var/mobile/Containers/Data/Application/X/Documents/SQLite/app.db",
    execAsync: async () => undefined,
    runAsync: async () => undefined,
    getAllAsync: async () => [],
    isInTransactionAsync: async () => false,
    withExclusiveTransactionAsync: async () => undefined,
    closeSync: () => undefined,
  };
  const driver = expoSqliteDriver(db as never, { addDatabaseChangeListener: add as never });
  let n = 0;
  driver.watch!("since_counter", () => n++);
  const fire = (databaseFilePath: string, tableName: string) => events.forEach((l) => l({ databaseFilePath, tableName }));
  fire("/private/var/mobile/Containers/Data/Application/X/Documents/SQLite/app.db", "since_counter");
  fire("/var/mobile/Containers/Data/Application/X/Documents/SQLite/app.db", "since_counter");
  fire("/var/mobile/Containers/Data/Application/X/Documents/SQLite/app.db", "tasks");
  fire("/var/mobile/Containers/Data/Application/Y/Documents/SQLite/other.db", "since_counter");
  assert.equal(n, 2);
});
