#!/usr/bin/env bash
# Applies supabase/migrations and runs the RLS assertion suite in tests/db.
#
# Two modes:
#   1. Default: a throwaway local PostgreSQL cluster (needs initdb/pg_ctl) with
#      a minimal Supabase auth stub (tests/db/00_supabase_stub.sql).
#   2. SUPABASE_PG_URL=postgres://...: a DISPOSABLE Supabase Postgres (e.g. a
#      fresh supabase/postgres Docker container), which provides the real
#      auth schema, roles and auth.uid().
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

run_suite() {
  local -a psql_cmd=("$@")
  for f in "${ROOT}"/supabase/migrations/*.sql; do
    echo "applying $(basename "$f")"
    "${psql_cmd[@]}" -f "$f"
  done
  "${psql_cmd[@]}" -f "${ROOT}/tests/db/10_rls_test.sql"
}

if [[ -n "${SUPABASE_PG_URL:-}" ]]; then
  # The target database MUST be disposable: migrations and fixtures are
  # applied directly (e.g. a fresh `docker run supabase/postgres` container).
  run_suite psql "${SUPABASE_PG_URL}" -o /dev/null -v ON_ERROR_STOP=1 -q
  exit 0
fi

PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
if [[ -z "${PG_BIN}" || ! -x "${PG_BIN}/initdb" ]]; then
  echo "PostgreSQL server binaries not found; set PG_BIN or SUPABASE_PG_URL." >&2
  exit 1
fi

WORK="$(mktemp -d)"
PORT="${PGTEST_PORT:-55432}"
RUN_AS=()
if [[ "$(id -u)" == "0" ]]; then
  # initdb refuses to run as root.
  chown -R postgres "${WORK}" 2>/dev/null || { echo "Run as a non-root user or create a 'postgres' user." >&2; exit 1; }
  RUN_AS=(runuser -u postgres --)
fi

cleanup() { "${RUN_AS[@]}" "${PG_BIN}/pg_ctl" -D "${WORK}/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "${WORK}"; }
trap cleanup EXIT

"${RUN_AS[@]}" "${PG_BIN}/initdb" -D "${WORK}/data" -U postgres --auth=trust >/dev/null
"${RUN_AS[@]}" "${PG_BIN}/pg_ctl" -D "${WORK}/data" -o "-p ${PORT} -k ${WORK} -c listen_addresses=''" -l "${WORK}/log" -w start >/dev/null

PSQL=(psql -o /dev/null -h "${WORK}" -p "${PORT}" -U postgres -d postgres -v ON_ERROR_STOP=1 -q)
"${PSQL[@]}" -f "${ROOT}/tests/db/00_supabase_stub.sql"
run_suite "${PSQL[@]}"
