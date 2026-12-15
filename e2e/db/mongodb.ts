// The MongoDB side of the end-to-end run, through the mongodb driver. The
// script `since setup` prints is mongosh JavaScript, so applying it needs
// mongosh (MONGOSH, default `mongosh`).

import { execFileSync } from "node:child_process";
import { BSON, Binary, Decimal128, Double, Int32, Long, MongoClient, ObjectId, type Db as MDb } from "mongodb";
import { DEFAULT_HOST, DEFAULT_PORTS, MARKER, guard, splitCmd } from "./guard.js";
import { lineOfRaw, waitFor, type Db, type RawRow, type Task, type TypedColumn, type TypedKit } from "./db.js";

const NAME = "since_e2e_ts";
const HOST = process.env["MONGO_HOST"] ?? DEFAULT_HOST;
const PORT = process.env["MONGO_PORT"] ?? DEFAULT_PORTS.mongodb;
const URI = process.env["MONGO_URI"] ?? `mongodb://${HOST}:${PORT}/?replicaSet=${process.env["MONGO_REPLSET"] ?? "rs0"}`;

const taskValidator = {
  $jsonSchema: {
    bsonType: "object",
    required: ["team_id", "title"],
    properties: {
      _id: { bsonType: "objectId" },
      team_id: { bsonType: "string" },
      title: { bsonType: "string" },
      done: { bsonType: "bool" },
      notes: { bsonType: "string" },
      updated_at: { bsonType: "date" },
    },
  },
};

const NESTED_DOC = { a: [new Int32(1), new Int32(2), { b: null }], n: Long.fromString("9007199254740993"), s: "x" };
const NESTED_ARR = [[new Int32(1), new Int32(2)], [new Int32(3), [new Int32(4), "x"]], []];

// One field per BSON type a device can see; the validator declares each, as
// the connector page says an app should, so a device write has a type to go by.
const COLS: (TypedColumn & { bson: string })[] = [
  { name: "t_text", bson: "string", extreme: 'héllo wörld ✓ 😀 日本語 "q" \\ ' + "\n\ttab", wire: 'héllo wörld ✓ 😀 日本語 "q" \\ ' + "\n\ttab" },
  { name: "t_i32", int: true, bson: "int", extreme: new Int32(2147483647), wire: "2147483647" },
  { name: "t_i32min", int: true, bson: "int", extreme: new Int32(-2147483648), wire: "-2147483648" },
  { name: "t_i64", int: true, bson: "long", extreme: Long.fromString("9223372036854775807"), wire: "9223372036854775807" },
  { name: "t_i64min", int: true, bson: "long", extreme: Long.fromString("-9223372036854775808"), wire: "-9223372036854775808" },
  { name: "t_dec", bson: "decimal", extreme: Decimal128.fromString("12345678901234567890.12345678901234"), wire: "12345678901234567890.12345678901234" },
  { name: "t_dec2", bson: "decimal", extreme: Decimal128.fromString("1.50"), wire: "1.50" },
  { name: "t_f8", bson: "double", extreme: new Double(0.1), wire: "0.1" },
  { name: "t_bool", int: true, bson: "bool", extreme: true, wire: "1" },
  { name: "t_date", bson: "date", extreme: new Date("2026-10-20T21:30:00.123Z"), wire: "2026-10-20T21:30:00.123Z" },
  { name: "t_date0", bson: "date", extreme: new Date("2026-10-20T21:30:00Z"), wire: "2026-10-20T21:30:00Z" },
  { name: "t_oid", bson: "objectId", extreme: new ObjectId("650f1c2ab3c4d5e6f7a8b9c0"), wire: "650f1c2ab3c4d5e6f7a8b9c0" },
  { name: "t_uuid", bson: "binData", extreme: new Binary(Buffer.from("a0eebc999c0b4ef8bb6d6bb9bd380a11", "hex"), Binary.SUBTYPE_UUID), wire: "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11" },
  { name: "t_bin", bson: "binData", extreme: new Binary(Buffer.from("00de5cff", "hex"), Binary.SUBTYPE_DEFAULT), wire: "AN5c/w==" },
  { name: "t_doc", bson: "object", extreme: NESTED_DOC, wire: '{"a":[1,2,{"b":null}],"n":9007199254740993,"s":"x"}' },
  { name: "t_arr", bson: "array", extreme: NESTED_ARR, wire: '[[1,2],[3,[4,"x"]],[]]' },
  { name: "t_null", bson: "string", extreme: null, wire: null },
];

const typedValidator = {
  $jsonSchema: {
    bsonType: "object",
    required: ["team_id"],
    properties: {
      _id: { bsonType: "objectId" },
      team_id: { bsonType: "string" },
      label: { bsonType: "string" },
      ...Object.fromEntries(COLS.map((c) => [c.name, { bsonType: c.name === "t_null" ? ["string", "null"] : [c.bson, "null"] }])),
    },
  },
};

const lineOf = (d: Record<string, unknown>): string =>
  lineOfRaw({ id: String(d["_id"]), team_id: String(d["team_id"]), title: String(d["title"]), done: d["done"] === true, notes: String(d["notes"]), updated_at: (d["updated_at"] as Date).toISOString() } satisfies RawRow);

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));

