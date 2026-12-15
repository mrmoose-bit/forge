# Sandbox & Security

Status: **design** for the sandbox (M4); platform security controls listed
under "Implemented" are in place today.

## Threat model

Generated code is **untrusted**: it is produced by a model from user input and
may be adversarial (prompt injection, malicious dependencies). It must not be
able to read platform secrets, reach internal services, affect other tenants,
or exhaust shared resources.

## Rules

1. Generated code never executes in the web or worker process.
2. The host Docker socket is never mounted into any container.
3. Sandboxes run as an unprivileged user with: read-only root filesystem
   (writable `/workspace` + tmpfs), dropped capabilities, `no-new-privileges`,
   seccomp default profile, PID limit, CPU and memory quotas, disk quota, and a
   wall-clock timeout per command and per session.
4. Network egress is denied by default; dependency installation goes through
   an allow-listed registry proxy, then the network is cut before the app runs.
5. The sandbox environment is constructed from an allow-list. No platform env
   vars (keys, service role, DB URLs) are ever passed through.
6. Commands are not free-form: the worker executes named operations
   (`install`, `build`, `test`, `start`) mapped to fixed argv per runtime.
   Anything else is rejected by policy.
7. Previews are served through a gateway that checks project ownership and a
   short-lived signed token (`sandbox_sessions.preview_token_hash`), on a
   separate origin from the platform so preview JS cannot read platform cookies.
8. Abandoned sandboxes are reaped by heartbeat timeout; cancellation kills the
   process group immediately.

## Docker is not enough for production

The local Docker adapter is for development. Containers share the host
kernel; for untrusted multi-tenant workloads use a hardened provider (e.g.
Firecracker microVMs or gVisor) behind the same `SandboxProvider` interface.

## Implemented platform controls (M0)

* Row Level Security on every table; pipeline records are read-only to users
  (tested in `tests/db/10_rls_test.sql`).
* Repositories filter by `owner_id` in addition to RLS; foreign and missing
  ids both return `NOT_FOUND`.
* Server-only configuration; ESLint blocks server modules in components.
* Structured logs with secret redaction; DB/vendor errors not echoed to clients.
* Open-redirect protection on post-login redirects.
* Security headers: `X-Frame-Options: DENY`, `nosniff`, strict referrer policy,
  restrictive permissions policy; `X-Powered-By` disabled.
* Destructive actions require confirmation verified server-side.
* Generic authentication failure messages (no account enumeration).
* (M1) Provider keys are server-only and read at runtime. A canary build
  showed no key in browser bundles or compiled server output. Vendor SDKs are
  server-external, and AI endpoints require sign-in.
* (M1) Provider errors expose only code, message, provider and model to
  clients. Upstream messages go to diagnostics/logs only, and logs carry no
  prompt content.
* (M1) Health and model-list endpoints, which spend the platform's key, are
  rate limited per user.
* (M2) The user's request is passed to models as delimited, untrusted data.
  Model output is only ever *validated data* (blueprint, plan); nothing it
  produces is executed, rendered as HTML or used as a path.
* (M2) Users can only insert `QUEUED` sessions. A trigger resets every
  system-managed column, and another rejects invalid state transitions for
  every role. `READY` requires a stored blueprint and plan.
* (M2) The worker's DB role bypasses RLS, so it re-checks project ownership at
  claim time and fences every write with its lease token. Ownership lookups in
  the web API filter by the authenticated user (never a client-supplied id),
  and foreign ids return `404`.
* (M2) Events are bounded (message ≤ 500 chars, data ≤ 16 KB), pass the
  logger's secret redaction, and contain no prompts or model output. The
  full-stack E2E scanned web/worker logs and bundles: no keys, DB
  credentials, passwords or prompt text.
* (M2) Rate limiting is per user, shared across instances (Postgres), and
  fails closed. Model calls are budgeted per user before they are made.

## Known gaps (tracked in ROADMAP.md)

* Rate limits use fixed windows (bursts of up to 2× at a boundary), and old
  buckets/events are not yet pruned.
* `DATABASE_URL` for the worker is a powerful credential (bypasses RLS). Use a
  dedicated role in production and keep it on the worker host.
* Prompt injection cannot be prevented, only contained: a malicious prompt can
  steer the content of its own blueprint, but that output is validated,
  scoped to the user's own project and never executed in M2.
* Provider diagnostics (upstream error bodies) are logged. They contain no
  keys, but do contain vendor error text. Review before shipping logs to
  third parties.
* No CSP yet (to be added once preview origins are defined, M4).
* Supabase email confirmation is disabled in local config for development;
  enable it for any shared deployment.
