// Runs the end-to-end suite against Postgres, MongoDB and SQL Server, each in
// a container. Needs Docker and Node 22; no database tools on the host. See
// e2e/README.md. Start it with `npm run e2e:all`. Environment:
//   SINCE_SRC       the server checkout (default ../since, beside this repository)
//   SINCE_BIN       a server binary to use instead of building one
//   E2E_PG_PORT     host port for Postgres   (default 54331)
//   E2E_MONGO_PORT  host port for MongoDB    (default 27031)
//   E2E_MSSQL_PORT  host port for SQL Server (default 14331)
//   MSSQL_PASSWORD  the SQL Server administrator password (default Since!Dev2026pw)
//   E2E_WAIT        seconds to wait for each database (default 240)
//   E2E_DOWN=1      remove the containers and their data afterwards

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, statfsSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const COMPOSE_FILE = join(ROOT, "e2e", "compose.yaml");
const BIN_DIR = join(ROOT, "e2e", ".bin");
const ENV = process.env;

const say = (s) => console.log(s);
function die(msg) {
  console.error("e2e:all: " + msg);
  process.exit(2);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the settings ------------------------------------------------------------
const HOST = "127.0.0.1";
function portSetting(name, dflt) {
  const v = ENV[name] ?? String(dflt);
  if (!/^\d+$/.test(v) || Number(v) < 1024 || Number(v) > 65535) die(`${name} must be a port number from 1024 to 65535, not ${JSON.stringify(v)}`);
  return Number(v);
}
const PORTS = {
  postgres: portSetting("E2E_PG_PORT", 54331),
  mongo: portSetting("E2E_MONGO_PORT", 27031),
  mssql: portSetting("E2E_MSSQL_PORT", 14331),
};
if (new Set(Object.values(PORTS)).size !== 3) die("E2E_PG_PORT, E2E_MONGO_PORT and E2E_MSSQL_PORT must be three different ports");
const WAIT = Number(ENV.E2E_WAIT ?? 240);
const MSSQL_PASSWORD = ENV.MSSQL_PASSWORD ?? "Since!Dev2026pw";
const RUN_ID = randomBytes(8).toString("hex");

// ---- docker on the PATH ------------------------------------------------------
function onPath(name) {
  for (const dir of (ENV.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch {
      // not in this folder
    }
  }
  return false;
}
function usesDesktopCredStore() {
  try {
    const cfg = JSON.parse(readFileSync(join(ENV.DOCKER_CONFIG ?? join(homedir(), ".docker"), "config.json"), "utf8"));
    return cfg.credsStore === "desktop" || Object.values(cfg.credHelpers ?? {}).includes("desktop");
  } catch {
    return false;
  }
}
const DESKTOP_BIN = "/Applications/Docker.app/Contents/Resources/bin";
if (!onPath("docker-credential-desktop")) {
  if (existsSync(DESKTOP_BIN)) {
    ENV.PATH = `${ENV.PATH ?? ""}${delimiter}${DESKTOP_BIN}`;
    say(`added ${DESKTOP_BIN} to the PATH for this run (docker-credential-desktop was not found)`);
  } else if (usesDesktopCredStore()) {
    say(`e2e:all: docker-credential-desktop is not on the PATH and Docker Desktop was not found in /Applications; image pulls will fail. Fix: open Docker Desktop once, or remove "credsStore" from ~/.docker/config.json.`);
  }
}

function docker(args, opts = {}) {
  return spawnSync("docker", args, { encoding: "utf8", env: ENV, ...opts });
}
function dockerOut(args) {
  const r = docker(args, { stdio: ["ignore", "pipe", "pipe"] });
  return r.status === 0 ? r.stdout.trim() : "";
}

if (!onPath("docker")) die("docker is not installed or not on the PATH");
if (docker(["info"], { stdio: "ignore" }).status !== 0) die("the Docker daemon is not running (start Docker Desktop or the docker service)");
const composeVersion = dockerOut(["compose", "version", "--short"]);
if (!composeVersion) die("'docker compose' (Compose v2) is not available; update Docker Desktop or install the compose plugin");

// The variables compose.yaml reads, and the ones the databases read.
ENV.E2E_PG_PORT = String(PORTS.postgres);
ENV.E2E_MONGO_PORT = String(PORTS.mongo);
ENV.E2E_MSSQL_PORT = String(PORTS.mssql);
ENV.MSSQL_PASSWORD = MSSQL_PASSWORD;
// The project name is given here, not left to the compose file: a
// COMPOSE_PROJECT_NAME set in the shell for something else (the server
// repository's own Docker tests, say) would otherwise rename these containers
// and let the other suite's cleanup remove them.
const PROJECT = process.env.E2E_PROJECT || "since-e2e";
const composeArgs = (...a) => ["compose", "-p", PROJECT, "-f", COMPOSE_FILE, ...a];
const compose = (a, opts) => docker(composeArgs(...a), opts);

// ---- the first lines: versions, disk, ports ------------------------------------
function freeDisk() {
  try {
    const s = statfsSync(ROOT);
    return `${((s.bavail * s.bsize) / 2 ** 30).toFixed(1)} GB free in ${ROOT}`;
  } catch {
    return "unknown";
  }
}
// True when something accepts connections on the port or the port cannot be bound.
function portBusy(port) {
  return new Promise((done) => {
    const sock = net.connect({ port, host: HOST });
    sock.setTimeout(1500);
    sock.once("connect", () => (sock.destroy(), done(true)));
    sock.once("timeout", () => (sock.destroy(), done(false)));
    sock.once("error", () => {
      sock.destroy();
      const srv = net.createServer();
      srv.once("error", () => done(true));
      srv.listen({ port, host: HOST, exclusive: true }, () => srv.close(() => done(false)));
    });
  });
}
// Is the port already published by this suite's own container (a run before this one)?
function ownPort(service, containerPort, hostPort) {
  const out = compose(["port", service, String(containerPort)], { stdio: ["ignore", "pipe", "ignore"] });
  return out.status === 0 && out.stdout.trim().split("\n").some((l) => l.trim().endsWith(":" + hostPort));
}

say("end-to-end run " + RUN_ID);
say("  docker:  " + (dockerOut(["version", "--format", "client {{.Client.Version}}, server {{.Server.Version}}"]) || "version unknown"));
say("  compose: " + composeVersion);
say("  disk:    " + freeDisk());
const plan = [
  ["postgres", "Postgres", 5432, "E2E_PG_PORT"],
  ["mongo", "MongoDB", PORTS.mongo, "E2E_MONGO_PORT"],
  ["mssql", "SQL Server", 1433, "E2E_MSSQL_PORT"],
];
const busy = [];
for (const [svc, label, cport, variable] of plan) {
  const hostPort = PORTS[svc];
  const isBusy = await portBusy(hostPort);
  const ours = isBusy && ownPort(svc, cport, hostPort);
  say(`  port ${hostPort} (${label}, 127.0.0.1 only): ${isBusy ? (ours ? "in use by this suite's own container from an earlier run, will be reused" : "IN USE by something else") : "free"}`);
  if (isBusy && !ours) busy.push(`port ${hostPort} (${label}) is already in use by another program; set ${variable} to a free port and run again`);
}
const others = [];
for (const p of [5432, 27017, 1433]) if (await portBusy(p)) others.push(p);
if (others.length) say(`  also listening on this machine, and not touched by this run: ${others.join(", ")}`);
if (busy.length) die(busy.join("\n"));

// ---- the server binary -------------------------------------------------------
mkdirSync(BIN_DIR, { recursive: true });
let sinceBin = ENV.SINCE_BIN;
if (sinceBin) {
  if (!existsSync(sinceBin)) die(`SINCE_BIN is ${sinceBin}, which does not exist`);
} else {
  const tried = ENV.SINCE_SRC ? [resolve(ENV.SINCE_SRC)] : [resolve(ROOT, "..", "since")];
  const src = tried.find((d) => existsSync(join(d, "go.mod")));
  if (!src) {
    die(
      `no server checkout found. Folders tried:\n${tried.map((d) => "  " + d).join("\n")}\n` +
        `Set SINCE_SRC to the folder of the since server repository (the one that holds go.mod), for example:\n  SINCE_SRC=/path/to/since npm run e2e:all\n` +
        `or set SINCE_BIN to a server binary you built yourself.`,
    );
  }
  const goos = process.platform === "darwin" ? "darwin" : "linux";
  const goarch = process.arch === "arm64" ? "arm64" : "amd64";
  say(`building the server from ${src} for ${goos}/${goarch} in a golang container`);
  // No cgo, so the binary needs no C toolchain; the server then runs without its local journal copy.
  const r = docker(
    ["run", "--rm", "-v", `${src}:/src:ro`, "-v", `${BIN_DIR}:/out`, "-v", "since-e2e-gomod:/go/pkg/mod", "-w", "/src", "-e", "CGO_ENABLED=0", "-e", `GOOS=${goos}`, "-e", `GOARCH=${goarch}`, "golang:1.24", "go", "build", "-buildvcs=false", "-o", "/out/since", "./cmd/since"],
    { stdio: "inherit" },
  );
  if (r.status !== 0) die("the server did not build (see the messages above)");
  sinceBin = join(BIN_DIR, "since");
}

// ---- compile the suite once --------------------------------------------------
{
  const tsc = join(ROOT, "node_modules", "typescript", "bin", "tsc");
  if (!existsSync(tsc)) die("the project's packages are not installed; run npm ci first");
  const r = spawnSync(process.execPath, [tsc, "-p", join(ROOT, "e2e", "tsconfig.json")], { cwd: ROOT, stdio: "inherit" });
  if (r.status !== 0) die("the suite did not compile (see the messages above)");
}

// ---- the databases -----------------------------------------------------------
say("starting the databases");
if (compose(["up", "-d", "postgres", "mongo", "mssql"], { stdio: "inherit" }).status !== 0) die("docker compose could not start the databases");

async function waitFor(svc, label) {
  const end = Date.now() + WAIT * 1000;
  for (;;) {
    const id = dockerOut(composeArgs("ps", "-q", svc));
    const st = id ? dockerOut(["inspect", "-f", "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}", id]) : "";
    if (st === "healthy") {
      say(`  ${label} is ready`);
      return true;
    }
    const dead = st === "exited" || st === "dead";
    if (dead || Date.now() >= end) {
      console.error(dead ? `  ${label} stopped. Last log lines:` : `  ${label} was not healthy after ${WAIT}s (state: ${st || "unknown"}). Last log lines:`);
      compose(["logs", "--tail", "15", svc], { stdio: ["ignore", process.stderr, process.stderr] });
      return false;
    }
    await sleep(3000);
  }
}

// One marker per database, holding this run's id. The suite reads it back
// through its own connection and refuses to drop anything without it.
function exec(svc, args) {
  const r = compose(["exec", "-T", svc, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || "exec failed").trim().split("\n").slice(-4).join(" | "));
}
function checkMapping(svc, containerPort) {
  const want = `${HOST}:${PORTS[svc]}`;
  const got = dockerOut(composeArgs("port", svc, String(containerPort)));
  if (got !== want) throw new Error(`the container publishes ${got || "no port"}, expected ${want}`);
}
const MARK = {
  postgres() {
    checkMapping("postgres", 5432);
    const psql = (db, sql) => exec("postgres", ["psql", "-U", "postgres", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-d", db, "-c", sql]);
    psql("postgres", "drop database if exists since_e2e_marker with (force)");
    psql("postgres", "create database since_e2e_marker");
    psql("since_e2e_marker", `create table marker (run_id text not null); insert into marker values ('${RUN_ID}')`);
  },
  mongo() {
    checkMapping("mongo", PORTS.mongo);
    exec("mongo", ["mongosh", "--quiet", "--port", String(PORTS.mongo), "--eval", `db.getSiblingDB('since_e2e_marker').marker.replaceOne({_id: 'run'}, {_id: 'run', run_id: '${RUN_ID}'}, {upsert: true})`]);
  },
  mssql() {
    checkMapping("mssql", 1433);
    const sqlcmd = (sql) => exec("mssql", ["sh", "-c", '/opt/mssql-tools18/bin/sqlcmd -C -S localhost -U sa -P "$MSSQL_SA_PASSWORD" -b -Q "$1"', "sh", sql]);
    sqlcmd("IF DB_ID('since_e2e_marker') IS NOT NULL BEGIN ALTER DATABASE since_e2e_marker SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE since_e2e_marker; END; CREATE DATABASE since_e2e_marker;");
    sqlcmd(`USE since_e2e_marker; CREATE TABLE dbo.marker (run_id nvarchar(64) NOT NULL); INSERT INTO dbo.marker VALUES (N'${RUN_ID}');`);
  },
};

const ready = {};
for (const [svc, label] of plan) {
  ready[svc] = false;
  if (!(await waitFor(svc, label))) continue;
  try {
    MARK[svc]();
    ready[svc] = true;
  } catch (e) {
    console.error(`  ${label}: could not set up the safety marker (${e.message})`);
  }
}

// ---- the runs ----------------------------------------------------------------
function envFor(db) {
  const e = { ...ENV, E2E_DB: db, E2E_RUN_ID: RUN_ID, SINCE_BIN: sinceBin };
  delete e.E2E_ALLOW_DROP; // the Docker path is guarded by the marker, never by this switch
  const withTail = (...tail) => JSON.stringify(["docker", ...composeArgs("exec", "-T"), ...tail]);
  if (db === "postgres") {
    Object.assign(e, {
      E2E_PSQL: withTail("-e", "PGUSER=postgres", "postgres", "psql"),
      PGHOST: HOST,
      PGPORT: String(PORTS.postgres),
      PGUSER: "postgres",
      PGPASSWORD: "postgres",
    });
  } else if (db === "mongodb") {
    const uri = `mongodb://${HOST}:${PORTS.mongo}/?replicaSet=rs0`;
    Object.assign(e, { MONGOSH: withTail("mongo", "mongosh"), MONGOSH_URI: uri, MONGO_URI: uri, MONGO_HOST: HOST, MONGO_PORT: String(PORTS.mongo) });
  } else {
    Object.assign(e, { MSSQL_HOST: HOST, MSSQL_PORT: String(PORTS.mssql), MSSQL_USER: "sa", MSSQL_PASSWORD });
  }
  return e;
}

function runOne(db, svc) {
  return new Promise((done) => {
    if (!ready[svc]) {
      say(`${db}: NOT RUN (the database did not start, or its safety marker could not be set)`);
      return done(false);
    }
    const log = join(BIN_DIR, `${db}.log`);
    const fd = openSync(log, "w");
    const child = spawn(process.execPath, [join(ROOT, "build-test", "e2e", "run.js")], { cwd: ROOT, env: envFor(db), stdio: ["ignore", fd, fd] });
    child.on("close", (code) => {
      closeSync(fd);
      const lines = readFileSync(log, "utf8").split("\n").filter((l) => /steps passed/.test(l));
      const sum = (lines[lines.length - 1] ?? "").replace(/^[^:]*:\s*/, "");
      say(code === 0 ? `${db}: PASS ${sum}` : `${db}: FAIL ${sum || "(no summary)"} (log: ${log})`);
      done(code === 0);
    });
  });
}

let fail = false;
for (const [db, svc] of [["postgres", "postgres"], ["mongodb", "mongo"], ["sqlserver", "mssql"]]) if (!(await runOne(db, svc))) fail = true;

if (ENV.E2E_DOWN === "1") {
  compose(["down", "-v"], { stdio: "ignore" });
  say("removed the containers and their data (E2E_DOWN=1)");
} else {
  say("the containers are still running; remove them and their data with: docker compose -p ${PROJECT} -f e2e/compose.yaml down -v");
}
process.exit(fail ? 1 : 0);
