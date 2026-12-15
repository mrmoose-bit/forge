# Environment Variables

Web: copy `apps/web/.env.example` to `apps/web/.env.local`. Worker: copy
`apps/worker/.env.example` to `apps/worker/.env` (loaded by `pnpm worker`). Every variable is
validated by `@forge/shared/env`; malformed values fail fast with the variable
*name* (never its value). Missing optional integrations are reported on
`/setup` rather than crashing the app.

| Variable | Scope | Required | Purpose |
| --- | --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | public | yes | Supabase API URL. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | public | yes | Supabase anon key (safe for browsers; RLS enforces access). |
| `SUPABASE_SERVICE_ROLE_KEY` | **secret** | no | Reserved; not used by M2 code. Never expose to the browser. |
| `NEXT_PUBLIC_APP_URL` | public | recommended | Base URL for auth email redirects. |
| `LOG_LEVEL` | server | no | `debug`/`info`/`warn`/`error` (default `info`). |
| `GEMINI_API_KEY` | **secret** | one provider | Google Gemini API key (Google AI Studio). |
| `GEMINI_MODEL` | server | no | Default Gemini model (default `gemini-flash-latest`). |
| `GROQ_API_KEY` | **secret** | one provider | Groq API key. |
| `GROQ_MODEL` | server | no | Default Groq model (default `openai/gpt-oss-20b`). |
| `OLLAMA_BASE_URL` | server | one provider | Local Ollama, e.g. `http://127.0.0.1:11434`. |
| `OLLAMA_MODEL` | server | with Ollama | Default Ollama model; must be pulled. No built-in default. |
| `FORGE_DEFAULT_PROVIDER` | server | no | `gemini`/`groq`/`ollama`. Unset: Gemini when configured, else the first configured. A named but unconfigured default is an error. |
| `FORGE_AI_REQUEST_TIMEOUT_MS` | server | no | Per-attempt deadline; for streams, max silence between chunks (default 60000). |
| `FORGE_AI_MAX_RETRIES` | server | no | Retries for transient failures only (default 2, max 5). |
| `FORGE_RATE_LIMIT_GENERATIONS_PER_HOUR` | web | no | Generation starts per user per hour (default 20). Attempts count, including rejected ones. |
| `FORGE_RATE_LIMIT_PROVIDER_CHECKS_PER_MINUTE` | web | no | Provider health/model checks (default 20). |
| `FORGE_RATE_LIMIT_SESSION_ACTIONS_PER_MINUTE` | web | no | Cancel/approve/stream connections (default 30). |
| `FORGE_RATE_LIMIT_READS_PER_MINUTE` | web | no | Generation reads (default 600). |
| `FORGE_RATE_LIMIT_AI_CALLS_PER_HOUR` | worker | no | Model calls per user per hour across all workers (default 200). |

### Worker (`apps/worker`)

The worker also reads the AI provider variables above: it makes the model calls.

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | **yes, secret** | Direct Postgres connection. This role bypasses RLS, so it stays on the worker host. The worker enforces ownership itself and fences every write with a lease token. |
| `FORGE_WORKER_ID` | no | Id in logs and `locked_by` (default `hostname:pid:random`). |
| `FORGE_WORKER_CONCURRENCY` | no | Sessions processed in parallel per process (default 2, max 16). |
| `FORGE_WORKER_POLL_INTERVAL_MS` | no | Idle poll interval (default 1000). |
| `FORGE_WORKER_LEASE_SECONDS` | no | Lease length; an expired lease is recovered by any worker (default 60). |
| `FORGE_WORKER_HEARTBEAT_MS` | no | Lease renewal + cancel check; ≤ lease/3 (default 5000). Bounds cancel latency. |
| `FORGE_SESSION_TIMEOUT_MS` | no | Wall-clock limit per attempt (default 900000). |
| `FORGE_AI_MAX_OUTPUT_TOKENS` | no | Cap on output tokens per role call (default 16384). |

No provider is mandatory for FORGE to run. Each one is enabled independently,
and one failing provider never blocks another. Provider setup steps are in
[AI_SYSTEM.md §7](AI_SYSTEM.md#7-configuration-and-secrets).

Live smoke tests (`pnpm test:live`) read the same variables from the
process environment (e.g. `GEMINI_API_KEY=… pnpm test:live`).

Future (documented when implemented): sandbox provider selection and limits
(M4), preview gateway origin and signing key (M4), credential encryption key
reference for BYOK.

## Local setup

```bash
pnpm install
npx supabase start          # requires Docker; prints URL + anon key
npx supabase db reset       # applies supabase/migrations
cp apps/web/.env.example apps/web/.env.local   # fill in values
cp apps/worker/.env.example apps/worker/.env     # DATABASE_URL + provider keys
pnpm dev                    # http://localhost:3000
pnpm worker                 # in a second terminal: processes generations
```

With the local Supabase stack, `DATABASE_URL` is
`postgresql://postgres:postgres@127.0.0.1:54322/postgres`.