export function mongodb(): Db {
  let client: MongoClient | undefined;
  let app: MDb | undefined;
  const A = (): MDb => {
    if (!app) throw new Error("createSchema has not run");
    return app;
  };

  const typed: TypedKit = {
    columns: COLS,
    async insertExtreme(id, team) {
      await A()
        .collection("typed")
        .insertOne({ _id: new ObjectId(id), team_id: team, label: "", ...Object.fromEntries(COLS.map((c) => [c.name, c.extreme])) });
    },
    async insertNulls(id, team) {
      await A().collection("typed").insertOne({ _id: new ObjectId(id), team_id: team, label: "" });
    },
    async canon(id) {
      const d = await A().collection("typed").findOne({ _id: new ObjectId(id) }, { promoteValues: false });
      if (!d) throw new Error("typed document " + id + " not found");
      const out: Record<string, string | null> = {};
      // Canonical Extended JSON names every BSON type, so int32 and int64, or
      // a date and a string, are different texts. A missing field is null.
      for (const k of ["label", ...COLS.map((c) => c.name)]) out[k] = d[k] === undefined || d[k] === null ? null : BSON.EJSON.stringify(d[k] as never, { relaxed: false });
      return out;
    },
  };

  const since = (): ReturnType<MDb["collection"]> => A().collection("since_changes");
  const position = async (): Promise<number> => {
    const d = await since().findOne({ source_table: { $ne: "~since" } }, { sort: { position: -1 }, projection: { position: 1 } });
    return num(d?.["position"]);
  };

  return {
    kind: "mongodb",
    keyCol: "_id",
    readyLine: "feed streaming",
    role: "since",
    newId: () => new ObjectId().toHexString(),
    async createSchema() {
      await guard({
        kind: "mongodb",
        where: `${HOST}:${PORT}`,
        database: NAME,
        async readMarker() {
          const probe = await new MongoClient(URI, { serverSelectionTimeoutMS: 8000 }).connect();
          try {
            const d = await probe.db(MARKER).collection<{ _id: string; run_id?: string }>("marker").findOne({ _id: "run" });
            return d?.run_id ?? null;
          } finally {
            await probe.close();
          }
        },
      });
      client = await new MongoClient(URI).connect();
      await client.db(NAME).dropDatabase();
      app = client.db(NAME);
      for (const [name, validator] of [["tasks", taskValidator], ["tasks_client", taskValidator], ["tasks_once", taskValidator], ["typed", typedValidator]] as const) {
        await app.createCollection(name, { validator });
        await app.collection(name).createIndex({ team_id: 1 });
      }
      try {
        await client.db("admin").command({ createUser: "since", pwd: "since", roles: [] });
      } catch (e) {
        if ((e as { code?: number }).code !== 51003) throw e; // the user exists
      }
    },
    serverEnv: () => ({ SYNC_DB_TYPE: "mongodb", SYNC_DB_HOST: HOST, SYNC_DB_PORT: PORT, SYNC_DB_NAME: NAME, SYNC_DB_USER: "since", SYNC_DB_PASSWORD: "since", SYNC_DB_TLS: "false" }),
    configExtra: () => ({}),
    async applySetup(script) {
      // The script goes in on standard input, so mongosh may live in a container
      // (MONGOSH="docker compose -f e2e/compose.yaml exec -T mongo mongosh").
      const cmd = splitCmd(process.env["MONGOSH"] ?? "mongosh");
      execFileSync(cmd[0], [...cmd.slice(1), "--quiet", process.env["MONGOSH_URI"] ?? URI], { input: script, stdio: ["pipe", "ignore", "inherit"] });
    },
    async insert(table, rows: Task[]) {
      await A()
        .collection(table)
        .insertMany(rows.map((t) => ({ _id: new ObjectId(t.id), team_id: t.team_id, title: t.title, done: t.done, notes: t.notes, updated_at: new Date(t.updated_at) })));
    },
    async bulkInsert(table, team, n, label) {
      const now = new Date();
      for (let i = 0; i < n; i += 1000) {
        const docs = [];
        for (let k = i + 1; k <= Math.min(n, i + 1000); k++) docs.push({ team_id: team, title: `${label} ${k}`, done: false, notes: "", updated_at: now });
        await A().collection(table).insertMany(docs);
      }
    },
    async update(table, id, patch) {
      const set: Record<string, unknown> = { ...patch };
      if (patch.updated_at !== undefined) set["updated_at"] = new Date(patch.updated_at);
      await A().collection(table).updateOne({ _id: new ObjectId(id) }, { $set: set });
    },
    async remove(table, id) {
      await A().collection(table).deleteOne({ _id: new ObjectId(id) });
    },
    async snapshot(table, team) {
      const docs = await A().collection(table).find(team ? { team_id: team } : {}).toArray();
      return new Map(docs.map((d) => [String(d["_id"]), lineOf(d)]));
    },
    position,
    async waitFeed(before, n) {
      await waitFor(`feed to record ${n} change(s) past position ${before}`, async () => {
        const cnt = await since().countDocuments({ source_table: { $ne: "~since" }, position: { $gt: before } });
        if (cnt < n) return false;
        const applied = await since().findOne({ source_table: "~since", doc_id: "applied_through" });
        return num((applied?.["data"] as { n?: unknown } | undefined)?.n) >= (await position());
      });
    },
    async ageDeleted(id) {
      const old = new Date(Date.now() - 100 * 86_400_000);
      await since().updateMany({ source_table: "tasks", deleted: true, doc_id: id }, { $set: { changed_at: old } });
      return String(await since().countDocuments({ source_table: "tasks", deleted: true, changed_at: { $lt: new Date(Date.now() - 99 * 86_400_000) } }));
    },
    async purgeHorizon() {
      const d = await since().findOne({ source_table: "~since", doc_id: "purge_horizon" });
      return num((d?.["data"] as { n?: unknown } | undefined)?.n);
    },
    typed,
    async cleanup() {
      await client?.close();
    },
  };
}
