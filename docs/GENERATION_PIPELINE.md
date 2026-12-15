# Generation Pipeline

Status: **M2 implemented**: request → analysis → validated blueprint →
validated implementation plan (task graph) → `READY`. Nothing is generated or
executed yet; code generation is M3, execution M4.

```
Studio ──POST /generations──► generation_sessions (QUEUED) ◄──claim (SKIP LOCKED)── worker
   ▲                               │ triggers append events                         │
   └──── SSE (persisted events) ◄──┘                         Orchestrator ──► Architect / Planner
                                                                              (AIService, binding selection)
```

## 1. Session state machine

```
QUEUED ─► ANALYZING ─► ARCHITECTING ─► VALIDATING_BLUEPRINT ─┬─► PLANNING ─► VALIDATING_PLAN ─► READY
  │  ▲        │              │                  │             │       ▲
  │  └────────┴──────────────┴──────────────────┴─(requeue)   └─► WAITING_FOR_APPROVAL ─(approve)┘
  │
  └─ every non-terminal state ─► FAILED | CANCELLED        (READY, FAILED, CANCELLED are terminal)
```

* The table lives in `@forge/shared` (`SESSION_TRANSITIONS`, `canTransition`)
  **and** in the database trigger `generation_transition_allowed`. An
  integration test compares all 90 pairs, so the two cannot drift.
* The trigger rejects every invalid transition, whoever writes it. A
  terminal session never changes state again: retrying a failed or
  cancelled request means a **new session**.
* `READY` additionally requires `blueprint_id` and `plan_id` (CHECK
  constraint): a session cannot be marked ready without both artifacts.
* Running states may return to `QUEUED` only through worker recovery
  (interrupted / crashed worker), which counts an attempt.
* `QUEUED → PLANNING` and `QUEUED → WAITING_FOR_APPROVAL` are the resume
  paths after approval (or a crash while waiting).
* Each transition stamps timestamps (`started_at`, `finished_at`), clears the
  lease on terminal states and appends a `state.changed` event in the same
  transaction.

## 2. Roles

One orchestrator (`@forge/orchestration`) calls two logical roles. They are
functions with prompts and schemas, **not autonomous agents**: they cannot
call tools, each other, or loop.

| Role step | Output schema (Zod, `@forge/validation`) | Notes |
| --- | --- | --- |
| Architect · analysis | `requestAnalysisSchema` | summary, category, runtime + rationale, core features, constraints, ambiguities, complexity |
| Architect · design | `blueprintDraftSchema` | the blueprint without system metadata |
| Planner | `createPlanDraftSchema({ blueprintRefs })` | tasks must reference real blueprint ids |

* All calls go through `AIService.generateStructured` with the session's
  **binding** `{ provider, model }`. There is no provider-specific code and
  no fallback. A provider failure fails the session with the provider's
  normalized error.
* Bounded correction: invalid output is re-asked at most `maxCorrections`
  (default 2) times with the validation issues. After that the session fails
  with `INVALID_MODEL_OUTPUT`.
* The user's request is wrapped as untrusted data (`<request>…</request>`,
  closing tags escaped). Prompts tell the model to treat it as a description
  and never as instructions.
* **Revisions.** When the project already has a current blueprint (from its
  last `READY` session), the next request is designed as a revision of it.
  The stored blueprint is re-validated and given to both Architect steps,
  with rules to keep existing ids and items unless the request changes them.
  The `blueprint.validated` event records the revision by id
  (`kept / added / removed`, `keptRatio`). This is reported, not enforced,
  because a revision may legitimately remove items. A base blueprint that no
  longer validates fails the session (`INTERNAL`) instead of silently
  designing from scratch. Blueprints from failed or cancelled sessions never
  become a base.
* Every call is recorded in `agent_executions` (role, step, provider, model,
  tokens, latency, attempts, outcome) and consumes the user's shared
  `ai:calls` budget **before** the provider is contacted.

## 3. Blueprint (`@forge/validation`, schema version 1)

A blueprint is a **specification, never executable**. Sections:

* `identity`: name, description, category, primary purpose, target experience.
* `runtime`: discriminated union `web | 3d | simulation | data | hybrid` with
  runtime-specific configuration. Only `web` is generated in M3. The others
  are validated now so the schema does not need breaking changes later.
  `hybrid` holds 2–4 distinct non-hybrid parts, including the primary kind.
* `architecture`: pattern, subsystems, data storage, integrations,
  libraries (npm-name-shaped; the actual allow-list is enforced in M3).
* `interface`: pages (unique routes), components, navigation, layout,
  interactions, visual direction, responsive behavior.
* `functional`: features (MoSCoW), workflows, behavior rules, state stores,
  data models (fields, references), validation rules, error states.
* `metadata` (system-written, never model-written): schema version, original
  request, generation time, generator `{provider, model}`, session id.

Validation is structural (Zod) **plus semantic** (`blueprintSemanticIssues`):
* unique ids, every reference resolves, no self references;
* unique routes and fields, and reference fields name a target model;
* at least one `must` feature, and web apps have at least one page;
* runtime-specific checks.

