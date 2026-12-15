// The Postgres side of the end-to-end run. Uses psql, as before.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_HOST, DEFAULT_PORTS, MARKER, guard, splitCmd } from "./guard.js";
import { lineOfRaw, waitFor, type Db, type RawRow, type Task, type TypedColumn, type TypedKit } from "./db.js";

const DB = "since_e2e_ts";
const SLOT = "since_e2e_ts";
const PUB = "since_e2e_ts_pub";
const here = fileURLToPath(new URL(".", import.meta.url));
const todo = join(here, "../../../e2e/todo");

const pgEnv = {
  ...process.env,
  PGHOST: process.env["PGHOST"] ?? DEFAULT_HOST,
  PGPORT: process.env["PGPORT"] ?? DEFAULT_PORTS.postgres,
  PGUSER: process.env["PGUSER"] ?? "postgres",
  PGPASSWORD: process.env["PGPASSWORD"] ?? "postgres",
};

// E2E_PSQL names the command that runs psql, for a psql that lives in a
// container, for example "docker compose -f e2e/compose.yaml exec -T postgres psql".
const PSQL = splitCmd(process.env["E2E_PSQL"] ?? "psql");
function psqlRun(args: string[], input?: string): string {
  return execFileSync(PSQL[0], [...PSQL.slice(1), ...args], {
    env: pgEnv,
    encoding: "utf8",
    input,
    maxBuffer: 256 << 20,
    stdio: ["pipe", "pipe", "inherit"],
  }).trim();
}
function psql(db: string, sql: string, input?: string): string {
  return execFileSync(PSQL[0], [...PSQL.slice(1), "-X", "-q", "-v", "ON_ERROR_STOP=1", "-At", "-d", db, ...(input === undefined ? ["-c", sql] : [])], {
    env: pgEnv,
    encoding: "utf8",
    input,
    maxBuffer: 256 << 20,
    stdio: ["pipe", "pipe", "inherit"],
  }).trim();
}
// The run id in the marker database, or null when there is none.
function readMarker(): string | null {
  try {
    const out = execFileSync(PSQL[0], [...PSQL.slice(1), "-X", "-q", "-At", "-d", MARKER, "-c", "select run_id from marker limit 1"], {
      env: pgEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}
const q = (sql: string): string => psql(DB, sql);
const lit = (s: string): string => "'" + s.replace(/'/g, "''") + "'";

const DDL = (name: string): string => `
  CREATE TABLE ${name} (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    team_id    text NOT NULL,
    title      text NOT NULL,
    done       boolean NOT NULL DEFAULT false,
    notes      text NOT NULL DEFAULT '',
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX ${name}_team_id_idx ON ${name} (team_id);
  GRANT SELECT, INSERT, UPDATE ON ${name} TO since;`;

// One column per type; every column but the key and the scope may be NULL.
const COLS: (TypedColumn & { type: string; sql: string; canon: string })[] = [
  { name: "t_text", type: "text", sql: lit('héllo wörld ✓ 😀 日本語 "q" \\ ' + "\n\ttab"), wire: 'héllo wörld ✓ 😀 日本語 "q" \\ ' + "\n\ttab", extreme: null, canon: "t_text" },
  { name: "t_i16", int: true, type: "smallint", sql: "-32768", wire: "-32768", extreme: null, canon: "t_i16::text" },
  { name: "t_i32", int: true, type: "integer", sql: "2147483647", wire: "2147483647", extreme: null, canon: "t_i32::text" },
  { name: "t_i64", int: true, type: "bigint", sql: "9223372036854775807", wire: "9223372036854775807", extreme: null, canon: "t_i64::text" },
  { name: "t_i64min", int: true, type: "bigint", sql: "-9223372036854775808", wire: "-9223372036854775808", extreme: null, canon: "t_i64min::text" },
  { name: "t_dec", type: "numeric(40,20)", sql: "12345678901234567890.12345678901234567890", wire: "12345678901234567890.12345678901234567890", extreme: null, canon: "t_dec::text" },
  { name: "t_dec2", type: "numeric(10,2)", sql: "1.50", wire: "1.50", extreme: null, canon: "t_dec2::text" },
  { name: "t_bool", int: true, type: "boolean", sql: "true", wire: "1", extreme: null, canon: "t_bool::text" },
  { name: "t_ts", type: "timestamptz", sql: "'2026-10-20 23:30:00.123456+02'", wire: "2026-10-20T21:30:00.123456Z", extreme: null, canon: `to_char(t_ts at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` },
  { name: "t_ts0", type: "timestamptz", sql: "'2026-10-20 21:30:00+00'", wire: "2026-10-20T21:30:00Z", extreme: null, canon: `to_char(t_ts0 at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` },
  { name: "t_tsn", type: "timestamp", sql: "'2026-10-20 14:30:00.123456'", wire: "2026-10-20T14:30:00.123456Z", extreme: null, canon: `to_char(t_tsn,'YYYY-MM-DD"T"HH24:MI:SS.US')` },
  { name: "t_date", type: "date", sql: "'2026-10-20'", wire: "2026-10-20", extreme: null, canon: "t_date::text" },
  { name: "t_uuid", type: "uuid", sql: "'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11'", wire: "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11", extreme: null, canon: "t_uuid::text" },
  { name: "t_bytes", type: "bytea", sql: "'\\x00de5cff'::bytea", wire: "AN5c/w==", extreme: null, canon: "encode(t_bytes,'hex')" },
  { name: "t_json", type: "jsonb", sql: `'{"a":[1,2,{"b":null}],"n":9007199254740993,"s":"x"}'::jsonb`, wire: '{"a":[1,2,{"b":null}],"n":9007199254740993,"s":"x"}', extreme: null, canon: "t_json::text" },
  { name: "t_f8", type: "double precision", sql: "0.1", wire: "0.1", extreme: null, canon: "t_f8::text" },
  { name: "t_money", type: "money", sql: "1234.56", wire: "$1,234.56", extreme: null, canon: "t_money::text" },
  { name: "t_null", type: "text", sql: "NULL", wire: null, extreme: null, canon: "t_null" },
];

const typed: TypedKit = {
  columns: COLS,
  async insertExtreme(id, team) {
    q(`insert into typed (id, team_id, ${COLS.map((c) => c.name).join(",")}) values (${lit(id)}, ${lit(team)}, ${COLS.map((c) => c.sql).join(",")})`);
  },
  async insertNulls(id, team) {
    q(`insert into typed (id, team_id) values (${lit(id)}, ${lit(team)})`);
  },
  async canon(id) {
    const out = q(`select row_to_json(t) from (select label, ${COLS.map((c) => `${c.canon} as ${c.name}`).join(", ")} from typed where id=${lit(id)}) t`);
    return JSON.parse(out) as Record<string, string | null>;
  },
};

const rawSel = (table: string, where: string): string =>
  `select row_to_json(t) from (select id::text, team_id, title, done, notes,
     to_char(updated_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as updated_at from ${table} ${where}) t`;

export function postgres(): Db {
  let guarded = false;
  const db: Db = {
    kind: "postgres",
    keyCol: "id",
    readyLine: "feed streaming",
    role: "since",
    newId: () => randomUUID(),
    async createSchema() {
      await guard({ kind: "postgres", where: `${pgEnv.PGHOST}:${pgEnv.PGPORT}`, database: DB, readMarker: async () => readMarker() });
      guarded = true;
      psql("postgres", `select pg_drop_replication_slot('${SLOT}') from pg_replication_slots where slot_name='${SLOT}'`);
      psql("postgres", `drop database if exists ${DB} with (force)`);
      psql("postgres", `create database ${DB}`);
      psqlRun(["-X", "-q", "-v", "ON_ERROR_STOP=1", "-d", DB], readFileSync(join(todo, "setup.sql"), "utf8"));
      q("truncate tasks");
      psql(
        DB,
        "",
        [
          DDL("tasks_client"),
          DDL("tasks_once"),
          `CREATE TABLE typed (
             id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
             team_id text NOT NULL,
             label text NOT NULL DEFAULT '',
             ${COLS.map((c) => `${c.name} ${c.type}`).join(",\n             ")}
           );
           CREATE INDEX typed_team_id_idx ON typed (team_id);
           GRANT SELECT, INSERT, UPDATE ON typed TO since;`,
        ].join("\n"),
      );
    },
    serverEnv: () => ({
      SYNC_DB_TYPE: "postgres",
      SYNC_DB_HOST: pgEnv.PGHOST,
      SYNC_DB_PORT: pgEnv.PGPORT,
      SYNC_DB_NAME: DB,
      SYNC_DB_USER: "since",
      SYNC_DB_PASSWORD: "since",
      SYNC_DB_TLS: "false",
    }),
    configExtra: () => ({ feed: { slot: SLOT, publication: PUB } }),
    async applySetup(script) {
      psqlRun(["-X", "-q", "-v", "ON_ERROR_STOP=1", "-d", DB], script);
    },
    async insert(table, rows: Task[]) {
      for (const t of rows) {
        q(`insert into ${table}(id,team_id,title,done,notes,updated_at) values (${lit(t.id)},${lit(t.team_id)},${lit(t.title)},${t.done},${lit(t.notes)},${lit(t.updated_at)})`);
      }
    },
    async bulkInsert(table, team, n, label) {
      q(`insert into ${table}(team_id,title) select ${lit(team)}, ${lit(label)}||' '||g from generate_series(1,${n}) g`);
    },
    async update(table, id, patch) {
      const set = Object.entries(patch).map(([k, v]) => `${k}=${typeof v === "boolean" ? v : lit(String(v))}`);
      q(`update ${table} set ${set.join(", ")} where id=${lit(id)}`);
    },
    async remove(table, id) {
      q(`delete from ${table} where id=${lit(id)}`);
    },
    async snapshot(table, team) {
      const out = q(rawSel(table, team ? `where team_id=${lit(team)}` : ""));
      const m = new Map<string, string>();
      for (const l of out.split("\n")) if (l) m.set((JSON.parse(l) as RawRow).id, lineOfRaw(JSON.parse(l) as RawRow));
      return m;
    },
    async position() {
      return Number(q("select coalesce(max(position),0) from since.since_changes where source_table <> '~since'"));
    },
    async waitFeed(before, n) {
      await waitFor(`feed to record ${n} change(s) past position ${before}`, () => {
        const r = q(
          `select (select count(*) from since.since_changes where source_table <> '~since' and position > ${before}) >= ${n}
             and coalesce((select (data->>'n')::bigint from since.since_changes where source_table='~since' and doc_id='applied_through'),0)
                 >= coalesce((select max(position) from since.since_changes where source_table <> '~since'),0)`,
        );
        return r === "t";
      });
    },
    async ageDeleted(id) {
      const out = q(
        `update since.since_changes set changed_at = now() - interval '100 days' where source_table='tasks' and deleted and doc_id like '%${id}%'; select count(*) from since.since_changes where source_table='tasks' and deleted and changed_at < now() - interval '99 days'`,
      );
      return out.split("\n").pop() ?? "";
    },
    async purgeHorizon() {
      return Number(q("select data->>'n' from since.since_changes where source_table='~since' and doc_id='purge_horizon'"));
    },
    typed,
    async cleanup() {
      if (!guarded) return;
      psql("postgres", `select pg_drop_replication_slot('${SLOT}') from pg_replication_slots where slot_name='${SLOT}'`);
    },
  };
  return db;
}
