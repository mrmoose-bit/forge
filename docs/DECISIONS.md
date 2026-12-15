# Architecture Decision Records

Short records of decisions that shape the codebase. Newest last.

## ADR-001 — pnpm monorepo with source-only internal packages
**Decision.** pnpm workspaces; internal packages export `.ts` source.
**Why.** Hard boundaries between platform, AI, orchestration, runtimes and
sandbox without a multi-stage build. Next consumes them via
`transpilePackages`; the worker will run via `tsx`.
**Revisit when** a package needs to be published or build times grow.

## ADR-002 — Two processes: web + worker
**Decision.** Long-running work (AI loops, builds, sandboxes) lives in
`apps/worker`, never in Next request handlers.
**Why.** Serverless time limits, cancellation, and the rule that generated code
never executes in the platform process.

## ADR-003 — Postgres as the job queue (initially)
**Decision.** `generation_sessions` rows are the queue; workers claim with
`SELECT … FOR UPDATE SKIP LOCKED`.
**Why.** One less infrastructure dependency; state and queue cannot diverge.
**M2 update.** Implemented with leases rather than long-held row locks: a
claim commits immediately (lease token, expiry), and heartbeats extend it. A
crashed worker therefore holds no DB connection or lock, and recovery is a
plain query (ADR-016). No Redis.
**Revisit when** throughput requires a dedicated queue.

## ADR-004 — Pipeline records are system-authored
**Decision.** Users may read but not write sessions' state, tasks, agent
executions, sandbox sessions, build logs, blueprints and versions. Users may
only insert `QUEUED` sessions and request cancellation via a SECURITY DEFINER
function.
**Why.** A client must never be able to mark a build `READY` or fabricate
test results. Enforced by RLS and tested in `tests/db/10_rls_test.sql`.

## ADR-005 — Defense in depth on ownership
**Decision.** RLS on every table *and* explicit `owner_id` filters in
repository code; missing and foreign resources both return `NOT_FOUND`.
**Why.** A misconfigured client (e.g. service role) must not cross tenants;
ids cannot be probed.

## ADR-006 — Provider-neutral AI core
**Decision.** Business logic depends only on `AIProvider` from `ai-core`.
Capabilities (structured output, streaming, tools, context window, vision)
are declared per model, not assumed. The router never silently replaces an
explicitly selected provider.

## ADR-007 — API keys: server environment first
**Decision.** M1 reads provider keys from server-side environment variables
only. Per-user keys (BYOK) will be stored encrypted (envelope encryption with
a KMS-held key, or Supabase Vault) in a table without client read access — never
in `provider_preferences`.

## ADR-008 — Docker is a development sandbox, not a security boundary
**Decision.** The local `SandboxProvider` uses Docker with strict limits.
Production multi-tenant execution requires a hardened provider (microVMs such
as Firecracker, or gVisor) behind the same interface.

## ADR-009 — TypeScript 5.9
**Decision.** Pin TypeScript `~5.9`. TypeScript 7 (native) is available but
`typescript-eslint` supports `<6.1`. Revisit when tooling catches up.

## ADR-010 — First generated apps are React + Vite
**Decision.** The first web runtime emits React + TypeScript + Vite apps from
a fixed template; Next.js output follows once the pipeline is proven.
**Why.** Faster, smaller sandbox installs and builds, a static build artifact
that is simple to preview, and fewer moving parts while the
generate → build → repair loop is being made reliable.

## ADR-011 — Adapters make one attempt; ai-core owns reliability
**Decision.** Vendor SDK retries are disabled (Gemini `retryOptions.attempts=1`,
Groq `maxRetries=0`). Deadlines, cancellation and retries live in
`ai-core/reliability.ts` and apply equally to every provider.
**Why.** Gemini's SDK retries 5 times by default; stacked retries multiply
latency and cost, and behaviour would differ per vendor.

## ADR-012 — Official SDKs for Gemini and Groq, fetch for Ollama
**Decision.** `@google/genai` and `groq-sdk`, both with injected `fetch` in
tests. Ollama uses its small HTTP API directly.
**Why.** The official SDKs track vendor API changes. Ollama's API is four
endpoints, so an SDK adds no value. Injecting `fetch` lets tests exercise the
real SDK code paths without network access.

## ADR-013 — Structured output is always validated by FORGE
**Decision.** Gemini and Ollama receive the JSON Schema natively. Groq uses
JSON mode with the schema in instructions, because `json_schema` is
model-dependent there. In all cases, output is parsed and validated with Zod
and re-prompted with concrete issues at most 3 times.
**Why.** No provider's guarantee is relied on for correctness.

