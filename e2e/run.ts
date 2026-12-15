// End-to-end test: the TypeScript client core against a real `since serve`
// and a real database. The steps below are written once; everything that
// depends on the kind of database (the schema, direct writes, reading rows
// back, the feed's bookkeeping) is behind the Db interface in e2e/db/.
//
//   E2E_DB=postgres|sqlserver|mongodb npm run e2e        (default postgres)
//
// Connection settings are environment variables, listed at the top of
// e2e/README.md. The server binary is SINCE_BIN (default /tmp/since).

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ManualConnectivity, SinceClient, type Row, type SyncEvent } from "../src/index.js";
import { line, sleep, T, waitFor, type Db, type Kind, type Task } from "./db/db.js";
import { mongodb } from "./db/mongodb.js";
import { postgres } from "./db/postgres.js";
import { sqlserver } from "./db/sqlserver.js";
import { DeviceHost } from "./host.js";
import { SqliteDevice } from "./sqlite-device.js";

const kind = (process.env["E2E_DB"] ?? "postgres") as Kind;
const db: Db = kind === "postgres" ? postgres() : kind === "sqlserver" ? sqlserver() : kind === "mongodb" ? mongodb() : (undefined as never);
if (!db) {
  console.log(`E2E_DB must be postgres, sqlserver or mongodb, not ${JSON.stringify(kind)}`);
  process.exit(2);
}

// The device under test: the SQLite host (the default), or the in-memory
// hooks host with E2E_HOST=memory (the typed-value step needs SQLite).
const useMemory = process.env["E2E_HOST"] === "memory";
type Device = DeviceHost | SqliteDevice;

const SINCE_BIN = process.env["SINCE_BIN"] ?? "/tmp/since";
const here = fileURLToPath(new URL(".", import.meta.url));
const repo = resolve(here, "../..");
const todo = join(repo, "e2e/todo");
const work = mkdtempSync(join(tmpdir(), "since-e2e-"));
const cfgPath = join(work, "since.json");
const secret = randomBytes(32).toString("hex");
const serverEnv = { ...process.env, ...db.serverEnv(), SINCE_JWT_SECRET: secret };

class Failure extends Error {}
function check(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Failure(msg);
}

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
  });
}

// ---- tokens ------------------------------------------------------------------

const b64 = (b: Buffer | string): string => Buffer.from(b).toString("base64url");

// An HS256 token for the issuer in since.json, granting team_id:<team> for
// each team. Options make a token the server must refuse.
function mint(teams: string[], o: { secret?: string; ttl?: number } = {}): string {
  const head = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const claims = b64(JSON.stringify({ iss: "https://auth.example.com", sub: "dev-user", exp: Math.floor(Date.now() / 1000) + (o.ttl ?? 3600), scope: teams.map((t) => `team_id:${t}`) }));
  const sig = createHmac("sha256", o.secret ?? secret).update(`${head}.${claims}`).digest();
  return `${head}.${claims}.${b64(sig)}`;
}

// ---- devices -------------------------------------------------------------------

function newDevice(teams: string | string[] = "red"): Device {
  const list = Array.isArray(teams) ? teams : [teams];
  const fn = (): string => mint(list);
  return useMemory ? new DeviceHost(fn, db.keyCol) : new SqliteDevice(undefined, fn, db.keyCol);
}
// The same storage, opened again as after an app restart.
function restarted(d: Device): Device {
  if (d instanceof SqliteDevice) return d.restarted();
  const h = new DeviceHost(d.tokenFn, db.keyCol);
  h.restore(d.snapshot());
  return h;
}
function sqlite(d: Device, what: string): SqliteDevice {
  if (!(d instanceof SqliteDevice)) throw new Failure(`${what} needs the SQLite device (do not set E2E_HOST=memory)`);
  return d;
}

// ---- wire and event logs -------------------------------------------------------

const wire: string[] = [];
const serverLog: string[] = [];
let events: SyncEvent[] = [];
const eventWaiters: (() => void)[] = [];

function describeEvent(e: SyncEvent): string {
  const o: Record<string, unknown> = { ...e };
  for (const k of ["row", "outcome", "batch", "error"]) if (k in o) o[k] = k === "row" ? JSON.stringify((o[k] as { key: unknown }).key) : "...";
  return JSON.stringify(o);
}

function summarize(text: string): string {
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    if (Array.isArray(j["changes"]) && "more" in j) {
      const cur = String(j["cursor"] ?? "");
      return `changes=${j["changes"].length} more=${j["more"]} openGroup=${j["openGroup"]} totalPages=${j["totalPages"] ?? "-"} cursor=${cur.slice(0, 14)}..(${cur.length})`;
    }
  } catch {
    // not JSON: fall through
  }
  return text.slice(0, 400);
}

interface Req {
  method: string;
  path: string;
  cursor: string;
  status: number;
}

function wireFetch(reqs: Req[]): typeof fetch {
  return async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url);
    const method = init?.method ?? "GET";
    const body = init?.body;
    const reqBody = typeof body === "string" ? " body=" + body.slice(0, 600) : body ? ` body=[${(body as Uint8Array).byteLength} bytes]` : "";
    const res = await fetch(input, init);
    const text = await res.clone().text().catch(() => "");
    const cursor = url.searchParams.get("cursor") ?? "";
    reqs.push({ method, path: url.pathname, cursor, status: res.status });
    const ra = res.headers.get("Retry-After");
    wire.push(
      `${method} ${url.pathname}${url.search.slice(0, 40)}${cursor ? "(cursor " + cursor.length + ")" : ""}${reqBody} -> ${res.status}${ra ? " Retry-After=" + ra : ""} ${summarize(text)}`,
    );
    if (process.env["E2E_TRACE"]) console.log("    wire: " + wire[wire.length - 1].slice(0, 260));
    return res;
  };
}

// ---- the server -----------------------------------------------------------

