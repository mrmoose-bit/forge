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
