# FORGE Architecture

FORGE turns natural-language instructions into working, executed and validated
software. This document describes the target architecture, the boundaries
between subsystems, and what exists today. For the delivery order see
[ROADMAP.md](ROADMAP.md); for key decisions see [DECISIONS.md](DECISIONS.md).

## 1. System overview

```
                 ┌────────────────────────── Browser ──────────────────────────┐
                 │  FORGE Studio (React, RSC)   ·   Preview iframe (sandboxed) │
                 └───────────────┬─────────────────────────────┬───────────────┘
                                 │ HTTPS (cookies, no secrets) │ signed preview URL
┌────────────────────────────────▼───────────────┐   ┌─────────▼──────────────────┐
│ apps/web  (Next.js App Router, Vercel)         │   │ Preview gateway            │
│  · pages + server actions + typed API routes   │   │  (ownership-checked proxy) │
│  · auth (Supabase SSR), authorization          │   └─────────▲──────────────────┘
│  · enqueue generation sessions, stream status  │             │
│  · NEVER executes generated code               │             │
└──────────────┬──────────────────────┬──────────┘             │
               │ Postgres (RLS)       │ job rows / events      │
┌──────────────▼──────────┐   ┌───────▼───────────────────────────────────────┐
│ Supabase                │   │ apps/worker  (long-running Node process)      │
│  · Postgres + RLS       │◄──┤  · orchestration engine (state machine)       │
│  · Auth                 │   │  · AI provider calls (ai-core / ai-providers) │
│  · Storage (large files)│   │  · generation runtimes                        │
└─────────────────────────┘   │  · sandbox manager ──► SandboxProvider        │
                              └──────────────────────────────┬────────────────┘
                                                             │
                                      ┌──────────────────────▼─────────────────┐
                                      │ Sandbox provider                       │
                                      │  local: Docker (dev only)              │
                                      │  prod: hardened microVM / gVisor svc   │
                                      └────────────────────────────────────────┘
```

Two processes, one database:

* **`apps/web`** is request/response only. It authenticates users, authorizes
  every request against project ownership, writes user-authored data (projects,
  messages, queued sessions) and reads pipeline state. It never runs AI loops
  inside a request and never executes generated code.
* **`apps/worker`** owns everything long-running: orchestration, provider
  calls, file generation, sandbox control, build/test/repair. It writes
  pipeline records over a direct Postgres connection, after re-checking
  ownership, with every write fenced by its lease token (ADR-016).

Vercel serverless functions are unsuitable for long AI loops and arbitrary
code execution (time limits, no isolation guarantees), which is why the worker
and the sandbox provider are separate deployables.

## 2. Repository layout

```
apps/
  web/                    Next.js platform (Studio UI, API, auth)        [M0 ✔]
  worker/                 DB-queue worker: claims, leases, recovery,
                          runs the orchestrator                          [M2 ✔]
packages/
  shared/                 errors, API envelope, env, logger, domain enums [M0 ✔]
  project-system/         project domain, repository contract + adapters  [M0 ✔]
  ai-core/                provider contract, capabilities, selection,
                          deadlines/retries, structured output, mock      [M1 ✔]
  ai-providers/           Gemini, Groq, Ollama adapters + factory         [M1 ✔]
  validation/             blueprint, analysis, plan schemas; task-graph
                          validation (Zod, versioned, migratable)         [M2 ✔]
  orchestration/          orchestrator, Architect + Planner roles, ports,
                          task-graph state, test fixtures                  [M2 ✔]
  generation/             runtime interface, file model, path policy      [M3]
  runtime-web/            React/Next app generation                       [M3]
  sandbox/                SandboxProvider interface, Docker adapter,
                          command policy                                  [M4]
  runtime-3d/ runtime-simulation/ runtime-data/                           [M5]
supabase/migrations/      SQL schema + RLS                                [M0 ✔]
tests/db/                 migration + RLS assertion suite                 [M0 ✔]
apps/*/src/*.int.test.ts  DB integration suite (run by pnpm test:db)      [M2 ✔]
docs/                     this documentation
```

Packages are added when their milestone starts — no empty placeholder
packages. Workspace packages ship TypeScript source (consumed via
`transpilePackages` in Next and `tsx` in the worker), which keeps the build
graph simple until there is a reason to pre-compile.

