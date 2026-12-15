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

## Known gaps (tracked in ROADMAP.md)

* Rate limiting is per process and covers only the provider health/model
  endpoints. A distributed limiter arrives with the generation endpoints (M2).
* Provider diagnostics (upstream error bodies) are logged. They contain no
  keys, but do contain vendor error text. Review before shipping logs to
  third parties.
* No CSP yet (to be added once preview origins are defined, M4).
* Supabase email confirmation is disabled in local config for development;
  enable it for any shared deployment.