let port = 0;
let baseUrl = "";
let server: ChildProcess | undefined;

function writeConfig(): void {
  const cfg = JSON.parse(readFileSync(join(todo, "since.json"), "utf8")) as Record<string, unknown>;
  cfg["tables"] = {
    [T.latest]: {},
    [T.client]: { conflictResolution: "client" },
    [T.once]: { conflictResolution: "create-only" },
    [T.typed]: { conflictResolution: "client" },
  };
  Object.assign(cfg, db.configExtra());
  cfg["changes"] = { retentionDays: 1, localJournal: join(work, "journal.db") };
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
}

async function startServer(): Promise<void> {
  const mark = serverLog.length;
  const p = spawn(SINCE_BIN, ["serve", "--config", cfgPath, "--listen", `127.0.0.1:${port}`], { cwd: work, env: serverEnv });
  server = p;
  for (const s of [p.stdout, p.stderr]) {
    let buf = "";
    s.on("data", (d: Buffer) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        serverLog.push(buf.slice(0, i));
        if (process.env["E2E_TRACE"]) console.log("    server: " + buf.slice(0, i).slice(0, 400));
        buf = buf.slice(i + 1);
      }
    });
  }
  let exited = false;
  p.once("exit", () => (exited = true));
  await waitFor(
    "server to answer and stream",
    async () => {
      if (exited) throw new Error("server exited early: " + serverLog.slice(mark).slice(-5).join("\n"));
      if (!serverLog.slice(mark).some((l) => l.includes(db.readyLine))) return false;
      try {
        return (await fetch(baseUrl + "/healthz")).status === 204;
      } catch {
        return false;
      }
    },
    90_000,
  );
}

async function stopServer(): Promise<void> {
  const p = server;
  server = undefined;
  if (!p || p.exitCode !== null) return;
  await new Promise<void>((res) => {
    const t = setTimeout(() => p.kill("SIGKILL"), 15_000);
    p.once("exit", () => {
      clearTimeout(t);
      res();
    });
    p.kill("SIGTERM");
  });
}

// ---- server rows vs device rows -------------------------------------------

// The device's rows of a table must equal the database's rows of the teams
// the device's token covers, row for row and column for column.
async function same(dev: Device, table: string, teams: string | string[], label: string): Promise<void> {
  const list = Array.isArray(teams) ? teams : [teams];
  const srv = new Map<string, string>();
  for (const t of list) for (const [k, v] of await db.snapshot(table, t)) srv.set(k, v);
  const rows = dev.rowsOf(table);
  const devLines = new Map<string, string>();
  for (const [id, s] of rows) devLines.set(id, line(db.keyCol, s.row));
  const missing = [...srv.keys()].filter((k) => !devLines.has(k));
  const extra = [...devLines.keys()].filter((k) => !srv.has(k));
  const differ = [...srv.keys()].filter((k) => devLines.has(k) && devLines.get(k) !== srv.get(k));
  if (missing.length || extra.length || differ.length) {
    const d = differ.slice(0, 3).map((k) => `\n    database ${srv.get(k)}\n    device   ${devLines.get(k)}`);
    const x = extra.slice(0, 2).map((k) => `\n    extra on device ${devLines.get(k)}`);
    throw new Failure(`${label}: ${table} on the device (${devLines.size} rows) differs from the database (${srv.size} rows): ${missing.length} missing, ${extra.length} extra, ${differ.length} different${d.join("")}${x.join("")}`);
  }
  const outside = [...rows.values()].filter((s) => !list.includes(String(s.row["team_id"]))).length;
  check(outside === 0, `${label}: device holds ${outside} ${table} rows outside its scope`);
}

// ---- clients -----------------------------------------------------------------

interface Made {
  client: SinceClient;
  conn: ManualConnectivity;
  reqs: Req[];
}

function mkClient(host: Device, o: { autoSync: boolean; limit?: number; deviceId?: string }): Made {
  const conn = new ManualConnectivity({ online: true });
  const reqs: Req[] = [];
  host.sink = (e) => {
    events.push(e);
    for (const w of eventWaiters.splice(0)) w();
  };
  const common = {
    baseUrl,
    deviceId: o.deviceId ?? "e2e-device",
    limit: o.limit ?? 500,
    autoSync: o.autoSync,
    connectivity: conn,
    intervalSeconds: 3600,
    debounceMillis: 100,
    fetch: wireFetch(reqs),
  };
  const client = host instanceof SqliteDevice ? host.client(common) : new SinceClient({ ...common, host });
  return { client, conn, reqs };
}

// One pull-and-push cycle, then the client is stopped.
async function syncOnce(host: Device, o: { limit?: number; deviceId?: string } = {}): Promise<Made> {
  const m = mkClient(host, { autoSync: false, ...o });
  try {
    await m.client.syncOnce();
  } finally {
    m.client.stop();
  }
  return m;
}

async function waitEvent(from: number, pred: (e: SyncEvent) => boolean, what: string, ms = 30_000): Promise<SyncEvent> {
  const end = Date.now() + ms;
  for (;;) {
    const hit = events.slice(from).find(pred);
    if (hit) return hit;
    const left = end - Date.now();
    if (left <= 0) throw new Failure("timed out waiting for event: " + what);
    await new Promise<void>((r) => {
      eventWaiters.push(r);
      setTimeout(r, Math.min(left, 500));
    });
  }
}

const nowIso = (offsetMs = 0): string => new Date(Date.now() + offsetMs).toISOString();
const task = (id: string, team: string, title: string, updated: string = nowIso()): Task => ({ id, team_id: team, title, done: false, notes: "", updated_at: updated });
// A device row, whole, with the key column the database uses.
const deviceRow = (id: string, team: string, title: string, updated: string = nowIso()): Row => ({ [db.keyCol]: id, team_id: team, title, done: false, notes: "", updated_at: updated });
const titleOf = (r: string | undefined): string => (r === undefined ? "<absent>" : String((JSON.parse(r) as unknown[])[2]));