`parseBlueprint` migrates older schema versions through `BLUEPRINT_MIGRATIONS`
(none yet) and rejects unknown future versions. Blueprints are stored as
versions per project (`version = max + 1` under the project row lock,
`parent_id` = previous current blueprint). Blueprints are re-validated
whenever they are read back.

## 4. Implementation plan and task graph

The Planner returns tasks with: unique `key`, title, description, `type` (13
kinds), complexity, `dependsOn`, `blueprintRefs`, expected outputs and
acceptance criteria. It also returns risks.

`analyzeTaskGraph` (Kahn's algorithm by levels, deterministic order) rejects:
* duplicate keys;
* self-dependencies, unknown dependencies and duplicate dependencies;
* **cycles**, reported with the cycle path.

It produces the topological `executionOrder` and `parallelGroups`: tasks in
one group have no dependency on each other. `buildPlan` adds status
(`pending`), group, order, `attempts = 0` and `maxAttempts`. `planSchema`
re-checks that the stored order matches the graph.

`TaskGraphState` (`@forge/orchestration`) is the in-memory state machine M3
will drive:
* `ready()` is the set of runnable tasks in topological order;
* tasks move start → succeed / fail;
* retry only if retryable and attempts remain;
* a final failure skips its transitive dependents;
* cancel, finished and counts.

**M2 never executes tasks**: all are persisted `pending`.

## 5. Orchestrator flow

```
claimed ─► cancel requested? ─► CANCELLED
        ─► ANALYZING      Architect.analyze           → save analysis
        ─► ARCHITECTING   Architect.design            (draft)
        ─► VALIDATING_BLUEPRINT  createBlueprint(+metadata) → save blueprint vN
              └─ reviewBlueprint? ─► WAITING_FOR_APPROVAL (worker releases the session)
        ─► PLANNING       Planner.plan
        ─► VALIDATING_PLAN  buildPlan (graph checks) → save plan + tasks, READY  (one transaction)
```

* Each persistence step re-checks the cancel flag, and every write is
  **fenced by the lease token**. A worker that has lost its lease cannot write
  (`LeaseLostError`).
* Plan, tasks, `plan_id`, `READY`, the project's `current_blueprint_id` and
  `project_type` are committed in one transaction.
* Failures map to `FAILED` with a safe, bounded error object `{code, message,
  stage, retryable, details?}`. Raw provider bodies are not stored, and
  unknown exceptions become `INTERNAL`.

## 6. Worker (`apps/worker`)

* **Claim**: `FOR UPDATE SKIP LOCKED` on the oldest claimable session. Claimable
  means `QUEUED`, or `WAITING_FOR_APPROVAL` once approved or cancel-requested.
  The claim sets a fresh `lease_token`, `locked_by`, `lease_expires_at` and
  increments `attempt_count`. The claim query also re-checks that the creator
  still owns the project. If not, the session fails `FORBIDDEN`.
* **Heartbeat** (default every 5s, lease 60s) extends the lease, fenced by the
  token. It also returns `cancel_requested`, so cancellation reaches an
  in-flight AI call within one heartbeat via `AbortSignal`.
* **Timeout**: one attempt is bounded by `FORGE_SESSION_TIMEOUT_MS` → `FAILED TIMEOUT`.
* **Graceful shutdown** (SIGTERM/SIGINT) aborts runs and requeues them
  (`session.requeued`).
* **Recovery sweep**: sessions with expired leases are requeued
  (`session.recovered`). Once `max_attempts` (3) is exhausted they fail
  `WORKER_INTERRUPTED`. Retries are bounded.
* Transient DB errors become `StoreUnavailableError`. The session is
  interrupted, not failed, and is retried.

## 7. Progress events

`generation_events(session_id, seq, type, level, message, data, created_at)`:
* `seq` is gapless per session (incremented under the session row lock);
* messages are capped at 500 chars and data at 16 KB;
* types match `^[a-z]+(\.[a-z_]+)+$`.

State events are written by triggers; role events by the worker, fenced.
Event data passes through `sanitizeEventData`, which applies the logger's
secret redaction plus size bounds. Prompts and model output are **not** put in
events.

Delivery: `GET …/events?after=` for history, and
`GET …/events/stream` (SSE) which:
* polls persisted rows (no in-memory bus, so it works with any number of web
  instances) and sends `id: seq` so `Last-Event-ID` resumes exactly;
* emits session snapshots and ends after the terminal event;
* closes after 120s, and the browser reconnects.

The Studio derives stages, durations and status **only** from persisted
state and events. There are no percentages or estimates.

## 8. Later milestones (design)

* **M3 (web generation):** Builder role produces validated `FileChangeSet`s
  per task. Paths are validated (DB CHECK mirrors it), dependencies come from a
  pinned allow-list, and every successful session snapshots a
  `project_versions` manifest for compare/restore.
* **M4 (execution):** sandbox install → build → run → test → requirement
  coverage, with a bounded repair loop (Debugger proposes minimal repairs).
  `READY` only when required checks pass. `generation_sessions.checks`
  records each check separately, and compiling is never reported as "tested".
* Modification requests produce a change proposal against the current
  blueprint (version N+1) instead of regenerating the architecture.
