# @since-sync/client

The offline-first sync client for [Since](https://github.com/since-sync/since), for React Native, Expo
and Node. The SDK owns the network
and, by default, the bookkeeping in your SQLite file: you open the database,
construct the client, and read and write your tables with plain SQL. Saving
pulled rows, noticing your writes, pushing them, conflicts, retries,
scheduling and resync (starting over when the server says the device's
position is no longer usable) are the SDK's.

**How this was built.** Since was designed and directed by one engineer with ten years of building and researching offline sync systems. Most of the code was written by AI agents under that direction. Every decision was made by a human, and every change had to pass the test suites before it was kept (the server repository's [beta notes](https://github.com/since-sync/since/blob/main/docs/beta-notes.md) describe them). Contributions are welcome from people and from AI agents alike, on the same terms: the tests pass, and a named person answers for the change.

The step-by-step [guide](https://since-sync.github.io/since/) and the [client guide](https://github.com/since-sync/since/blob/main/docs/client-guide.md) in the server repository explain how to use it and what to
expect; [`examples/node-demo`](examples/node-demo) is a runnable two-device demo.
Install it with a SQLite driver for your platform:

```sh
npm install @since-sync/client better-sqlite3      # Node
npm install @since-sync/client expo-sqlite         # Expo
npm install @since-sync/client @op-engineering/op-sqlite   # React Native
```

Needs Node 22.6 or later for the Node path. To build from source instead, clone
this repository and run `npm install && npm run build`.

## The SQLite path (the default)

```ts
import { open } from "@op-engineering/op-sqlite";
import NetInfo from "@react-native-community/netinfo";
import { AppState } from "react-native";
import { SinceClient, ReactNativeConnectivity } from "@since-sync/client";

const db = open({ name: "app.db" }); // or the handle your ORM already uses

const since = new SinceClient({
  baseUrl: "https://sync.example.com",
  db, // attach to your open connection
  token: (refresh) => auth.getToken(refresh),
  connectivity: new ReactNativeConnectivity(NetInfo, AppState),
  onEvent(e) {
    if (e.kind === "tables-changed") liveQueries.refresh(e.tables);
    if (e.kind === "rejected" || e.kind === "conflict") ui.showProblem(e.row);
  },
});
await since.ready; // rejects if an existing table cannot be used (see below)

// Read and write with SQL, as always.
await db.execute("UPDATE tasks SET title = ?, updated_at = ? WHERE id = ?", [title, now, id]);
```

- **Open or attach.** Pass `db` (a better-sqlite3 `Database`, an expo-sqlite
  `SQLiteDatabase` or an op-sqlite `DB`) to share the connection your app
  and ORM already use. Or pass `sqlite: { path }` and the SDK opens the file
  itself (on Node with better-sqlite3; elsewhere give `sqlite.open`), turns
  on WAL with a busy timeout, closes it on `stop()`, and hands you the handle
  as `since.db`. Drivers exist for better-sqlite3, expo-sqlite and
  op-sqlite; the Expo example runs on Expo SDK 58.
- **Tables.** One table per synced server table, named as on the server, the
  row key as primary key and one column per key the server sends. Columns
  have no declared type, so every value reads back as it arrived (`1.50`
  stays `1.50`, `true` stays `true`; booleans are stored as 1 and 0, nested
  values as JSON text, numbers a double cannot hold as their text). A
  column the server starts sending later is added; nothing is ever dropped
  or renamed. Rows stored before that column existed read NULL there, and
  `since_missing` notes that the server never sent it, so a push leaves it
  out instead of sending NULL; the note goes once your UPDATE changes the
  value or a pull brings it. A local INSERT works the same way: columns it
  leaves NULL are pushed as absent, so the server's defaults apply. The one
  consequence: an explicit NULL on a brand-new row is not sent. A later
  UPDATE that changes the column sends it; an UPDATE that writes NULL over
  NULL changes nothing the trigger can see, so to send a NULL on purpose,
  set a value first. Keep app-only data in your own tables,
  joined by key.
- **Storage classes.** The server's JSON does not name a column's database
  type, so the SDK goes by the value: `true` and `false` are stored as the
  INTEGERs 1 and 0; a whole number in the 64-bit range (`smallint`,
  `integer`, `bigint`, and a `double precision` that happens to be whole,
  which the server writes as `5`) is an INTEGER, so `typeof(col)` is
  `integer` and `CAST(col AS TEXT)` gives `2147483647`, never
  `2147483647.0`; a number with a fraction or an exponent that a double
  holds exactly is REAL; a number a double cannot hold (a `numeric` with a
  scale such as `1.50`, an integer past 64 bits) is TEXT, digit for digit.
  Integers beyond 2^53 are stored exactly (the SDK binds them as text
  through `CAST(? AS INTEGER)`, so no driver rounds them) and sent back
  with every digit. Reading them is the app's side: better-sqlite3 returns
  a JavaScript number unless you call `.safeIntegers()`, and expo-sqlite
  and op-sqlite always return a number, which rounds past 2^53, so select
  `CAST(col AS TEXT)` for such a column. A file written by an earlier
  version, which stored whole numbers as REAL, is repaired once when it is
  opened.
- **Keys are stored as text.** Key columns hold the server's canonical key
  text, so your plain SQL must match and write keys as text (`WHERE id =
  '42'`, not `WHERE id = 42`); a numeric key you insert as a number is not
  found by the SDK.
- **Your writes are captured.** Triggers record every INSERT and UPDATE in
  `since_changes_local`, whichever tool made it, and the next push sends the
  row as it is then. With op-sqlite (its update hook) and expo-sqlite (pass
  `addDatabaseChangeListener` through `expoSqliteDriver(db, {
  addDatabaseChangeListener })` and open with `enableChangeListener: true`)
  pushes start on their own; with better-sqlite3 call
  `since.notifyChanged()` after writing. A local DELETE is the device
  forgetting the row and is never pushed (a delete for everyone is a soft
  delete column); it cancels an insert not yet pushed.
- **What the SDK keeps.** `since_state` (cursor, staging, resync flag),
  `since_staging`, `since_versions`, `since_marks`, `since_missing`, `since_tables`,
  `since_columns`, `since_meta` (the version of these tables), and `since_rejected`: refused and conflicting edits, with
  your values and the server's row, for the app to show.
- **`tables-changed`** names the tables a pull or a push result wrote, for
  live queries.
- **`tables`** (optional) gives the table order, parents first, and names
  existing tables to adopt at start so writes before the first pull are
  captured. Without it, tables are ordered as they first arrive, with local
  foreign keys moving parents first.

### The one rule about migrations

Your migrations must never change the columns of the synced tables or touch
the `since_` tables; adding indexes on synced tables is fine. Do not let a
migration tool manage `since_` tables (exclude them from its schema diff).
If a copy-and-rename migration drops the SDK's triggers, the SDK puts them
back at the start of the next sync.

### Using an existing table (adopt mode)

If a table of the server's name already exists, the SDK uses it when its
primary key is the row key and its columns can be completed by adding the
missing ones. Its app-only columns (ones the server never sends) stay
local and are never pushed. Otherwise
it refuses, and `since.ready` (or, for a table first seen in a pull, the
sync's `apply-failed` event) carries a message such as:

```
since: cannot use the existing table "tasks": its primary key is (uid) but the row key on the server is (id). Rename or drop it, or change it to match, then start again.
```

It also refuses views, STRICT tables, a key column with a collation other
than BINARY (`COLLATE NOCASE`), `INTEGER PRIMARY KEY` or `AUTOINCREMENT`
keys (keys must be text the app or server makes), CHECK constraints, a NOT
NULL column without a default that the server does not send, and triggers
of your own that rewrite rows of the same table. Generated columns are left
out of apply and capture. `WITHOUT ROWID` tables are fine, and your own
`ON DELETE CASCADE` foreign keys are fine. Server names that start with
`sqlite_` or `since_`, or that differ only in letter case, are refused.

### Sharing the connection

- **Inside your ORM's transaction.** When the SDK writes while your code has
  a transaction open on the shared handle, it uses a SAVEPOINT inside it,
  never BEGIN. Its writes then commit or roll back with yours.
- **A second connection** (a worker, another library) needs WAL mode and a
  `busy_timeout` on both, or writes will fail with "database is locked".
- **Foreign keys.** The SDK defers foreign key checks to the end of each of
  its transactions. Tables the SDK creates have no foreign keys, so a
  pending child of a row the server deleted is pushed and comes back
  rejected. In an adopted table with a local foreign key, such a child is
  moved to `since_rejected` (reason `parent-deleted`) and deleted instead,
  and you get a `rejected` event.

## Your own storage (the hooks)

Without `db` or `sqlite` you give all six hooks yourself, as below. With
them, any hook in `host` overrides the SQLite host's (for example to wrap
`apply`).

### Your three obligations

1. **Save what the SDK hands you.** Implement `load` (return the stored
   cursor and flags) and `apply` (write a batch of pulled changes and the
   cursor in one transaction). The [client guide](https://github.com/since-sync/since/blob/main/docs/client-guide.md#the-four-storage-rules)
   has the four storage rules and a complete example.
2. **Hand over what to send.** Implement `pending` (return rows edited
   locally and not yet pushed) and `settle` (record the server's answer for
   each row). Rows stay in your database until `pending` collects them; you
   never push anything yourself.
3. **Call `notifyChanged()` after you save a local edit.** It returns at
   once and never throws. The push goes out about two seconds later (edits in
   a burst share one push, and an app that writes steadily still pushes at
   least every four seconds). If the device is offline, on a metered network,
   low on battery or in the middle of a sync, the SDK remembers that a push is
   owed and sends it with the next sync: when the network comes back, the app
   returns to the foreground, the next interval check, or the end of the
   running sync. Nothing is lost if the app is killed first: the first sync
   after start always pushes.

Also give a `token` hook (a bearer token; a fresh one when asked to refresh)
and an `event` function, which receives everything that happens.

### Example

```ts
import NetInfo from "@react-native-community/netinfo";
import { AppState } from "react-native";
import { SinceClient, ReactNativeConnectivity } from "@since-sync/client";

const client = new SinceClient({
  baseUrl: "https://sync.example.com",
  connectivity: new ReactNativeConnectivity(NetInfo, AppState),
  host: {
    token: (signal, refresh) => auth.getToken(refresh),
    load: (signal) => db.loadSyncState(),
    apply: (signal, batch) => db.applyBatch(batch),
    pending: (signal, after, max) => db.pendingRows(after, max),
    settle: (signal, outcomes, next) => db.recordOutcomes(outcomes),
    event(e) {
      switch (e.kind) {
        case "connectivity-changed":
          ui.setOnline(e.online);
          break;
        case "progress":
          ui.setProgress(e.page, e.totalPages);
          break;
        case "sync-state":
          ui.setSynced(e.synced);
          break;
        case "rejected":
          ui.showRejected(e.row, e.reason);
          break;
        case "conflict":
          ui.showConflict(e.row);
          break;
        case "auth-failed":
          auth.signIn();
          break;
        case "apply-failed":
        case "error":
          log.warn(e.kind, e.detail, e.error);
          break;
      }
    },
  },
});

// After saving an edit:
await db.saveNote(note);
client.notifyChanged();
```

In a browser use `new BrowserConnectivity()`; in Node or tests use
`new ManualConnectivity()` and call `set({ online })` yourself.

## What the SDK does for you

- Syncs at start, when the network comes back, when the app returns to the
  foreground, after `notifyChanged()`, and every `intervalSeconds` (default
  10) while online and in the foreground. An interval tick is one small check
  request; it pulls only when the server has changes.
- One sync at a time. Anything asked for during a sync runs once after it.
- Waits out server back-off (`Retry-After`) on every trigger, reconnect
  included.
- Skips metered networks and low battery unless you set `syncOnMetered` or
  `syncOnLowBattery` (pass a `battery` function that returns true when low).
- Reports `sync-started`, `sync-finished` and `sync-skipped` (with a reason:
  `offline`, `metered`, `low-battery` or `not-before`) through `event`.
- Readable at any time: `client.synced`, `client.progress` (`{ page,
  totalPages }` during a first sync, else `null`), `client.online` and
  `client.lastError`.

Options: `autoSync` (default true; false means nothing runs until you call
`syncOnce()`), `intervalSeconds`, `debounceMillis` (default 2000),
`syncOnMetered`, `syncOnLowBattery`, `connectivity`, `battery`.

## React Native engine notes

The SDK runs on Hermes (React Native's JavaScript engine) with no polyfills. It uses no `node:` module and no crypto function (random waits use `Math.random`). Where the engine lacks something it falls back: without `CompressionStream` and `DecompressionStream` it sends bodies uncompressed and leaves out `Accept-Encoding`, so the phone's own networking negotiates and decodes; without `TextDecoder` it uses a small UTF-8 decoder; it does not use `URLSearchParams`; and it copes with an `AbortController` that drops the abort reason. Hermes cannot read the source text of JSON numbers, so a number a double cannot hold exactly (a bigint past 2^53, `1.50`) is read as a plain number there.

## Background work

The SDK registers no background task. To sync in the background, call
`client.syncOnce(signal)` from your WorkManager or BGTaskScheduler task, with
an `AbortSignal` that fires at the task's deadline. Call `client.stop()` when
you are done with the client.

## This repository

The client is developed here, apart from the server at [github.com/since-sync/since](https://github.com/since-sync/since). The server's design documents and wire reference live there.

- `src/`: the client core (a port of the server repository's Go client core), the scheduler and the SQLite host with its drivers.
- `conformance/fixtures/`: wire recordings from the Go core; `conformance/SOURCE` names the server commit they came from. The tests replay them against this client, so the two stay identical in behaviour. Re-record them in the server repository and copy them here; a changed fixture is a visible commit.
- `e2e/`: a run against a real server (`SINCE_BIN` points at a built `since` binary; needs Postgres with `wal_level = logical`).
- `examples/node-demo/`: the smallest working program.
- `examples/expo-todo/`: a one-screen Expo app that syncs with expo-sqlite.

Versions: a client release states the protocol version it speaks and the server versions it was tested against.
