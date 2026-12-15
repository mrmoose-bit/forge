# FORGE

An AI engineering studio: describe a digital product in natural language and
FORGE architects, generates, executes, tests and iterates on **working
software**: web apps first, then 3D experiences, simulations and data apps.

> **Status: Milestone 0 (foundation).** Auth, projects and the Studio shell
> work, and the full database schema with row-level security is in place and
> tested. AI generation is **not** implemented yet. See
> [docs/ROADMAP.md](docs/ROADMAP.md).

## Quick start

Requirements: Node ≥ 22, pnpm 10, Docker (for the local Supabase stack).

```bash
pnpm install
npx supabase start            # local Postgres + Auth; prints URL and anon key
npx supabase db reset         # apply supabase/migrations
cp apps/web/.env.example apps/web/.env.local   # paste URL + anon key
pnpm dev                      # http://localhost:3000
```

Without configuration the app boots into `/setup`, which lists exactly what is
missing. See [docs/ENVIRONMENT.md](docs/ENVIRONMENT.md).

## Scripts

| Command | What it does |
| --- | --- |
| `pnpm dev` | Run the web app in development. |
| `pnpm build` | Production build of the web app. |
| `pnpm typecheck` | Strict type checking across all workspaces. |
| `pnpm lint` | ESLint (includes a rule that keeps server config out of components). |
| `pnpm test` | Unit tests (Vitest), no network or credentials required. |
| `pnpm test:db` | Applies migrations to a throwaway Postgres and runs the RLS suite. |
| `pnpm check` | All of the above except `test:db`. |

## Layout

```
apps/web              Next.js platform: Studio UI, API, auth
packages/shared       errors, API envelope, env, logger, domain enums
packages/project-system  project domain + repositories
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
