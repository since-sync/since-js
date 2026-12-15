# End-to-end test

The TypeScript client core against a real `since serve` and a real database.
The scenario steps are in `run.ts`, written once. Everything that depends on
the database sits behind the `Db` interface in `db/db.ts`, with one
implementation each: `db/postgres.ts`, `db/sqlserver.ts`, `db/mongodb.ts`.

    E2E_DB=postgres|sqlserver|mongodb npm run e2e        # default postgres

## Settings (environment variables)

| Variable | Used by | Default | Meaning |
| --- | --- | --- | --- |
| `E2E_DB` | all | `postgres` | Which database. |
| `SINCE_BIN` | all | `/tmp/since` | The server binary (build it from the server repository). |
| `E2E_HOST` | all | SQLite | `memory` uses the in-memory hooks host (the typed-value steps need SQLite). |
| `E2E_STEPS` | all | all | Comma list of step numbers to run, for debugging. |
| `E2E_TRACE` | all | off | Print every request and server log line. |
| `PGHOST` `PGPORT` `PGUSER` `PGPASSWORD` | postgres | `localhost` `5432` `postgres` `postgres` | A superuser. `wal_level=logical` must be on. |
| `E2E_PSQL` | postgres | `psql` | The command that runs psql, for one inside a container. |
| `MSSQL_HOST` `MSSQL_PORT` `MSSQL_USER` | sqlserver | `localhost` `1433` `sa` | The administrator login. |
| `MSSQL_PASSWORD` | sqlserver | none (required) | Its password. |
| `MSSQL_ENCRYPT` | sqlserver | `false` | `true` to use TLS. |
| `MONGO_URI` | mongodb | `mongodb://127.0.0.1:27017/?replicaSet=rs0` | A replica set (7.0 or later). |
| `MONGO_HOST` `MONGO_PORT` | mongodb | `127.0.0.1` `27017` | What the server binary connects to. |
| `MONGOSH` `MONGOSH_URI` | mongodb | `mongosh`, `MONGO_URI` | The mongosh command that applies the `since setup` script. |

The run creates the database `since_e2e_ts` (dropping an older one), a
database login for the server (`since` on Postgres and MongoDB, `since_e2e`
on SQL Server), and four synced tables: `tasks` (conflict rule `latest`),
`tasks_client` (`client`), `tasks_once` (`create-only`) and `typed` (one
column per value type the database has).

## Steps

1 first sync; 2 database insert, update and delete reach the device; 3 device
insert and update reach the database; 4 two devices; 5 offline edits, then
reconnect; 6 to 8 the three conflict rules; 9 scopes with two tokens; 10
rejected rows (event and `since_rejected`); 11 refused tokens and recovery;
12 value types round trip (device value against the documented wire form, and
what a device write puts back in the database); 13 integers stored as SQLite
integers; 14 device restart mid first sync; 15 purge horizon; 16 a 3,000 row
first sync with the server restarted half way; 17 purge again after server
restarts. Every step ends in an exact comparison of device rows with database rows.

## Known per-database rules

The steps assert these documented behaviours rather than fail on them.

- **MongoDB nested numbers.** int32 and int64 are one wire type, so numbers inside a document or array that a device writes come back as int64; step 12 compares a device copy of those by value. Values that only travelled from the server to the device are compared byte for byte.
- **SQL Server money.** A `money` value arrives in the database's own form with four decimals (`1234.5600`), not as Postgres prints it (`$1,234.56`).
- **Whole doubles on the device.** The server writes a whole `double` as `5`, the same as an integer, so the device stores it as INTEGER; the text reads back the same.
- **Integers beyond 2^53.** They are stored exactly as SQLite INTEGER (up to 64 bits). Read them with `safeIntegers()` on better-sqlite3, or `CAST(col AS TEXT)` on expo-sqlite and op-sqlite, which return JavaScript numbers.

## All three databases with Docker

Needs Docker, Node, and a checkout of the server repository (`SINCE_SRC`,
default `../since`). No database tools are needed on the machine: every
database command runs inside a container.

    npm run e2e:all

It builds the server in a Go container for the host's own operating system
(without cgo, so the server runs without its optional local journal copy),
starts `e2e/compose.yaml` (Postgres 16 with logical replication, a one-node
MongoDB 7 replica set, SQL Server 2022), waits up to `E2E_WAIT` seconds
(default 240) for each to be healthy, runs `E2E_DB=postgres`, `mongodb` and
`sqlserver` in turn, prints one line per database, and exits non-zero if any
failed or could not start. Each run's full output is in `e2e/.bin/<db>.log`.
`E2E_DOWN=1` removes the containers afterwards.

SQL Server has no arm64 image: the compose file asks for `linux/amd64`. On
Apple chips turn on "Use Rosetta for x86_64/amd64 emulation" in Docker
Desktop, and allow a few minutes for it to start.
