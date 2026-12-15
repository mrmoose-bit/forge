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
