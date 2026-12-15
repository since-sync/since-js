// The safety check that runs before the suite drops anything.
//
// The suite drops and recreates a database named since_e2e_ts. It must never
// do that to a database that is not its own. Two ways to prove it is its own:
//
//   Docker (npm run e2e:all): all.mjs starts the databases, creates a marker
//   in each (a database or collection named since_e2e_marker that holds a
//   random run id) and passes the same id in E2E_RUN_ID. The suite reads the
//   marker through the very connection it will use and stops unless it holds
//   this run's id.
//
//   Your own database (E2E_DB set by hand, no E2E_RUN_ID): there is no
//   marker, so you must say so with E2E_ALLOW_DROP=1. The suite prints which
//   host and database it will drop and recreate.

export const MARKER = "since_e2e_marker";

// Default host ports of the suite's own databases. They are deliberately not
// the standard ports, so a database that is already running on the machine
// is not reached by accident.
export const DEFAULT_PORTS = { postgres: "54331", mongodb: "27031", sqlserver: "14331" } as const;
export const DEFAULT_HOST = "127.0.0.1";

export interface GuardTarget {
  kind: string;
  // Where the connection goes, for the message: "127.0.0.1:54331".
  where: string;
  // The database that will be dropped and recreated.
  database: string;
  // The run id stored in the marker this connection can see, or null if there is none.
  readMarker: () => Promise<string | null>;
}

export async function guard(t: GuardTarget): Promise<void> {
  const runId = process.env["E2E_RUN_ID"];
  if (runId) {
    let found: string | null = null;
    try {
      found = await t.readMarker();
    } catch {
      found = null;
    }
    if (found !== runId) {
      throw new Error(
        `refusing to run: the ${t.kind} database at ${t.where} does not carry this run's marker ` +
          `(${MARKER}, run id ${runId}; found ${found === null ? "no marker" : JSON.stringify(found)}). ` +
          `It may be some other database that happens to listen on that port, so nothing was dropped. ` +
          `Change the port (E2E_PG_PORT, E2E_MONGO_PORT or E2E_MSSQL_PORT) and run again.`,
      );
    }
    console.log(`guard: ${t.kind} at ${t.where} carries this run's marker; it will drop and recreate ${t.database}`);
    return;
  }
  if (process.env["E2E_ALLOW_DROP"] !== "1") {
    throw new Error(
      `refusing to run: this would drop and recreate the database ${t.database} on ${t.kind} at ${t.where}. ` +
        `If that is a database you own and want to lose, run again with E2E_ALLOW_DROP=1. ` +
        `To use the suite's own Docker databases instead, run npm run e2e:all.`,
    );
  }
  console.log(`guard: E2E_ALLOW_DROP=1, so the database ${t.database} on ${t.kind} at ${t.where} will be dropped and recreated`);
}

// A command from an environment variable (E2E_PSQL, MONGOSH): a JSON array of
// words, which survives spaces in paths, or plain words split on spaces.
export function splitCmd(value: string): string[] {
  const v = value.trim();
  if (v.startsWith("[")) return JSON.parse(v) as string[];
  return v.split(/\s+/).filter(Boolean);
}