## ADR-014 — Selection is binding; no failure-based fallback
**Decision.** Explicit choice, then user preference, then operator default.
Any level that names a provider is binding, and an unconfigured or failing
provider yields an error. Only when nobody chose does FORGE pick the first
configured provider.
**Why.** Users must know which provider processed their data and what it
costs. Fallback may come later as an explicit opt-in.

## ADR-015 — Open provider ids, closed built-in list
**Decision.** `ProviderId` is a string in `ai-core`. The built-in set
(`gemini`, `groq`, `ollama`) is listed only in `ai-providers` and in the
`provider_preferences` CHECK constraint.
**Why.** New adapters need no core change; the database still rejects unknown
ids for saved preferences.

## ADR-016 — Leases with fencing tokens for session ownership
**Decision.** Claiming a session sets a random `lease_token`, `locked_by` and
`lease_expires_at`. Every worker write (transitions, events, artifacts) is
conditioned on `id = $1 and lease_token = $2`. Heartbeats extend the lease and
report cancellation. Expired leases are requeued by any worker's recovery
sweep, bounded by `max_attempts`.
**Why.** `SKIP LOCKED` alone prevents double *claims* but not a paused worker
(GC, network partition) waking up and writing after its session was
recovered. The token makes such writes fail (`LeaseLostError`) instead of
corrupting state. Tested: concurrent claims (24 sessions / 10 workers), stale
writes, crash recovery, attempt exhaustion.
**Trade-off.** Cancellation and crash detection are bounded by the heartbeat
(default 5s) and lease (60s), not instant.

## ADR-017 — The session state machine is enforced in the database
**Decision.** Transitions are validated by a trigger whose table mirrors
`SESSION_TRANSITIONS` in TypeScript. An integration test compares every pair.
`READY` additionally requires `blueprint_id` and `plan_id` (CHECK).
**Why.** RLS already stops users, but the worker connects with a role that
bypasses RLS. The trigger protects against worker bugs too, and terminal
states cannot be reopened by anyone.
**Cost.** The table exists twice; the parity test is the guard.

## ADR-018 — Progress events are persisted rows, delivered by polling SSE
**Decision.** Events live in `generation_events` with a gapless per-session
`seq`. State events come from triggers, in the same transaction as the
change. The SSE endpoint polls rows and resumes from `Last-Event-ID`. There
are no WebSockets and no in-process pub/sub.
**Why.** Works on serverless (no shared memory between instances), is
lossless across reconnects, and the history doubles as the audit trail. The
UI can therefore only show what really happened.
**Trade-off.** ~1s latency and periodic DB reads per open stream. Streams
close after 120s to bound function duration. Supabase Realtime or
`LISTEN/NOTIFY` could replace polling later without changing the event model.

## ADR-019 — Shared, fail-closed rate limiting in Postgres
**Decision.** Fixed-window counters in `rate_limit_buckets`, consumed with
one atomic upsert. The web calls `consume_rate_limit` (keyed on `auth.uid()`
from the JWT, never on a client-supplied id). The worker calls a service-only
variant for the AI-call budget. If the limiter errors, requests are rejected.
**Why.** The previous in-memory limiter was per instance and therefore not a
limit on serverless. Postgres is already a dependency. Verified: 60 concurrent
consumes with limit 10 allow exactly 10.
**Limitations.** A fixed window allows up to 2× the limit across a window
boundary. Each check costs one DB round trip. Old buckets are not yet pruned
(rows are tiny; a periodic delete is planned).

## ADR-020 — Blueprints: model-written draft, system-written metadata
**Decision.** Models produce a `BlueprintDraft`. The orchestrator adds
`metadata` (schema version, original request, generator, session id,
timestamp) and validates the whole structurally and semantically. Plans
are built the same way: `buildPlan` computes order, groups and statuses from
the validated graph rather than trusting the model.
**Why.** Facts the system knows are never delegated to a model, and nothing
the model writes is executable or trusted unvalidated.

## ADR-021 — Optional human approval between blueprint and plan
**Decision.** `reviewBlueprint: true` pauses at `WAITING_FOR_APPROVAL`. The
worker releases the session, and `approve_generation_blueprint` (owner only)
makes it claimable again, resuming at `PLANNING` from the persisted blueprint.
**Why.** No worker capacity is held while a person reviews, and the resumed run
uses exactly the blueprint the user saw.

## ADR-022 — Provider selection is resolved and stored at request time
**Decision.** `POST /generations` resolves `{provider, model}` (explicit →
preference → operator default) and stores it on the session. The worker passes
it to every role call as a binding selection.
**Why.** A later change to preferences or server defaults cannot silently
change the model of an in-flight or retried session (ADR-014). Configuration
errors surface at submit time instead of in the background.