// ---- steps ----------------------------------------------------------------------

interface Result {
  name: string;
  ok: boolean;
  err?: string;
  wire?: string[];
  events?: string[];
  notes: string[];
}
const results: Result[] = [];
let notes: string[] = [];

// E2E_STEPS=1,13,15 runs only those steps (for debugging; later steps may
// need the state an earlier one leaves).
const only = process.env["E2E_STEPS"]?.split(",").map((x) => x.trim());
async function step(name: string, fn: () => Promise<void>): Promise<void> {
  if (only && !only.includes(name.split(" ")[0])) return;
  const w0 = wire.length;
  const s0 = serverLog.length;
  events = [];
  notes = [];
  process.stdout.write(`> ${name}\n`);
  try {
    await fn();
    results.push({ name, ok: true, notes });
    console.log("  ok" + (notes.length ? ": " + notes.join("; ") : ""));
  } catch (e) {
    const msg = e instanceof Error ? (e instanceof Failure ? e.message : e.stack ?? e.message) : String(e);
    results.push({ name, ok: false, err: msg, wire: wire.slice(w0), events: events.map(describeEvent), notes });
    console.log("  FAIL: " + msg);
    console.log("  wire:\n    " + wire.slice(w0).slice(-40).join("\n    "));
    console.log("  events:\n    " + events.map(describeEvent).slice(-30).join("\n    "));
    console.log("  server log:\n    " + serverLog.slice(s0).slice(-25).join("\n    "));
  }
}