### Dependency rules

```
shared  ◄── everything
ai-core ◄── ai-providers, orchestration          (ai-core knows no vendor)
validation ◄── orchestration, web (read-side re-validation), worker
project-system ◄── web
sandbox ◄── worker only                          (web never imports sandbox)
orchestration ◄── worker only                    (web never runs the pipeline)
```

Business logic depends on `ai-core` interfaces, never on a vendor adapter.
The orchestrator depends on ports (`SessionStore`, `EventPublisher`,
`AIBudget`), so it has no database code. The worker supplies Postgres
implementations, and tests supply in-memory ones.
Adapters are wired in exactly one place (a provider registry built from
server configuration).

## 3. Core flows

### 3.1 Generation (M2 implemented up to a validated plan; M3–M4 extend it)

1. User submits a prompt → `POST /api/projects/:id/generations` (rate limited).
2. Web validates input and ownership, resolves the binding provider/model,
   and inserts a `QUEUED` session (RLS allows only that; a trigger resets
   system columns; at most one active session per project).
3. A worker claims it (`FOR UPDATE SKIP LOCKED`, lease + fencing token) and
   runs the orchestrator:
   `ANALYZING → ARCHITECTING → VALIDATING_BLUEPRINT → [WAITING_FOR_APPROVAL] →
   PLANNING → VALIDATING_PLAN → READY`, or `FAILED` / `CANCELLED`. The
   database rejects any other transition.
4. Progress events are persisted rows. The Studio reads them through an SSE
   endpoint that polls the table and resumes by sequence number, so the UI
   reflects persisted state only.
5. Cancellation: `request_generation_cancel()` sets a flag. The worker's
   heartbeat sees it and aborts the in-flight provider call via
   `AbortSignal`. Sessions no worker holds are cancelled immediately.
6. Crashes: an expired lease is requeued by any worker (bounded attempts).
   Graceful shutdown requeues immediately.

See [GENERATION_PIPELINE.md](GENERATION_PIPELINE.md).

### 3.2 Project memory

Each project keeps a compact `projects.context` document (purpose,
architecture summary, implemented features, file index, decisions, recent
changes) maintained by the pipeline. Prompts are assembled from this context
plus only the source files relevant to a request — not from the full
conversation history.

## 4. Cross-cutting concerns

| Concern | Approach |
| --- | --- |
| Errors | `ForgeError` with a closed set of codes → HTTP status; raw DB/vendor messages never reach clients. |
| API shape | `{ ok, data, requestId }` / `{ ok:false, error:{code,message,details?}, requestId }`. |
| Validation | Zod at every boundary (HTTP input, env, model output, blueprints). |
| Logging | JSON lines, request ids, recursive secret redaction (`@forge/shared` logger). |
| Config | Optional-at-parse env; `/setup` reports readiness by variable *name*. |
| AuthZ | RLS on every table + explicit `owner_id` filters in repositories (defense in depth). |
| Secrets | Server-only env; lint rule blocks importing server config in components. |

## 5. What exists today

Milestone 2: the orchestration engine. This covers request analysis, a
versioned blueprint schema, plan and task-graph validation, the Architect and
Planner roles, the DB-backed worker queue with leases and recovery, persisted
progress events with SSE, shared rate limiting, the generation API, and Studio
panels for stages, blueprint, plan and events. Generation stops at a
validated plan; no code is generated or executed (M3/M4).

Milestone 1: the provider-independent AI layer (see [AI_SYSTEM.md](AI_SYSTEM.md)),
provider endpoints under `/api/ai/*`, and the Studio "AI providers" page.

Milestone 0:

* pnpm monorepo, strict TypeScript, ESLint, Vitest.
* `@forge/shared`: errors, envelopes, env/config status, redacting logger, domain enums.
* `@forge/project-system`: project contract, in-memory reference and Supabase adapters.
* Supabase schema for all 13 tables with RLS, tested against plain Postgres
  and the official `supabase/postgres` image.
* `apps/web`: setup screen, email/password auth, project CRUD (create, list,
  open, rename, duplicate, delete with typed confirmation), Studio workspace
  shell with honest empty states, `/api/health`, `/api/projects` endpoints.
