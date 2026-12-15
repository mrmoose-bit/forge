# Environment Variables

Copy `apps/web/.env.example` to `apps/web/.env.local`. Every variable is
validated by `@forge/shared/env`; malformed values fail fast with the variable
*name* (never its value). Missing optional integrations are reported on
`/setup` rather than crashing the app.

| Variable | Scope | Required | Purpose |
| --- | --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | public | yes | Supabase API URL. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | public | yes | Supabase anon key (safe for browsers; RLS enforces access). |
| `SUPABASE_SERVICE_ROLE_KEY` | **secret** | worker (M2+) | Bypasses RLS — worker only, never the web client. |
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
pnpm dev                    # http://localhost:3000
```
