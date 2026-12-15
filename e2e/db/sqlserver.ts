// The SQL Server side of the end-to-end run, through the mssql driver.

import { randomUUID } from "node:crypto";
import sql from "mssql";
import { DEFAULT_HOST, DEFAULT_PORTS, MARKER, guard } from "./guard.js";
import { lineOfRaw, waitFor, type Db, type RawRow, type Task, type TypedColumn, type TypedKit } from "./db.js";

const NAME = "since_e2e_ts";
const LOGIN = "since_e2e";
const LOGIN_PW = "Since!E2e2026pw";

const host = process.env["MSSQL_HOST"] ?? DEFAULT_HOST;
const port = Number(process.env["MSSQL_PORT"] ?? DEFAULT_PORTS.sqlserver);
const user = process.env["MSSQL_USER"] ?? "sa";
const encrypt = process.env["MSSQL_ENCRYPT"] === "true";

function cfg(database: string, u = user, pw = process.env["MSSQL_PASSWORD"] ?? ""): sql.config {
  return { server: host, port, user: u, password: pw, database, options: { encrypt, trustServerCertificate: true }, requestTimeout: 120_000, pool: { max: 4 } };
}

const lit = (s: string): string => "N'" + s.replace(/'/g, "''") + "'";
// A varchar literal (one byte per character), not nvarchar: the bytes must be UTF-8 text.
const bin = (s: string): string => `CAST('${s.replace(/'/g, "''")}' AS varbinary(1000))`;
// source_table, doc_id and scope are stored as UTF-8 bytes.
const BOOK = bin("~since");
const NOT_BOOK = `source_table <> ${BOOK}`;

const DDL = (name: string): string => `
  CREATE TABLE dbo.${name} (
    id         uniqueidentifier NOT NULL CONSTRAINT pk_${name} PRIMARY KEY DEFAULT NEWID(),
    team_id    nvarchar(100) NOT NULL,
    title      nvarchar(max) NOT NULL,
    done       bit NOT NULL CONSTRAINT df_${name}_done DEFAULT 0,
    notes      nvarchar(max) NOT NULL CONSTRAINT df_${name}_notes DEFAULT N'',
    updated_at datetimeoffset(6) NOT NULL CONSTRAINT df_${name}_upd DEFAULT SYSDATETIMEOFFSET()
  );
  CREATE INDEX ix_${name}_team ON dbo.${name} (team_id);`;

// One column per type; every column but the key and the scope may be NULL.
const COLS: (TypedColumn & { type: string; sql: string; canon: string })[] = [
  { name: "t_text", type: "nvarchar(max)", sql: lit('héllo wörld ✓ 😀 日本語 "q" \\ ' + "\n\ttab"), wire: 'héllo wörld ✓ 😀 日本語 "q" \\ ' + "\n\ttab", extreme: null, canon: "t_text" },
  { name: "t_i16", int: true, type: "smallint", sql: "-32768", wire: "-32768", extreme: null, canon: "CONVERT(varchar(30), t_i16)" },
  { name: "t_i32", int: true, type: "int", sql: "2147483647", wire: "2147483647", extreme: null, canon: "CONVERT(varchar(30), t_i32)" },
  { name: "t_i64", int: true, type: "bigint", sql: "9223372036854775807", wire: "9223372036854775807", extreme: null, canon: "CONVERT(varchar(30), t_i64)" },
  { name: "t_i64min", int: true, type: "bigint", sql: "CAST(-9223372036854775808 AS bigint)", wire: "-9223372036854775808", extreme: null, canon: "CONVERT(varchar(30), t_i64min)" },
  { name: "t_dec", type: "decimal(38,18)", sql: "CAST(12345678901234567890.123456789012345678 AS decimal(38,18))", wire: "12345678901234567890.123456789012345678", extreme: null, canon: "CONVERT(varchar(60), t_dec)" },
  { name: "t_dec2", type: "decimal(10,2)", sql: "1.50", wire: "1.50", extreme: null, canon: "CONVERT(varchar(30), t_dec2)" },
  { name: "t_bool", int: true, type: "bit", sql: "1", wire: "1", extreme: null, canon: "CONVERT(varchar(1), t_bool)" },
  { name: "t_dt2", type: "datetime2(7)", sql: "CAST('2026-10-20T14:30:00.1234567' AS datetime2(7))", wire: "2026-10-20T14:30:00.1234567Z", extreme: null, canon: "CONVERT(varchar(40), t_dt2, 121)" },
  { name: "t_dt20", type: "datetime2(7)", sql: "CAST('2026-10-20T14:30:00' AS datetime2(7))", wire: "2026-10-20T14:30:00Z", extreme: null, canon: "CONVERT(varchar(40), t_dt20, 121)" },
  { name: "t_dto", type: "datetimeoffset(7)", sql: "CAST('2026-10-20 23:30:00.1234567 +02:00' AS datetimeoffset(7))", wire: "2026-10-20T21:30:00.1234567Z", extreme: null, canon: "CONVERT(varchar(40), SWITCHOFFSET(t_dto, '+00:00'), 121)" },
  { name: "t_date", type: "date", sql: "CAST('2026-10-20' AS date)", wire: "2026-10-20", extreme: null, canon: "CONVERT(varchar(10), t_date, 23)" },
  { name: "t_money", type: "money", sql: "1234.56", wire: "1234.5600", extreme: null, canon: "CONVERT(varchar(30), t_money, 2)" },
  { name: "t_moneymax", type: "money", sql: "922337203685477.5807", wire: "922337203685477.5807", extreme: null, canon: "CONVERT(varchar(30), t_moneymax, 2)" },
  { name: "t_guid", type: "uniqueidentifier", sql: "CAST('A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11' AS uniqueidentifier)", wire: "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11", extreme: null, canon: "CONVERT(varchar(36), t_guid)" },
  { name: "t_bin", type: "varbinary(max)", sql: "0x00DE5CFF", wire: "AN5c/w==", extreme: null, canon: "CONVERT(varchar(max), t_bin, 1)" },
  { name: "t_f8", type: "float", sql: "0.1", wire: "0.1", extreme: null, canon: "CONVERT(varchar(32), t_f8, 3)" },
  { name: "t_char", type: "char(5)", sql: "'ab'", wire: "ab   ", extreme: null, canon: "t_char" },
  { name: "t_jsontext", type: "nvarchar(max)", sql: lit('{"a":[1,2,{"b":null}],"n":9007199254740993}'), wire: '{"a":[1,2,{"b":null}],"n":9007199254740993}', extreme: null, canon: "t_jsontext" },
  { name: "t_null", type: "nvarchar(100)", sql: "NULL", wire: null, extreme: null, canon: "t_null" },
];

export function sqlserver(): Db {
  let master: sql.ConnectionPool | undefined;
  let app: sql.ConnectionPool | undefined;
  const need = (): sql.ConnectionPool => {
    if (!app) throw new Error("createSchema has not run");
    return app;
  };
  const run = async (text: string, params: Record<string, [sql.ISqlTypeFactoryWithNoParams | sql.ISqlType, unknown]> = {}): Promise<sql.IRecordSet<Record<string, unknown>>> => {
    const r = need().request();
    for (const [k, [t, v]] of Object.entries(params)) r.input(k, t, v);
    const res = await r.query(text);
    return res.recordset as sql.IRecordSet<Record<string, unknown>>;
  };
  const q1 = async (text: string, params?: Record<string, [sql.ISqlTypeFactoryWithNoParams | sql.ISqlType, unknown]>): Promise<unknown> => {
    const rs = await run(text, params);
    return rs?.[0] ? Object.values(rs[0])[0] : undefined;
  };

  const typed: TypedKit = {
    columns: COLS,
    async insertExtreme(id, team) {
      await run(`INSERT INTO dbo.typed (id, team_id, ${COLS.map((c) => c.name).join(",")}) VALUES (@id, @team, ${COLS.map((c) => c.sql).join(",")})`, {
        id: [sql.UniqueIdentifier, id],
        team: [sql.NVarChar, team],
      });
    },
    async insertNulls(id, team) {
      await run("INSERT INTO dbo.typed (id, team_id) VALUES (@id, @team)", { id: [sql.UniqueIdentifier, id], team: [sql.NVarChar, team] });
    },
    async canon(id) {
      const rs = await run(`SELECT label, ${COLS.map((c) => `${c.canon} AS ${c.name}`).join(", ")} FROM dbo.typed WHERE id = @id`, { id: [sql.UniqueIdentifier, id] });
      const r = rs[0] as Record<string, unknown>;
      const out: Record<string, string | null> = {};
      for (const k of Object.keys(r)) out[k] = r[k] === null ? null : String(r[k]);
      return out;
    },
  };

  const raw = async (table: string, where: string, params: Record<string, [sql.ISqlTypeFactoryWithNoParams | sql.ISqlType, unknown]>): Promise<Map<string, string>> => {
    const rs = await run(
      `SELECT LOWER(CONVERT(varchar(36), id)) AS id, team_id, title, done, notes,
              CONVERT(varchar(40), SWITCHOFFSET(updated_at, '+00:00'), 127) AS updated_at FROM dbo.${table} ${where}`,
      params,
    );
    const m = new Map<string, string>();
    for (const r of rs) {
      const row: RawRow = { id: String(r["id"]), team_id: String(r["team_id"]), title: String(r["title"]), done: r["done"] === true, notes: String(r["notes"]), updated_at: String(r["updated_at"]).replace(/\+00:00$/, "Z") };
      m.set(row.id, lineOfRaw(row));
    }
    return m;
  };

  const position = async (): Promise<number> => Number(await q1(`SELECT ISNULL(MAX(position), 0) FROM since.since_changes WHERE ${NOT_BOOK}`));
  const typeOf = (k: string): sql.ISqlTypeFactoryWithNoParams | sql.ISqlType => (k === "done" ? sql.Bit : sql.NVarChar);

  return {
    kind: "sqlserver",
    keyCol: "id",
    readyLine: "feed polling Change Tracking",
    role: LOGIN,
    newId: () => randomUUID(),
    async createSchema() {
      if (!process.env["MSSQL_PASSWORD"]) throw new Error("set MSSQL_PASSWORD to the password of the SQL Server administrator login (MSSQL_USER, default sa)");
      await guard({
        kind: "sqlserver",
        where: `${host}:${port}`,
        database: NAME,
        async readMarker() {
          const pool = await new sql.ConnectionPool(cfg(MARKER)).connect();
          try {
            const r = await pool.request().query("SELECT TOP 1 run_id FROM dbo.marker");
            return (r.recordset[0]?.run_id as string | undefined) ?? null;
          } finally {
            await pool.close();
          }
        },
      });
      master = await new sql.ConnectionPool(cfg("master")).connect();
      await master.request().batch(`
        IF DB_ID('${NAME}') IS NOT NULL BEGIN ALTER DATABASE ${NAME} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${NAME}; END;
        CREATE DATABASE ${NAME};
        IF SUSER_ID('${LOGIN}') IS NULL CREATE LOGIN ${LOGIN} WITH PASSWORD = '${LOGIN_PW}', CHECK_POLICY = OFF;`);
      app = await new sql.ConnectionPool(cfg(NAME)).connect();
      await app.request().batch(`CREATE USER ${LOGIN} FOR LOGIN ${LOGIN};`);
      for (const t of ["tasks", "tasks_client", "tasks_once"]) await app.request().batch(DDL(t));
      await app.request().batch(`
        CREATE TABLE dbo.typed (
          id uniqueidentifier NOT NULL CONSTRAINT pk_typed PRIMARY KEY DEFAULT NEWID(),
          team_id nvarchar(100) NOT NULL,
          label nvarchar(100) NOT NULL CONSTRAINT df_typed_label DEFAULT N'',
          ${COLS.map((c) => `${c.name} ${c.type} NULL`).join(",\n          ")}
        );
        CREATE INDEX ix_typed_team ON dbo.typed (team_id);`);
    },
    serverEnv: () => ({
      SYNC_DB_TYPE: "sqlserver",
      SYNC_DB_HOST: host,
      SYNC_DB_PORT: String(port),
      SYNC_DB_NAME: NAME,
      SYNC_DB_USER: LOGIN,
      SYNC_DB_PASSWORD: LOGIN_PW,
      SYNC_DB_TLS: encrypt ? "true" : "false",
    }),
    configExtra: () => ({}),
    async applySetup(script) {
      // The script is batches separated by GO lines, as sqlcmd runs it.
      for (const batch of script.split(/^GO\s*$/m)) if (batch.trim()) await need().request().batch(batch);
    },
    async insert(table, rows: Task[]) {
      for (const t of rows) {
        await run(`INSERT INTO dbo.${table} (id, team_id, title, done, notes, updated_at) VALUES (@id, @team, @title, @done, @notes, CAST(@ts AS datetimeoffset(6)))`, {
          id: [sql.UniqueIdentifier, t.id],
          team: [sql.NVarChar, t.team_id],
          title: [sql.NVarChar, t.title],
          done: [sql.Bit, t.done],
          notes: [sql.NVarChar, t.notes],
          ts: [sql.VarChar, t.updated_at],
        });
      }
    },
    async bulkInsert(table, team, n, label) {
      await run(
        `INSERT INTO dbo.${table} (team_id, title)
         SELECT @team, @label + N' ' + CAST(k AS nvarchar(10)) FROM
           (SELECT TOP (@n) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS k FROM sys.all_objects a CROSS JOIN sys.all_objects b) x`,
        { team: [sql.NVarChar, team], label: [sql.NVarChar, label], n: [sql.Int, n] },
      );
    },
    async update(table, id, patch) {
      const keys = Object.keys(patch);
      const set = keys.map((k) => (k === "updated_at" ? "updated_at = CAST(@updated_at AS datetimeoffset(6))" : `${k} = @${k}`));
      const params: Record<string, [sql.ISqlTypeFactoryWithNoParams | sql.ISqlType, unknown]> = { id: [sql.UniqueIdentifier, id] };
      for (const k of keys) params[k] = [k === "updated_at" ? sql.VarChar : typeOf(k), (patch as Record<string, unknown>)[k]];
      await run(`UPDATE dbo.${table} SET ${set.join(", ")} WHERE id = @id`, params);
    },
    async remove(table, id) {
      await run(`DELETE FROM dbo.${table} WHERE id = @id`, { id: [sql.UniqueIdentifier, id] });
    },
    snapshot: (table, team) => raw(table, team ? "WHERE team_id = @team" : "", team ? { team: [sql.NVarChar, team] } : {}),
    position,
    async waitFeed(before, n) {
      await waitFor(`feed to record ${n} change(s) past position ${before}`, async () => {
        const r = await q1(
          `SELECT CASE WHEN (SELECT COUNT(*) FROM since.since_changes WHERE ${NOT_BOOK} AND position > ${before}) >= ${n}
             AND ISNULL((SELECT CAST(JSON_VALUE(data, '$.n') AS bigint) FROM since.since_changes WHERE source_table = ${BOOK} AND doc_id = ${bin("applied_through")}), 0)
                 >= ISNULL((SELECT MAX(position) FROM since.since_changes WHERE ${NOT_BOOK}), 0) THEN 1 ELSE 0 END`,
        );
        return Number(r) === 1;
      });
    },
    async ageDeleted(id) {
      const like = `CONVERT(varchar(1000), doc_id) LIKE '%${id}%'`;
      await run(`UPDATE since.since_changes SET changed_at = DATEADD(day, -100, SYSUTCDATETIME()) WHERE source_table = ${bin("tasks")} AND deleted = 1 AND ${like}`);
      return String(await q1(`SELECT COUNT(*) FROM since.since_changes WHERE source_table = ${bin("tasks")} AND deleted = 1 AND changed_at < DATEADD(day, -99, SYSUTCDATETIME())`));
    },
    async purgeHorizon() {
      return Number(await q1(`SELECT CAST(JSON_VALUE(data, '$.n') AS bigint) FROM since.since_changes WHERE source_table = ${BOOK} AND doc_id = ${bin("purge_horizon")}`));
    },
    typed,
    async cleanup() {
      await app?.close();
      await master?.close();
    },
  };
}
