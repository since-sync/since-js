#!/usr/bin/env bash
# Runs the end-to-end suite against Postgres, MongoDB and SQL Server, each in
# a container. Needs Docker and Node; no database tools on the host. See
# e2e/README.md. Environment:
#   SINCE_SRC      the server checkout (default ../since, beside this repository)
#   SINCE_BIN      a server binary to use instead of building one
#   E2E_WAIT       seconds to wait for each database (default 240)
#   E2E_DOWN=1     remove the containers and their data afterwards
set -u
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
COMPOSE_FILE="$ROOT/e2e/compose.yaml"
DC="docker compose -f $COMPOSE_FILE"
WAIT="${E2E_WAIT:-240}"
export MSSQL_PASSWORD="${MSSQL_PASSWORD:-Since!Dev2026pw}"

say() { printf '%s\n' "$*"; }
die() { say "e2e:all: $*" >&2; exit 2; }

command -v docker >/dev/null 2>&1 || die "docker is not installed or not on the PATH"
docker info >/dev/null 2>&1 || die "the Docker daemon is not running (start Docker Desktop or the docker service)"

# ---- the server binary ------------------------------------------------------
if [ -z "${SINCE_BIN:-}" ]; then
  SRC="${SINCE_SRC:-../since}"
  [ -f "$SRC/go.mod" ] || die "no server checkout at $SRC (set SINCE_SRC to the path of the since repository, or SINCE_BIN to a built binary)"
  SRC="$(cd "$SRC" && pwd)"
  case "$(uname -s)" in Darwin) GOOS=darwin ;; *) GOOS=linux ;; esac
  case "$(uname -m)" in arm64|aarch64) GOARCH=arm64 ;; *) GOARCH=amd64 ;; esac
  mkdir -p "$ROOT/e2e/.bin"
  say "building the server from $SRC for $GOOS/$GOARCH in a golang container"
  # No cgo, so the binary needs no C toolchain; the server then runs without its local journal copy.
  docker run --rm -v "$SRC":/src:ro -v "$ROOT/e2e/.bin":/out -v since-e2e-gomod:/go/pkg/mod -w /src \
    -e CGO_ENABLED=0 -e GOOS="$GOOS" -e GOARCH="$GOARCH" golang:1.24 go build -o /out/since ./cmd/since \
    || die "the server did not build (see the messages above)"
  export SINCE_BIN="$ROOT/e2e/.bin/since"
fi

# ---- the databases ----------------------------------------------------------
say "starting the databases"
$DC up -d postgres mongo mssql || die "docker compose could not start the databases"

wait_for() { # service, label
  local svc="$1" label="$2" end=$((SECONDS + WAIT)) id st
  while :; do
    id="$($DC ps -q "$svc" 2>/dev/null)"
    st="$([ -n "$id" ] && docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id" 2>/dev/null)"
    [ "$st" = healthy ] && { say "  $label is ready"; return 0; }
    if [ "$st" = exited ] || [ "$st" = dead ]; then
      say "  $label stopped. Last log lines:" >&2; $DC logs --tail 15 "$svc" >&2; return 1
    fi
    if [ "$SECONDS" -ge "$end" ]; then
      say "  $label was not healthy after ${WAIT}s (state: ${st:-unknown}). Last log lines:" >&2; $DC logs --tail 15 "$svc" >&2; return 1
    fi
    sleep 3
  done
}

declare -A ready
for p in "postgres:Postgres" "mongo:MongoDB" "mssql:SQL Server"; do
  ready[${p%%:*}]=0
  wait_for "${p%%:*}" "${p#*:}" && ready[${p%%:*}]=1
done

# ---- the runs ---------------------------------------------------------------
run_one() { # E2E_DB value, service
  local db="$1" svc="$2"
  if [ "${ready[$svc]}" != 1 ]; then say "$db: NOT RUN (the database did not start)"; return 1; fi
  case "$db" in
    postgres)
      export E2E_PSQL="$DC exec -T -e PGUSER=postgres postgres psql"
      export PGHOST=localhost PGPORT=5432 PGUSER=postgres PGPASSWORD=postgres ;;
    mongodb)
      export MONGOSH="$DC exec -T mongo mongosh"
      export MONGOSH_URI="mongodb://localhost:27017/?replicaSet=rs0"
      export MONGO_URI="mongodb://localhost:27017/?replicaSet=rs0" MONGO_HOST=localhost MONGO_PORT=27017 ;;
    sqlserver)
      export MSSQL_HOST=localhost MSSQL_PORT=1433 MSSQL_USER=sa ;;
  esac
  local log="$ROOT/e2e/.bin/$db.log"
  E2E_DB="$db" npm run e2e >"$log" 2>&1
  local rc=$?
  local sum; sum="$(grep -E 'steps passed' "$log" | tail -1)"
  if [ $rc -eq 0 ]; then say "$db: PASS ${sum#*: }"; else say "$db: FAIL ${sum:-(no summary)} (log: $log)"; fi
  return $rc
}

fail=0
mkdir -p "$ROOT/e2e/.bin"
run_one postgres postgres || fail=1
run_one mongodb mongo || fail=1
run_one sqlserver mssql || fail=1

[ "${E2E_DOWN:-}" = 1 ] && $DC down -v >/dev/null 2>&1
exit $fail
