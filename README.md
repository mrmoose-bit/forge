# FORGE

An AI engineering studio: describe a digital product in natural language and
FORGE architects, generates, executes, tests and iterates on **working
software**: web apps first, then 3D experiences, simulations and data apps.

> **Status: Milestone 2 (orchestration engine).** Auth, projects and a
> provider-independent AI layer (Gemini, Groq, Ollama) work. A prompt now
> produces a **validated, versioned blueprint and a dependency-checked
> implementation plan**. The work runs in a separate worker process via a
> Postgres-backed queue and streams live, persisted progress to the Studio.
> Code generation and execution are **not** implemented yet (Milestones 3–4).
> See [docs/ROADMAP.md](docs/ROADMAP.md).

## Quick start

Requirements: Node ≥ 22, pnpm 10, Docker (for the local Supabase stack).

```bash
pnpm install
npx supabase start            # local Postgres + Auth; prints URL and anon key
npx supabase db reset         # apply supabase/migrations
cp apps/web/.env.example apps/web/.env.local   # paste URL + anon key, plus at least one AI provider
cp apps/worker/.env.example apps/worker/.env   # DATABASE_URL + the same provider settings
pnpm dev                      # http://localhost:3000
pnpm worker                   # second terminal: processes generations
```

Without configuration the app boots into `/setup`, which lists exactly what is
missing. See [docs/ENVIRONMENT.md](docs/ENVIRONMENT.md).

## Scripts

| Command | What it does |
| --- | --- |
| `pnpm dev` | Run the web app in development. |
| `pnpm build` | Production build of the web app. |
| `pnpm worker` / `pnpm worker:dev` | Run the background worker (reads `apps/worker/.env`). |
| `pnpm typecheck` | Strict type checking across all workspaces. |
| `pnpm lint` | ESLint (includes a rule that keeps server config out of components). |
| `pnpm test` | Unit tests (Vitest), no network or credentials required. |
| `pnpm test:db` | Applies migrations to a throwaway Postgres and runs the RLS + DB integration suites (worker, queue, rate limits). |
| `pnpm test:live` | **Opt-in** smoke tests against real AI providers (skips unconfigured ones; makes billable requests). |
| `pnpm validate:real` | **Opt-in, billable**: runs real-model scenarios (Gemini) through the production worker against a disposable database and re-validates everything persisted. See docs/AI_SYSTEM.md. |
| `pnpm check` | All of the above except `test:db`. |

## Layout

```
apps/web              Next.js platform: Studio UI, API, auth
apps/worker           background worker: DB queue, leases, orchestration runs
packages/shared       errors, API envelope, env, logger, domain enums
packages/project-system  project domain + repositories
packages/ai-core      provider-independent AI contract, selection, reliability
packages/ai-providers Gemini, Groq and Ollama adapters
packages/validation   blueprint, analysis and plan schemas; task-graph checks
packages/orchestration orchestrator, Architect + Planner roles, task-graph state
supabase/migrations   schema + Row Level Security
tests/db              migration and RLS assertions
docs/                 architecture, AI system, pipeline, security, DB, API, roadmap
```

## Documentation

[Architecture](docs/ARCHITECTURE.md) · [Decisions](docs/DECISIONS.md) ·
[AI system](docs/AI_SYSTEM.md) · [Generation pipeline](docs/GENERATION_PIPELINE.md) ·
[Sandbox & security](docs/SANDBOX_SECURITY.md) · [Database](docs/DATABASE.md) ·
[API](docs/API_REFERENCE.md) · [Environment](docs/ENVIRONMENT.md) ·
[Roadmap](docs/ROADMAP.md)
