# Database

PostgreSQL via Supabase. Schema: `supabase/migrations/`. Tests: `tests/db/`.

## Tables

| Table | Purpose | User access (RLS) |
| --- | --- | --- |
| `profiles` | One row per auth user (created by trigger on signup). | read/update own |
| `projects` | Project metadata, compact `context` memory, `current_blueprint_id`. | full CRUD on own |
| `project_files` | Current file tree. Inline `content` for text, `storage_path` for large/binary (exactly one). Path CHECK blocks traversal. | full CRUD via project ownership |
| `blueprints` | Versioned, schema-versioned blueprint JSON; `parent_id` chains versions. | read |
| `conversations` | Conversation threads per project. | CRUD |
| `messages` | Messages; `project_id` denormalized for RLS and kept consistent by trigger. | read; insert `role='user'` only |
| `generation_sessions` | The queue + lifecycle of one generation. State machine enforced by trigger; lease columns (`lease_token`, `locked_by`, `lease_expires_at`, `heartbeat_at`), `attempt_count`/`max_attempts`, `cancel_requested`, `review_blueprint`/`approved_at`, `analysis`, `blueprint_id`, `plan_id`, `error`, `last_event_seq`. | read; insert `QUEUED` only (system columns reset by trigger); cancel/approve via functions |
| `implementation_plans` | Validated plan JSON, versioned per project, linked to its blueprint and session. | read |
| `generation_tasks` | One row per planned task: key, type, complexity, `depends_on`, expected outputs, acceptance criteria, `blueprint_refs`, `parallel_group`, status, attempts. | read |
| `generation_events` | Append-only progress events, gapless `seq` per session, bounded message/data. | read |
| `rate_limit_buckets` | Fixed-window counters `(subject, bucket, window_start)`; subject is the user id. | none (functions only) |
| `agent_executions` | One row per role invocation: provider, model, tokens, latency, outcome. | read |
| `sandbox_sessions` | Sandbox lifecycle, limits, heartbeat, hashed preview token. | read |
| `build_logs` | Ordered stdout/stderr/system lines per phase. | read |
| `project_versions` | Content-addressed manifests (path → sha256) for compare/restore. | read |
| `provider_preferences` | Default provider/model + per-role overrides. **Never keys.** | CRUD own |

(16 tables.) All primary keys are UUIDs. Every foreign key has an index. Every child of
`projects` cascades on project delete.

## Ownership

`public.owns_project(uuid)` (SECURITY DEFINER, `search_path=''`) answers
"does `auth.uid()` own this project?" and is used by child-table policies.
Writes to pipeline tables are performed by the worker with the service role,
after the worker has itself verified ownership.

## Orchestration functions and triggers (M2)

| Object | Purpose |
| --- | --- |
| `generation_transition_allowed(from, to)` | The state table; mirrors `SESSION_TRANSITIONS` (tested pair by pair). |
| `generation_sessions_before_insert` | Resets system-managed columns on insert, so users cannot pre-set leases, attempts or results. |
| `generation_sessions_validate_transition` | Rejects invalid transitions, stamps `started_at`/`finished_at`, clears leases on terminal states. |
| `generation_sessions_after_insert` / `_after_transition` | Append `request.received` / `state.changed` events in the same transaction. |
| `append_generation_event(session, type, level, message, data)` | Service-only; increments `last_event_seq` under the row lock (gapless, concurrent-safe). |
| `request_generation_cancel(session)` | Owner only. Sets `cancel_requested`, appends an event; cancels immediately when no worker holds a live lease (`QUEUED`, `WAITING_FOR_APPROVAL`). Returns false for terminal sessions. |
| `approve_generation_blueprint(session)` | Owner only, `WAITING_FOR_APPROVAL` only; sets `approved_at`, resets attempts, appends an event. |
| `consume_rate_limit(bucket, limit, window)` | Authenticated callers; keyed on `auth.uid()` (never a client-supplied id). Atomic upsert; returns `{allowed, limit, remaining, retryAfterMs}`. |
| `consume_rate_limit_internal(user, …)` | Service-only variant used by the worker for the AI-call budget. |

Constraints: one active (non-terminal) session per project (partial unique
index), `READY` requires `blueprint_id` and `plan_id`, and event types are
pattern-checked. The worker connects directly (`DATABASE_URL`). Every write it
makes during a run is conditioned on its `lease_token` (fencing).

## Applying migrations

* Local stack: `npx supabase start` (Docker), then `npx supabase db reset`.
* Hosted: `npx supabase link --project-ref <ref>` then `npx supabase db push`.

## Testing migrations

```bash
pnpm test:db                                   # throwaway local Postgres + auth stub
SUPABASE_PG_URL=postgres://… pnpm test:db      # disposable supabase/postgres instance
```

Both modes then run the integration suite (`apps/*/src/**/*.int.test.ts`,
34 tests): the transition matrix against the TS table, event ordering under
concurrency, constraint enforcement, RLS on new tables, cancel/approve
functions, the rate limiter under 60 concurrent calls, and the worker
end to end (claims, fencing, recovery, cancellation, timeouts, approval).

The SQL suite asserts: tenant isolation for reads/updates/deletes, no attaching
rows to another user's project, owner spoofing rejected, users cannot author
assistant messages or non-QUEUED sessions or change session state, cancel
works only for the owner, path traversal rejected, anon has no access.

## Conventions

* New tables: enable RLS in the same migration; add a test to `10_rls_test.sql`.
* Use transactions for multi-row metadata changes (worker side).
* Never store secrets in ordinary tables.