async function main(): Promise<void> {
  await db.createSchema();
  writeConfig();
  const setupScript = execFileSync(SINCE_BIN, ["setup", "--config", cfgPath, "--role", db.role], { env: serverEnv, encoding: "utf8" });
  await db.applySetup(setupScript);

  port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  await startServer();
  console.log(`database ${kind}, server up on ${baseUrl}, work dir ${work}`);
  console.log(`device storage: ${useMemory ? "in-memory hooks host (E2E_HOST=memory)" : "SQLite host (better-sqlite3)"}`);

  let host = newDevice();
  let redIds: string[] = [];
  const noteRaw = (n: string): void => void notes.push(n);

  await step("1 first sync: 2,500 rows in scope and 300 outside (limit 500, autoSync off)", async () => {
    const before = await db.position();
    await db.bulkInsert(T.latest, "red", 2500, "red task");
    await db.bulkInsert(T.latest, "blue", 300, "blue task");
    await db.waitFeed(before, 2800);
    redIds = [...(await db.snapshot(T.latest, "red")).keys()];
    check(redIds.length === 2500, `expected 2500 red rows, found ${redIds.length}`);
    const { client, reqs } = mkClient(host, { autoSync: false });
    await client.syncOnce();
    await same(host, T.latest, "red", "after first sync");
    check(host.rowsOf(T.latest).size === 2500, `device holds ${host.rowsOf(T.latest).size} rows, want 2500`);
    check(client.synced, "client.synced is false");
    const prog = events.filter((e) => e.kind === "progress");
    check(prog.length > 0, "no progress event");
    const first = prog[0] as Extract<SyncEvent, { kind: "progress" }>;
    check(first.totalPages > 0, `first progress event had totalPages ${first.totalPages}`);
    noteRaw(`progress events ${prog.length}, totalPages ${first.totalPages}, pulls ${reqs.filter((r) => r.path === "/sync/pull").length}`);
    client.stop();
  });

  await step("2 database insert, update and delete reach the device", async () => {
    const ids = [...host.rowsOf(T.latest).keys()];
    const [a, c] = [ids[10], ids[20]];
    const nid = db.newId();
    const before = await db.position();
    await db.update(T.latest, a, { title: "edited in database", updated_at: nowIso() });
    await db.insert(T.latest, [task(nid, "red", "inserted in database")]);
    await db.remove(T.latest, c);
    await db.waitFeed(before, 3);
    const { client } = await syncOnce(host).then((m) => ({ client: m.client }));
    await same(host, T.latest, "red", "after database changes");
    check(host.rowsOf(T.latest).get(a)?.row["title"] === "edited in database", "edited row not updated on the device");
    check(host.rowsOf(T.latest).has(nid), "inserted row missing on the device");
    check(!host.rowsOf(T.latest).has(c), "deleted row still on the device");
    check(client.synced, "client.synced is false");
  });

  await step("3 device insert and update reach the database (autoSync, notifyChanged)", async () => {
    const { client } = mkClient(host, { autoSync: true });
    await waitEvent(0, (e) => e.kind === "sync-finished" && e.trigger === "start", "start cycle finished");
    const ids = [...host.rowsOf(T.latest).keys()];
    const eid = ids[30];
    const nid = db.newId();
    const now = nowIso();
    const base = host.rowsOf(T.latest).get(eid);
    check(base !== undefined && base.version !== "", "edit target has no version");
    host.edit(T.latest, eid, { ...base.row, title: "edited on device", updated_at: now });
    host.edit(T.latest, nid, deviceRow(nid, "red", "new on device", now));
    const from = events.length;
    const s0 = host.settled.length;
    const before = await db.position();
    client.notifyChanged();
    await waitEvent(from, (e) => e.kind === "sync-finished" && e.trigger === "changed", "sync-finished after notifyChanged");
    const fin = events.slice(from).find((e) => e.kind === "sync-finished") as Extract<SyncEvent, { kind: "sync-finished" }>;
    check(fin.error === undefined, "cycle ended with an error: " + String(fin.error));
    const srv = await db.snapshot(T.latest, "red");
    check(titleOf(srv.get(eid)) === "edited on device", "database row after push: " + srv.get(eid));
    check(titleOf(srv.get(nid)) === "new on device", "database row after push: " + srv.get(nid));
    const settled = host.settled.slice(s0);
    check(settled.length === 2 && settled.every((o) => o.status === "applied"), "settle: " + JSON.stringify(settled.map((o) => o.status)));
    check(host.outbox.length === 0, "outbox not empty after settle");
    client.stop();
    // Let the feed carry the two pushed rows, then confirm a plain sync agrees.
    await db.waitFeed(before, 2);
    await syncOnce(host);
    await same(host, T.latest, "red", "after push");
  });

  await step("4 two devices through the server", async () => {
    const other = newDevice();
    await syncOnce(other, { deviceId: "e2e-device-2" });
    await same(other, T.latest, "red", "second device first sync");
    const idsA = [...host.rowsOf(T.latest).keys()];
    const shared = idsA[60];
    const fromA = db.newId();
    const now = nowIso();
    const baseA = host.rowsOf(T.latest).get(shared);
    check(baseA !== undefined, "shared row missing on device A");
    host.edit(T.latest, fromA, deviceRow(fromA, "red", "from device A", now));
    host.edit(T.latest, shared, { ...baseA.row, title: "A edited the shared row", updated_at: now });
    let before = await db.position();
    await syncOnce(host);
    await db.waitFeed(before, 2);
    await syncOnce(other, { deviceId: "e2e-device-2" });
    await same(other, T.latest, "red", "device B after A's push");
    check(other.rowsOf(T.latest).get(fromA)?.row["title"] === "from device A", "B did not get A's new row");
    check(other.rowsOf(T.latest).get(shared)?.row["title"] === "A edited the shared row", "B did not get A's edit");
    // Now B edits the row A created, and A picks it up.
    const baseB = other.rowsOf(T.latest).get(fromA);
    check(baseB !== undefined && baseB.version !== "", "B holds no version of A's row");
    before = await db.position();
    other.edit(T.latest, fromA, { ...baseB.row, title: "B edited A's row", updated_at: nowIso(5) });
    await syncOnce(other, { deviceId: "e2e-device-2" });
    await db.waitFeed(before, 1);
    await syncOnce(host);
    await same(host, T.latest, "red", "device A after B's push");
    check(host.rowsOf(T.latest).get(fromA)?.row["title"] === "B edited A's row", "A did not get B's edit");
    await same(other, T.latest, "red", "device B at the end");
    if (other instanceof SqliteDevice) other.db.close();
  });

  await step("5 edits made offline, then the device reconnects", async () => {
    const { client, conn } = mkClient(host, { autoSync: true });
    await waitEvent(0, (e) => e.kind === "sync-finished" && e.trigger === "start", "start cycle finished");
    conn.set({ online: false });
    await waitEvent(0, (e) => e.kind === "connectivity-changed" && !e.online, "offline noticed");
    const ids = [...host.rowsOf(T.latest).keys()];
    const [e1, e2] = [ids[70], ids[71]];
    const n1 = db.newId();
    const t0 = nowIso();
    for (const [id, title] of [[e1, "offline edit 1"], [e2, "offline edit 2"]] as const) {
      const base = host.rowsOf(T.latest).get(id);
      check(base !== undefined, "edit target missing");
      host.edit(T.latest, id, { ...base.row, title, updated_at: t0 });
    }
    host.edit(T.latest, n1, deviceRow(n1, "red", "created offline", t0));
    const from = events.length;
    client.notifyChanged();
    await sleep(1500);
    const srvOffline = await db.snapshot(T.latest, "red");
    check(titleOf(srvOffline.get(e1)) !== "offline edit 1" && !srvOffline.has(n1), "the database saw an edit while the device was offline");
    check(host.outbox.length === 3, `outbox holds ${host.outbox.length}, want 3`);
    check(!events.slice(from).some((e) => e.kind === "sync-started"), "a cycle started while offline");
    const before = await db.position();
    conn.set({ online: true });
    await waitEvent(from, (e) => e.kind === "sync-finished" && e.error === undefined, "a cycle after reconnecting");
    await waitFor("outbox to empty", () => host.outbox.length === 0, 30_000);
    client.stop();
    const srv = await db.snapshot(T.latest, "red");
    check(titleOf(srv.get(e1)) === "offline edit 1" && titleOf(srv.get(e2)) === "offline edit 2" && titleOf(srv.get(n1)) === "created offline", "database rows after reconnect: " + [e1, e2, n1].map((k) => titleOf(srv.get(k))).join(" / "));
    await db.waitFeed(before, 3);
    await syncOnce(host);
    await same(host, T.latest, "red", "after reconnect");
  });

  await step("6 conflict rule latest: the later timestamp wins, either side", async () => {
    const ids = [...host.rowsOf(T.latest).keys()];
    // The database's row is later: the device's edit is a conflict and loses.
    const x = ids[40];
    let before = await db.position();
    await db.update(T.latest, x, { title: "database wins", updated_at: nowIso() });
    await db.waitFeed(before, 1);
    const base = host.rowsOf(T.latest).get(x);
    check(base !== undefined, "target row missing");
    host.edit(T.latest, x, { ...base.row, title: "device loses", updated_at: nowIso(-3_600_000) });
    const s0 = host.settled.length;
    await syncOnce(host);
    const ev = events.find((e) => e.kind === "conflict");
    check(ev !== undefined, "no conflict event; settled: " + JSON.stringify(host.settled.slice(s0).map((o) => o.status)));
    check(host.outbox.length === 0, "outbox not empty");
    await same(host, T.latest, "red", "after conflict");
    check(host.rowsOf(T.latest).get(x)?.row["title"] === "database wins", "device did not take the database row");
    // The device's row is later: it is written, with no conflict.
    const y = ids[41];
    before = await db.position();
    await db.update(T.latest, y, { title: "database is older", updated_at: nowIso(-7_200_000) });
    await db.waitFeed(before, 1);
    await syncOnce(host);
    const baseY = host.rowsOf(T.latest).get(y);
    check(baseY !== undefined && baseY.row["title"] === "database is older", "device did not receive the older database row");
    events = [];
    host.edit(T.latest, y, { ...baseY.row, title: "device wins", updated_at: nowIso() });
    before = await db.position();
    await syncOnce(host);
    check(!events.some((e) => e.kind === "conflict"), "a conflict was reported for the later device edit");
    const srv = await db.snapshot(T.latest, "red");
    check(titleOf(srv.get(y)) === "device wins", "database row after the later device edit: " + titleOf(srv.get(y)));
    await db.waitFeed(before, 1);
    await syncOnce(host);
    await same(host, T.latest, "red", "after the later device edit");
  });

  await step("7 conflict rule client: the device's row always wins", async () => {
    const seed = [db.newId(), db.newId()];
    const before = await db.position();
    await db.insert(T.client, seed.map((id, i) => task(id, "red", "client row " + i)));
    await db.waitFeed(before, 2);
    await syncOnce(host);
    await same(host, T.client, "red", "tasks_client first sync");
    const b2 = await db.position();
    await db.update(T.client, seed[0], { title: "database edit", updated_at: nowIso() });
    await db.waitFeed(b2, 1);
    const base = host.rowsOf(T.client).get(seed[0]);
    check(base !== undefined, "target row missing");
    // The device's timestamp is older than the database's, and still wins.
    host.edit(T.client, seed[0], { ...base.row, title: "device edit, older", updated_at: nowIso(-3_600_000) });
    events = [];
    const s0 = host.settled.length;
    await syncOnce(host);
    check(!events.some((e) => e.kind === "conflict"), "a conflict was reported under the client strategy");
    check(host.settled.slice(s0).every((o) => o.status === "applied"), "settle: " + JSON.stringify(host.settled.slice(s0).map((o) => o.status)));
    const srv = await db.snapshot(T.client, "red");
    check(titleOf(srv.get(seed[0])) === "device edit, older", "database row: " + titleOf(srv.get(seed[0])));
    await db.waitFeed(b2, 1);
    await syncOnce(host);
    await same(host, T.client, "red", "after the client-strategy push");
  });

  await step("8 conflict rule create-only: devices create rows, never change them", async () => {
    const seed = db.newId();
    const created = db.newId();
    const before = await db.position();
    await db.insert(T.once, [task(seed, "red", "once row")]);
    await db.waitFeed(before, 1);
    await syncOnce(host);
    await same(host, T.once, "red", "tasks_once first sync");
    const base = host.rowsOf(T.once).get(seed);
    check(base !== undefined, "target row missing");
    host.edit(T.once, seed, { ...base.row, title: "device change refused", updated_at: nowIso(3_600_000) });
    host.edit(T.once, created, deviceRow(created, "red", "device creates", nowIso()));
    events = [];
    const b2 = await db.position();
    await syncOnce(host);
    check(events.some((e) => e.kind === "conflict"), "no conflict event for the change to an existing row");
    const srv = await db.snapshot(T.once, "red");
    check(titleOf(srv.get(seed)) === "once row", "the existing row was changed: " + titleOf(srv.get(seed)));
    check(titleOf(srv.get(created)) === "device creates", "the new row was not created: " + titleOf(srv.get(created)));
    check(host.rowsOf(T.once).get(seed)?.row["title"] === "once row", "device kept its refused edit");
    await db.waitFeed(b2, 1);
    await syncOnce(host);
    await same(host, T.once, "red", "after create-only");
  });

  await step("9 scopes with two tokens: each device holds only its own team", async () => {
    const before = await db.position();
    for (const t of ["ga", "gb", "gc"]) await db.bulkInsert(T.latest, t, 20, t + " task");
    await db.waitFeed(before, 60);
    const A = newDevice("ga");
    const B = newDevice("gb");
    const pull = async (): Promise<void> => {
      await syncOnce(A, { deviceId: "scope-a" });
      await syncOnce(B, { deviceId: "scope-b" });
    };
    await pull();
    await same(A, T.latest, "ga", "device ga");
    await same(B, T.latest, "gb", "device gb");
    check(A.rowsOf(T.latest).size === 20 && B.rowsOf(T.latest).size === 20, "unexpected row counts");
    // Rows move between scopes in the database.
    const ga = [...(await db.snapshot(T.latest, "ga")).keys()];
    const b2 = await db.position();
    await db.update(T.latest, ga[0], { team_id: "gb", updated_at: nowIso() }); // ga to gb
    await db.update(T.latest, ga[1], { team_id: "gc", updated_at: nowIso() }); // ga to gc: nobody here
    // Each move is two entries: a delete in the old scope and a row in the new one.
    await db.waitFeed(b2, 4);
    await pull();
    await same(A, T.latest, "ga", "device ga after rows moved");
    await same(B, T.latest, "gb", "device gb after rows moved");
    check(!A.rowsOf(T.latest).has(ga[0]) && B.rowsOf(T.latest).has(ga[0]), "the row moved to gb is not where it belongs");
    check(!A.rowsOf(T.latest).has(ga[1]) && !B.rowsOf(T.latest).has(ga[1]), "the row moved to gc is still on a device");
    // A device may not write into another team's scope with its token (see step 10),
    // and one token cannot name two teams: the server says so.
    const AB = newDevice(["ga", "gb"]);
    events = [];
    await syncOnce(AB, { deviceId: "scope-ab" }).catch(() => undefined);
    const ev = events.find((e): e is Extract<SyncEvent, { kind: "auth-failed" }> => e.kind === "auth-failed");
    check(ev !== undefined, "a token with two teams was not refused");
    noteRaw("a token for two teams: " + (ev.error instanceof Error ? ev.error.message : String(ev.error)).slice(0, 140));
    for (const d of [A, B, AB]) if (d instanceof SqliteDevice) d.db.close();
  });

  await step("10 a rejected row surfaces as an event and in since_rejected", async () => {
    const outside = db.newId();
    const badTime = db.newId();
    const good = db.newId();
    host.edit(T.latest, outside, deviceRow(outside, "blue", "outside my scope"));
    host.edit(T.latest, badTime, deviceRow(badTime, "red", "no such time", "yesterday"));
    host.edit(T.latest, good, deviceRow(good, "red", "fine row"));
    events = [];
    const s0 = host.settled.length;
    await syncOnce(host);
    const rej = events.filter((e): e is Extract<SyncEvent, { kind: "rejected" }> => e.kind === "rejected");
    const settled = host.settled.slice(s0).map((o) => o.status);
    noteRaw("rejected: " + rej.map((r) => `${r.reason}`).join(", ") + "; settled: " + settled.join(","));
    check(rej.length === 2, `got ${rej.length} rejected events, want 2 (settled ${settled.join(",")})`);
    check(rej.some((r) => r.reason === "scope"), "no rejection with reason scope; reasons " + rej.map((r) => r.reason).join(","));
    check(rej.some((r) => r.reason === "malformed"), "no rejection with reason malformed; reasons " + rej.map((r) => r.reason + ": " + r.detail).join(" | "));
    const srv = await db.snapshot(T.latest);
    check(!srv.has(outside) && !srv.has(badTime), "a rejected row is in the database");
    check(titleOf(srv.get(good)) === "fine row", "the good row of the same push is not in the database");
    check(host.outbox.length === 0, "outbox not empty");
    if (host instanceof SqliteDevice) {
      const sr = host.rejected().filter((r) => String(r["key"]).includes(outside) || String(r["key"]).includes(badTime));
      noteRaw(`since_rejected holds ${sr.length} of them (${sr.map((r) => String(r["reason"])).join(", ")})`);
      check(sr.length === 2, `since_rejected holds ${sr.length} rows for the two refused rows, want 2`);
      const reasons = sr.map((r) => String(r["reason"]));
      check(reasons.includes("scope") && reasons.includes("malformed"), "since_rejected reasons: " + reasons.join(","));
      check(sr.every((r) => typeof r["row_values"] === "string" && String(r["row_values"]).length > 0), "since_rejected rows carry no values");
      check(!host.rowsOf(T.latest).has(outside) && !host.rowsOf(T.latest).has(badTime), "a rejected new row is still on the device");
    }
    const before = await db.position();
    await db.waitFeed(before - 1, 1);
    await syncOnce(host);
    await same(host, T.latest, "red", "after rejections");
  });

  await step("11 a refused token gives a clear error, and sync recovers with a good token", async () => {
    const ids = [...host.rowsOf(T.latest).keys()];
    const id = ids[80];
    const base = host.rowsOf(T.latest).get(id);
    check(base !== undefined, "target row missing");
    host.edit(T.latest, id, { ...base.row, title: "edited before the token was refused", updated_at: nowIso() });
    const good = host.tokenFn;
    const bad: [string, () => string][] = [
      ["wrong signature", () => mint(["red"], { secret: "not-the-secret-" + secret })],
      ["expired", () => mint(["red"], { ttl: -3600 })],
    ];
    for (const [what, fn] of bad) {
      host.tokenFn = fn;
      events = [];
      let ended: unknown;
      try {
        await syncOnce(host);
      } catch (e) {
        ended = e;
      }
      const ev = events.find((e): e is Extract<SyncEvent, { kind: "auth-failed" }> => e.kind === "auth-failed");
      check(ev !== undefined, `${what}: no auth-failed event; the cycle ended with ${String(ended)}`);
      const msg = ev.error instanceof Error ? ev.error.message : String(ev.error);
      noteRaw(`${what}: code ${JSON.stringify(ev.code)}, "${msg.slice(0, 90)}"`);
      check(msg.length > 20 && !msg.includes(fn()), `${what}: the error message is not a clear sentence: ${JSON.stringify(msg)}`);
      check(host.outbox.length === 1, `${what}: the pending edit was lost (outbox ${host.outbox.length})`);
      const srv = await db.snapshot(T.latest, "red");
      check(titleOf(srv.get(id)) !== "edited before the token was refused", `${what}: the database took a push with a refused token`);
    }
    host.tokenFn = good;
    events = [];
    const before = await db.position();
    await syncOnce(host);
    check(!events.some((e) => e.kind === "auth-failed"), "auth-failed after the token was fixed");
    check(host.outbox.length === 0, "the edit was not pushed after recovery");
    const srv = await db.snapshot(T.latest, "red");
    check(titleOf(srv.get(id)) === "edited before the token was refused", "database row after recovery: " + titleOf(srv.get(id)));
    await db.waitFeed(before, 1);
    await syncOnce(host);
    await same(host, T.latest, "red", "after recovery");
  });

  const classes: string[] = [];
  await step("12 value types round trip exactly", async () => {
    const dev = sqlite(host, "the typed-value step");
    const kit = db.typed;
    const names = kit.columns.map((c) => c.name);
    const [ex, nu] = [db.newId(), db.newId()];
    const before = await db.position();
    await kit.insertExtreme(ex, "red");
    await kit.insertNulls(nu, "red");
    await db.waitFeed(before, 2);
    await syncOnce(host);
    const bad: string[] = [];
    // What the app's driver hands back for each column, as text, and the
    // storage class SQLite gave it. Integers come back as bigint, so a REAL
    // 2147483647.0 reads 2147483647 here and "real" in the class.
    const text = (v: unknown): string | null => (v === null ? null : Buffer.isBuffer(v) ? "blob:" + v.toString("hex") : String(v));
    const read = (id: string): Record<string, { t: string | null; ty: string }> => {
      const st = dev.db.prepare(`SELECT ${names.map((n) => `"${n}" AS "${n}__v", typeof("${n}") AS "${n}__y"`).join(", ")} FROM typed WHERE "${db.keyCol}" = ?`).safeIntegers(true);
      const r = st.get(id) as Record<string, unknown> | undefined;
      if (!r) throw new Failure("typed row " + id + " is not on the device");
      const out: Record<string, { t: string | null; ty: string }> = {};
      for (const n of names) out[n] = { t: text(r[n + "__v"]), ty: String(r[n + "__y"]) };
      return out;
    };
    const checkDevice = (id: string, label: string, want: (c: (typeof kit.columns)[number]) => string | null): void => {
      const got = read(id);
      for (const c of kit.columns) {
        const w = want(c);
        if (got[c.name].t !== w) bad.push(`${label} ${c.name}: device holds ${JSON.stringify(got[c.name].t)} (${got[c.name].ty}), wire form is ${JSON.stringify(w)}`);
        if (c.int && w !== null) {
          // Whole numbers and booleans are INTEGER over the whole 64-bit range, beyond 2^53 too.
          const cls = "integer";
          if (got[c.name].ty !== cls) classes.push(`${label} ${c.name}: wire form ${w}, SQLite holds it as ${got[c.name].ty}, want ${cls}`);
        }
      }
    };
    checkDevice(ex, "pulled extreme row", (c) => c.wire);
    checkDevice(nu, "pulled null row", () => null);
    // The device creates copies of both rows, column for column as it holds them.
    const [ex2, nu2] = [db.newId(), db.newId()];
    const cols = names.map((n) => `"${n}"`).join(", ");
    for (const [from, to] of [[ex, ex2], [nu, nu2]] as const) {
      dev.db.prepare(`INSERT INTO typed ("${db.keyCol}", team_id, label, ${cols}) SELECT ?, team_id, 'copy', ${cols} FROM typed WHERE "${db.keyCol}" = ?`).run(to, from);
    }
    // And edits only the label of the original: a whole row is pushed back.
    dev.db.prepare(`UPDATE typed SET label = 'edited on device' WHERE "${db.keyCol}" = ?`).run(ex);
    const canonBefore = await kit.canon(ex);
    const b2 = await db.position();
    await syncOnce(host);
    // MongoDB: numbers inside a document or array that a device writes are stored as int64
    // (client guide, "Wire forms by type": "int32 and int64 are one wire type ... the server
    // writes a new number as int64"), so a device copy is compared by value, with $numberInt read as $numberLong.
    const byValue = (x: string | null): string | null => (kind === "mongodb" && x !== null ? x.replace(/\$numberInt/g, "$numberLong") : x);
    const diff = (a: Record<string, string | null>, b: Record<string, string | null>, label: string, loose = false): void => {
      const f = loose ? byValue : (x: string | null): string | null => x;
      for (const n of names) if (f(a[n]) !== f(b[n])) bad.push(`${label} ${n}: database holds ${JSON.stringify(b[n])}, the other row holds ${JSON.stringify(a[n])}`);
    };
    const [cEx, cEx2, cNu, cNu2] = [await kit.canon(ex), await kit.canon(ex2), await kit.canon(nu), await kit.canon(nu2)];
    diff(canonBefore, cEx, "a whole-row push of the edited row changed");
    diff(cEx, cEx2, "a device copy of the extreme row is stored differently:", true);
    diff(cNu, cNu2, "a device copy of the null row is stored differently:", true);
    if (!String(cEx["label"]).includes("edited on device")) bad.push("the label edit did not reach the database: " + cEx["label"]);
    await db.waitFeed(b2, 2);
    await syncOnce(host);
    checkDevice(ex2, "device copy after push, as the server returned it", (c) => c.wire);
    checkDevice(nu2, "null copy after push", () => null);
    if (bad.length) throw new Failure(`${bad.length} value mismatches on ${kind}:\n    ${bad.join("\n    ")}`);
    await same(host, T.latest, "red", "typed step left tasks alone");
  });

  await step("13 whole numbers and booleans are stored as SQLite integers", async () => {
    sqlite(host, "the storage class step");
    check(classes.length === 0, `${classes.length} values are not stored in their documented storage class:\n    ${[...new Set(classes)].join("\n    ")}`);
  });

  await step("14 restart a device mid first sync from stored state", async () => {
    const h1 = newDevice();
    const ctl = new AbortController();
    h1.afterStage = () => {
      if (h1.applied.filter((b) => b.kind === "stage").length === 1) ctl.abort(new Error("killed after page 1"));
    };
    const a = mkClient(h1, { autoSync: false });
    let ended: unknown;
    try {
      await a.client.syncOnce(ctl.signal);
    } catch (e) {
      ended = e;
    }
    a.client.stop();
    check(ended !== undefined, "first run was not interrupted");
    check(h1.state.staged !== "" && h1.state.cursor === "", `stored state after abort: cursor ${h1.state.cursor.length} chars, staged ${h1.state.staged.length} chars`);
    noteRaw(`stopped with ${h1.state.stagedCount} staged, ${h1.rowsOf(T.latest).size} rows applied`);
    const h2 = restarted(h1);
    const stagedCursor = h2.state.staged;
    const b = mkClient(h2, { autoSync: false });
    await b.client.syncOnce();
    b.client.stop();
    const pulls = b.reqs.filter((r) => r.path === "/sync/pull");
    check(pulls.length > 0, "restarted client made no pull");
    check(pulls[0].cursor === stagedCursor, `first pull after restart used cursor of ${pulls[0].cursor.length} chars, want the staged cursor (${stagedCursor.length} chars)`);
    check(!pulls.some((r) => r.cursor === ""), "restarted client pulled from an empty cursor");
    await same(h2, T.latest, "red", "after resumed first sync");
    check(b.client.synced, "client.synced is false after resume");
    noteRaw(`pulls after restart ${pulls.length}`);
    // Keep this device for the next steps.
    host = h2;
  });

  if (process.env["E2E_ISOLATE"]) {
    // Diagnostic only: a restart without any purge, then a bare first sync.
    await step("diag restart without purge, then a fresh first sync", async () => {
      await stopServer();
      await startServer();
      const h = newDevice();
      const guard = new AbortController();
      const timer = setTimeout(() => guard.abort(new Error("first sync did not finish in 30s")), 30_000);
      try {
        await mkClient(h, { autoSync: false }).client.syncOnce(guard.signal);
      } finally {
        clearTimeout(timer);
      }
      await same(h, T.latest, "red", "fresh first sync after restart");
    });
  }

  const purgeStep = async (): Promise<void> => {
    const d = [...host.rowsOf(T.latest).keys()][50];
    const before = await db.position();
    await db.remove(T.latest, d);
    await db.waitFeed(before, 1);
    noteRaw("aged deleted entries: " + (await db.ageDeleted(d)));
    await stopServer();
    const purgeOut = execFileSync(SINCE_BIN, ["purge", "--config", cfgPath], { cwd: work, env: serverEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    serverLog.push(...purgeOut.split("\n").filter(Boolean));
    const horizon = await db.purgeHorizon();
    check(horizon > 0, "purge horizon is still " + horizon);
    noteRaw("purge horizon " + horizon);
    await startServer();
    const { client } = mkClient(host, { autoSync: false });
    const guard = new AbortController();
    const timer = setTimeout(() => guard.abort(new Error("resync did not finish in 30s")), 30_000);
    try {
      await client.syncOnce(guard.signal);
    } catch (e) {
      await probe();
      throw e;
    } finally {
      clearTimeout(timer);
      client.stop();
    }
    const rr = events.find((e) => e.kind === "resync-required") as Extract<SyncEvent, { kind: "resync-required" }> | undefined;
    check(rr !== undefined, "no resync-required event");
    check(rr.reason === "purged", `resync-required reason ${JSON.stringify(rr.reason)}, want "purged" (detail: ${rr.detail})`);
    check(!host.rowsOf(T.latest).has(d), "purged-away deleted row still on device after resync");
    await same(host, T.latest, "red", "after resync");
    check(client.synced && !host.state.resyncing, "not synced or still resyncing");
  };

  await step("15 cursor below the purge horizon: resync-required purged", purgeStep);

  await step("16 a 3,000 row first sync with the server restarted half way", async () => {
    const before = await db.position();
    await db.bulkInsert(T.latest, "big", 3000, "big task");
    await db.waitFeed(before, 3000);
    const d = newDevice("big");
    let restart: Promise<void> | undefined;
    d.afterStage = () => {
      if (restart === undefined && d.applied.filter((b) => b.kind === "stage").length === 3) {
        restart = (async () => {
          await stopServer();
          await startServer();
        })();
      }
    };
    const m = mkClient(d, { autoSync: false, limit: 200, deviceId: "big-device" });
    let ended: unknown;
    const guard = new AbortController();
    const timer = setTimeout(() => guard.abort(new Error("first sync did not finish in 120s")), 120_000);
    try {
      await m.client.syncOnce(guard.signal);
    } catch (e) {
      ended = e;
    } finally {
      clearTimeout(timer);
    }
    check(restart !== undefined, "the server was never restarted: fewer than 3 pages were staged");
    await restart;
    if (ended !== undefined || !m.client.synced) {
      noteRaw("the first cycle ended with " + String(ended instanceof Error ? ended.message : ended) + "; syncing again");
      await m.client.syncOnce();
    }
    m.client.stop();
    const pulls = m.reqs.filter((r) => r.path === "/sync/pull");
    const failed = m.reqs.filter((r) => r.status >= 500).length;
    noteRaw(`pulls ${pulls.length}, answers of 500 or more ${failed}, pulls from an empty cursor ${pulls.filter((r) => r.cursor === "").length}`);
    check(pulls.filter((r) => r.cursor === "").length <= 1, "the device started over from an empty cursor after the restart");
    await same(d, T.latest, "big", "after the restarted first sync");
    check(d.rowsOf(T.latest).size === 3000, `device holds ${d.rowsOf(T.latest).size} rows, want 3000`);
    check(m.client.synced, "client.synced is false");
    if (d instanceof SqliteDevice) d.db.close();
  });

  await step("17 the same purge after the server was restarted: resync-required purged", purgeStep);
}

// Logs what a bare first pull and the page after it answer, for a stuck run.
async function probe(): Promise<void> {
  const get = async (qs: string): Promise<{ cursor: string }> => {
    const r = await fetch(`${baseUrl}/sync/pull${qs}`, { headers: { Authorization: "Bearer " + mint(["red"]), "Since-Device": "e2e-probe" } });
    const t = await r.text();
    wire.push(`PROBE GET /sync/pull${qs.slice(0, 30)} -> ${r.status} retry-after=${r.headers.get("Retry-After")} ${summarize(t)}`);
    const j = JSON.parse(t) as { cursor: string };
    const part = j.cursor.split(".")[1] ?? "";
    wire.push("PROBE cursor payload " + Buffer.from(part, "base64url").toString("utf8").slice(0, 300));
    return j;
  };
  const a = await get("?limit=500");
  await get("?limit=500&cursor=" + encodeURIComponent(a.cursor));
  await get("?limit=2000");
}

async function cleanup(): Promise<void> {
  await stopServer();
  try {
    await db.cleanup();
  } catch (e) {
    console.log("cleanup failed: " + String(e));
  }
}

main()
  .catch((e) => {
    console.log("setup failed: " + (e instanceof Error ? e.stack : String(e)));
    console.log("server log:\n  " + serverLog.slice(-30).join("\n  "));
    results.push({ name: "setup", ok: false, err: String(e), notes: [] });
  })
  .finally(cleanup)
  .finally(() => {
    const bad = results.filter((r) => !r.ok);
    console.log(`\n${kind}: ${results.length - bad.length}/${results.length} steps passed`);
    if (bad.length) process.exitCode = 1;
  });
