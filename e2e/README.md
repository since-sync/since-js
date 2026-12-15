# End-to-end test

The TypeScript client core against a real `since serve` and a real database.
The scenario steps are in `run.ts`, written once. Everything that depends on
the database sits behind the `Db` interface in `db/db.ts`, with one
implementation each: `db/postgres.ts`, `db/sqlserver.ts`, `db/mongodb.ts`.

    E2E_DB=postgres|sqlserver|mongodb E2E_ALLOW_DROP=1 npm run e2e   # your own database, default postgres

`npm run e2e` alone refuses to run: it drops and recreates a database, so you
must say with `E2E_ALLOW_DROP=1` that the database it reaches is yours to lose.
It prints the host and database first. To use databases made for the suite,
and nothing else, run `npm run e2e:all` (see "All three databases with Docker").

## Settings (environment variables)

| Variable | Used by | Default | Meaning |
| --- | --- | --- | --- |
| `E2E_DB` | all | `postgres` | Which database. |
| `E2E_ALLOW_DROP` | all | none | Must be `1` when you point the suite at your own database. `e2e:all` does not use it. |
| `E2E_RUN_ID` | all | none | Set by `e2e:all`: the id the suite must find in the database's `since_e2e_marker`. Do not set it by hand. |
| `SINCE_BIN` | all | `/tmp/since` | The server binary (build it from the server repository). |
| `E2E_HOST` | all | SQLite | `memory` uses the in-memory hooks host (the typed-value steps need SQLite). |
| `E2E_STEPS` | all | all | Comma list of step numbers to run, for debugging. |
| `E2E_TRACE` | all | off | Print every request and server log line. |
| `PGHOST` `PGPORT` `PGUSER` `PGPASSWORD` | postgres | `127.0.0.1` `54331` `postgres` `postgres` | A superuser. `wal_level=logical` must be on. |
| `E2E_PSQL` | postgres | `psql` | The command that runs psql, for one inside a container. Plain words, or a JSON array of words when a path has spaces. |
| `MSSQL_HOST` `MSSQL_PORT` `MSSQL_USER` | sqlserver | `127.0.0.1` `14331` `sa` | The administrator login. |
| `MSSQL_PASSWORD` | sqlserver | none (required) | Its password. |
| `MSSQL_ENCRYPT` | sqlserver | `false` | `true` to use TLS. |
| `MONGO_URI` | mongodb | `mongodb://127.0.0.1:27031/?replicaSet=rs0` | A replica set (7.0 or later). |
| `MONGO_HOST` `MONGO_PORT` | mongodb | `127.0.0.1` `27031` | What the server binary connects to. |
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

**The server source.** The run builds the server from the `since` repository.
It looks in `../since`, the folder beside this repository. If yours is
somewhere else, set `SINCE_SRC=/path/to/since` (the folder that holds
`go.mod`); when the folder is missing, the run prints the folders it tried and
this variable name. Or set `SINCE_BIN` to a server binary you built.

**Requirements.** Docker (Docker Desktop on a Mac or Windows, or the Docker
engine with the Compose plugin on Linux) and Node 22 with `npm ci` done. No
database tools, Go or C compiler are needed on the machine: the server is built
in a Go container and every database command runs in a container. The script
needs no bash, so the Mac's old bash 3.2 does not matter. If
`docker-credential-desktop` is not on the PATH and Docker Desktop is in
`/Applications`, the run adds Docker Desktop's tool folder to the PATH for
itself.

    npm run e2e:all

It prints the Docker and Compose versions, the free disk space and the ports
it will use, stops at once if one is taken, builds the server in a Go container
for the host's own operating system (without cgo, so the server runs without
its optional local journal copy), starts `e2e/compose.yaml` (Postgres 16 with
logical replication, a one-node MongoDB 7 replica set, SQL Server 2022), waits
up to `E2E_WAIT` seconds (default 240) for each to be healthy, runs
`E2E_DB=postgres`, `mongodb` and `sqlserver` in turn, prints one line per
database, and exits non-zero if any failed or could not start. Each run's full
output is in `e2e/.bin/<db>.log`.

**Ports on the host.** The databases are published only on `127.0.0.1`, and not
on the standard ports, so a database already running on your machine (for
example MongoDB on 27017) is never reached.

| Database | Default host port | Change it with |
| --- | --- | --- |
| Postgres | 54331 | `E2E_PG_PORT` |
| MongoDB | 27031 | `E2E_MONGO_PORT` |
| SQL Server | 14331 | `E2E_MSSQL_PORT` |

For example `E2E_MONGO_PORT=27555 npm run e2e:all`. The SQL Server password
for the container is `MSSQL_PASSWORD` (default `Since!Dev2026pw`).

**Safety.** The suite drops and recreates a database named `since_e2e_ts`.
Before it does, it checks that the database it is talking to is the suite's
own. `e2e:all` makes a random run id, and after the containers are healthy it
stores that id in each database as a marker (a database `since_e2e_marker`
with one row, or on MongoDB one document). The suite reads the marker through
its own connection and stops, dropping nothing, unless it holds this run's id.
With your own database there is no marker, so you must set `E2E_ALLOW_DROP=1`,
and the suite prints the host and database it will drop.

**What it needs.** These are estimates, not measured. Disk: about 7 GB free
for the images (SQL Server about 3 GB, MongoDB 1 GB, Postgres 0.5 GB, the Go
build image 1.2 GB) plus the data volumes and a Go module cache of a few hundred
MB. Memory: give Docker Desktop at least 6 GB; SQL Server alone needs 2 GB and
all three run together. SQL Server has no arm64 image: the compose file asks
for `linux/amd64`. On Apple chips turn on "Use Rosetta for x86_64/amd64
emulation" in Docker Desktop, and allow a few minutes for it to start.

**How long.** Measured once on an Apple M5 with 8 GB of memory given to
Docker and the images already pulled: 4 minutes for everything. The server
built in 15 seconds, the three databases were healthy in 16 seconds, and the
suites took 78 seconds on PostgreSQL, 60 on MongoDB and 68 on SQL Server. The
first run is longer: it downloads the images and the Go modules.

**Which server.** The suite builds the server from `SINCE_SRC`. Until the
server's beta is merged to `main`, that checkout must be on the branch
`feature/sqlserver`.

**What it leaves behind.** `e2e/.bin/` (the server binary and the three logs,
ignored by git), three running containers (project `since-e2e`, whatever
`COMPOSE_PROJECT_NAME` says; `E2E_PROJECT` changes it) with their
data volumes, the images, and a Docker volume `since-e2e-gomod` (the Go module
cache). `E2E_DOWN=1` removes the containers and their data at the end. To
remove everything by hand:

    docker compose -p since-e2e -f e2e/compose.yaml down -v
    docker volume rm since-e2e-gomod
    rm -rf e2e/.bin
    docker rmi postgres:16 mongo:7 mcr.microsoft.com/mssql/server:2022-latest golang:1.24
