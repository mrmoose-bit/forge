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
  pipeline records with the service role, after re-checking ownership.

Vercel serverless functions are unsuitable for long AI loops and arbitrary
code execution (time limits, no isolation guarantees), which is why the worker
and the sandbox provider are separate deployables.

## 2. Repository layout

```
apps/
  web/                    Next.js platform (Studio UI, API, auth)        [M0 ✔]
  worker/                 background orchestration + sandbox worker      [M2/M4]
packages/
  shared/                 errors, API envelope, env, logger, domain enums [M0 ✔]
  project-system/         project domain, repository contract + adapters  [M0 ✔]
  ai-core/                provider contract, capabilities, selection,
                          deadlines/retries, structured output, mock      [M1 ✔]
  ai-providers/           Gemini, Groq, Ollama adapters + factory         [M1 ✔]
  validation/             blueprint + structured-output schemas (Zod)     [M2]
  orchestration/          session state machine, task graph, agent roles  [M2]
  generation/             runtime interface, file model, path policy      [M3]
  runtime-web/            React/Next app generation                       [M3]
  sandbox/                SandboxProvider interface, Docker adapter,
                          command policy                                  [M4]
  runtime-3d/ runtime-simulation/ runtime-data/                           [M5]
supabase/migrations/      SQL schema + RLS                                [M0 ✔]
tests/db/                 migration + RLS assertion suite                 [M0 ✔]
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
validation ◄── orchestration, generation
project-system ◄── web, worker
sandbox ◄── worker only                          (web never imports sandbox)
orchestration ◄── worker only
```

Business logic depends on `ai-core` interfaces, never on a vendor adapter.
Adapters are wired in exactly one place (a provider registry built from
server configuration).

## 3. Core flows

### 3.1 Generation (target, M2–M4)

1. User submits a prompt → `POST /api/projects/:id/generations`.
2. Web validates input + ownership, inserts `generation_sessions` (state
   `QUEUED`; RLS only allows users to create QUEUED rows).
3. Worker claims the session (`FOR UPDATE SKIP LOCKED`), transitions through
   `ANALYZING → PLANNING → GENERATING → BUILDING → TESTING → READY|FAILED`,
   writing tasks, agent executions and build logs as it goes.
4. The Studio subscribes to session events (SSE backed by DB rows) — progress
   is only ever derived from persisted, real state transitions.
5. Cancellation: user calls `request_generation_cancel()`; the worker observes
   the flag between steps and aborts in-flight provider calls and sandbox
   commands via `AbortSignal`.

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
