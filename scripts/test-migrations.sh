#!/usr/bin/env bash
# Applies supabase/migrations, runs the SQL RLS assertion suite (tests/db),
# then the Postgres integration suite (worker queue, leases, recovery, events,
# rate limiting) against a clean database.
#
# Two modes:
#   1. Default: a throwaway local PostgreSQL cluster (needs initdb/pg_ctl) with
#      a minimal Supabase auth stub (tests/db/00_supabase_stub.sql).
#   2. SUPABASE_PG_URL=postgres://...: a DISPOSABLE Supabase Postgres (e.g. a
#      fresh supabase/postgres Docker container), which provides the real
#      auth schema, roles and auth.uid(). Data is written and truncated.
#
# SKIP_INTEGRATION=1 runs only the SQL suite.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

apply_migrations() {
  local -a psql_cmd=("$@")
  for f in "${ROOT}"/supabase/migrations/*.sql; do
    echo "applying $(basename "$f")"
    "${psql_cmd[@]}" -f "$f"
  done
}

run_integration() {
  if [[ "${SKIP_INTEGRATION:-}" == "1" ]]; then return 0; fi
  echo "running integration tests"
  (cd "${ROOT}" && FORGE_TEST_DATABASE_URL="$1" pnpm exec vitest run --config vitest.integration.config.ts)
}

if [[ -n "${SUPABASE_PG_URL:-}" ]]; then
  # The target database MUST be disposable.
  PSQL=(psql "${SUPABASE_PG_URL}" -o /dev/null -v ON_ERROR_STOP=1 -q)
  apply_migrations "${PSQL[@]}"
  "${PSQL[@]}" -f "${ROOT}/tests/db/10_rls_test.sql"
  run_integration "${SUPABASE_PG_URL}"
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
"${RUN_AS[@]}" "${PG_BIN}/pg_ctl" -D "${WORK}/data" -o "-p ${PORT} -k ${WORK} -c listen_addresses='' -c max_connections=200" -l "${WORK}/log" -w start >/dev/null

# 1. SQL suite on its own database.
PSQL=(psql -o /dev/null -h "${WORK}" -p "${PORT}" -U postgres -v ON_ERROR_STOP=1 -q)
"${PSQL[@]}" -d postgres -c "create database forge_rls" -c "create database forge_it"
"${PSQL[@]}" -d forge_rls -f "${ROOT}/tests/db/00_supabase_stub.sql"
apply_migrations "${PSQL[@]}" -d forge_rls
"${PSQL[@]}" -d forge_rls -f "${ROOT}/tests/db/10_rls_test.sql"

# 2. Integration suite on a clean database.
"${PSQL[@]}" -d forge_it -f "${ROOT}/tests/db/00_supabase_stub.sql"
apply_migrations "${PSQL[@]}" -d forge_it >/dev/null
run_integration "postgresql://postgres@localhost/forge_it?host=${WORK}&port=${PORT}"
