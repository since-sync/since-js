// What the scenario steps need from a database, and nothing else. One
// implementation per kind of server database (postgres.ts, sqlserver.ts,
// mongodb.ts); run.ts holds the steps and knows none of them.

import type { Row } from "../../src/index.js";

export type Kind = "postgres" | "sqlserver" | "mongodb";

// The four synced tables (collections on MongoDB). Each has the same six
// columns except typed. The conflict strategy is the server's, per table.
export const T = {
  latest: "tasks", // conflictResolution latest, by updated_at
  client: "tasks_client", // client: a pushed row always wins
  once: "tasks_once", // create-only: a pushed row never replaces an existing one
  typed: "typed", // client, one column per value type the database has
} as const;
export type TaskTable = typeof T.latest | typeof T.client | typeof T.once;

export interface Task {
  id: string;
  team_id: string;
  title: string;
  done: boolean;
  notes: string;
  updated_at: string; // an RFC 3339 time
}

// The expected content of one typed column on the device after a pull: the
// text SQLite reports for the value (CAST(col AS TEXT)). null is SQL NULL.
// A wire number that a double cannot hold is stored as its digits.
export type Expect = string | null;

export interface TypedColumn {
  name: string;
  // What the database is given on the server side for the extreme row, as
  // a literal this database's own client understands (a SQL fragment, or
  // a value for the Mongo driver).
  extreme: unknown;
  // What the device must hold after pulling it: the documented wire form.
  wire: Expect;
  // A whole number or a boolean: SQLite should hold it as an INTEGER (or as
  // text when a double cannot hold it).
  int?: boolean;
}

export interface TypedKit {
  columns: TypedColumn[];
  // The row with every column set to its extreme value, and the row with
  // every nullable column null.
  insertExtreme(id: string, team: string): Promise<void>;
  insertNulls(id: string, team: string): Promise<void>;
  // What the database holds for the row, one exact text per column (the
  // database's own rendering: Postgres casts, T-SQL CONVERT, canonical
  // extended JSON), plus the label column.
  canon(id: string): Promise<Record<string, string | null>>;
}

export interface Db {
  readonly kind: Kind;
  // The name of the key column on the wire, the device and the database.
  readonly keyCol: string;
  // The database login the server connects as (what `since setup --role` names).
  readonly role: string;
  // The server log line that says the feed is running.
  readonly readyLine: string;
  // A key a device can mint offline.
  newId(): string;
  // Create an empty database with the schema (all four tables) and the
  // role Since connects as. Drops what a previous run left.
  createSchema(): Promise<void>;
  // SYNC_DB_* for the server, `since setup` and `since purge`.
  serverEnv(): Record<string, string>;
  // Keys to merge into the server config (the feed section on Postgres).
  configExtra(): Record<string, unknown>;
  // Apply the script `since setup` printed.
  applySetup(script: string): Promise<void>;
  // Direct writes, as another application would.
  insert(table: string, rows: Task[]): Promise<void>;
  // n rows 'title N' for a team, created in the database, fast.
  bulkInsert(table: string, team: string, n: number, label: string): Promise<void>;
  update(table: string, id: string, patch: Partial<Omit<Task, "id">>): Promise<void>;
  remove(table: string, id: string): Promise<void>;
  // Every row of the table (of one team when given) as the line `line`
  // gives the device's row, keyed by id.
  snapshot(table: string, team?: string): Promise<Map<string, string>>;
  // The feed's newest position, and waiting until at least n entries lie
  // past `before` and devices can see them.
  position(): Promise<number>;
  waitFeed(before: number, n: number): Promise<void>;
  // Make the delete entry of a row old enough for `since purge`.
  ageDeleted(id: string): Promise<string>;
  purgeHorizon(): Promise<number>;
  // Rows of the feed table that still hold the row (live or deleted).
  typed: TypedKit;
  cleanup(): Promise<void>;
}

// ---- comparing device rows with database rows ------------------------------

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function waitFor(what: string, fn: () => boolean | Promise<boolean>, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > end) throw new Error("timed out waiting for " + what);
    await sleep(100);
  }
}

// A time with its trailing zeros dropped, so 12:00:00.500000Z and
// 12:00:00.5Z compare equal. The instant is never touched.
export const normTime = (ts: string): string => ts.replace(/(\.\d*?)0*Z$/, "$1Z").replace(/\.Z$/, "Z");

// One line per row: the six columns in a fixed order with the time normalised.
// The database side builds the same line from its own rendering of each column.
export function line(keyCol: string, r: Row): string {
  return JSON.stringify([String(r[keyCol]), r["team_id"], r["title"], r["done"] === true || r["done"] === 1, r["notes"], normTime(String(r["updated_at"]))]);
}
export function lineOfTask(t: Task): string {
  return JSON.stringify([t.id, t.team_id, t.title, t.done, t.notes, normTime(t.updated_at)]);
}

// The database's rendering of the six columns, as JSON an implementation
// parses. `updated_at` must already be an RFC 3339 time in UTC with a Z.
export interface RawRow {
  id: string;
  team_id: string;
  title: string;
  done: boolean;
  notes: string;
  updated_at: string;
}
export function lineOfRaw(r: RawRow): string {
  return lineOfTask(r);
}
