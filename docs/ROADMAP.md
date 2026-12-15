# Roadmap

Each milestone ends with: tests, typecheck, lint, production build, security
review, docs update, and an honest status report. A milestone does not start
while the previous one has unresolved critical failures.

## Smallest working vertical slice (target of M1–M4)

Signed-in user → creates project → selects a configured provider → enters a
prompt → Architect produces a validated blueprint → Planner produces tasks →
Builder writes a small React (Vite) app from a fixed, allow-listed template →
Docker sandbox installs, builds, serves → Studio shows real build logs and a
live preview iframe → user asks for a change → Conversation + Builder update
files → rebuild → project reopens later with files, blueprint and history.

Deliberately excluded from the slice: multiple runtimes, BYOK, sharing,
visual component inspection.

## M0 — Repository & foundation ✔
- [x] Monorepo, strict TS, ESLint, Vitest
- [x] Shared errors / envelopes / env / logger
- [x] Supabase schema + RLS for all 13 tables, tested on Postgres 16 and supabase/postgres 17
- [x] Auth (email/password), setup screen, project CRUD, Studio shell
- [x] Health + projects API
- [ ] Live sign-up → studio flow against a real Supabase Auth service
      (not reachable from the build environment; verify on first deploy)

## M1 — AI infrastructure ✔
- [x] `ai-core`: contract, capabilities, normalized errors, deadlines, cancellation, bounded retries, stream policy, Zod structured output with bounded corrections, registry, selection without silent switching, `AIService`, scripted mock
- [x] `ai-providers`: Gemini (`@google/genai`), Groq (`groq-sdk`), Ollama (HTTP), factory
- [x] Provider API (list, health, models, preferences) and Studio → AI providers page
- [x] Deterministic tests; opt-in live smoke tests (`pnpm test:live`)
- [x] Gemini error mapping verified against the live API (invalid key)
- [ ] Successful live generation on each provider (needs keys / a running Ollama; run `pnpm test:live`)
- Deferred: automatic fallback (opt-in, later), tool calling, vision, BYOK, task-based routing

## M2 — Orchestration ✔
- [x] `validation`: versioned blueprint schema (identity, architecture, interface, functional, runtime config for web/3d/simulation/data/hybrid), semantic checks, migration hook; analysis and plan schemas; task-graph validation (cycles with path, unknown/duplicate deps, levels)
- [x] `orchestration`: orchestrator over ports, Architect (analysis + blueprint) and Planner roles via `AIService` with binding selection and bounded corrections, error mapping, `TaskGraphState` (status, retry metadata, failure propagation; not executed)
- [x] State machine in TS **and** a DB trigger (parity-tested), READY requires blueprint + plan
- [x] `apps/worker`: Postgres queue (`SKIP LOCKED`), leases + fencing tokens, heartbeats, cancellation, timeouts, graceful shutdown, crash recovery with bounded attempts
- [x] Persisted progress events (gapless seq, bounded, sanitized) + SSE with resume
- [x] DB-backed per-user rate limiting (generation, reads, actions, provider checks, AI calls), fail-closed
- [x] Generation API (start, list, get, blueprint, plan, tasks, events, stream, cancel, approve) with ownership checks
- [x] Studio: prompt + provider selection, stage list, blueprint and plan views, event timeline, cancel/approve
- [x] Integration suite on Postgres 16 and `supabase/postgres` 17; full-stack E2E (GoTrue + PostgREST + worker + `next start`) with a simulated model endpoint
- [ ] A real model producing a blueprint/plan that passes validation (needs a provider key or running Ollama). Prompts have only been exercised against fixtures.
- Deferred: event/bucket retention jobs, Realtime instead of polling, plan editing, per-role model overrides at run time

## M3 — Web generation
`generation` (file model, path policy, dependency allow-list),
`runtime-web` (template + Builder), project file persistence, versions
(snapshot, compare, restore), file browser in Studio, duplicate copies files.

## M4 — Execution
`sandbox` (interface, command policy, Docker adapter with limits and no
egress), build worker, log streaming, preview gateway on a separate origin,
validation checks, bounded repair loop, CSP.

## M5 — Advanced runtimes
3D (Three.js / R3F), simulation (deterministic TS engine), data (CSV/JSON,
Recharts), runtime selection, hybrid projects, runtime-specific validation.

## M6 — Complete product
Visual component inspection, conversational editing polish, sharing, source
export, model management (BYOK), end-to-end tests, deployment docs.
