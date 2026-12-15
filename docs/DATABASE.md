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
| `generation_sessions` | The queue + lifecycle of one generation/modification. `checks` records build/runtime/tests/requirements separately. | read; insert `QUEUED` only; cancel via `request_generation_cancel()` |
| `generation_tasks` | Task graph (`depends_on` keys), attempts, bounded `max_attempts`. | read |
| `agent_executions` | One row per role invocation: provider, model, tokens, latency, outcome. | read |
| `sandbox_sessions` | Sandbox lifecycle, limits, heartbeat, hashed preview token. | read |
| `build_logs` | Ordered stdout/stderr/system lines per phase. | read |
| `project_versions` | Content-addressed manifests (path → sha256) for compare/restore. | read |
| `provider_preferences` | Default provider/model + per-role overrides. **Never keys.** | CRUD own |

All primary keys are UUIDs. Every foreign key has an index. Every child of
`projects` cascades on project delete.

## Ownership

`public.owns_project(uuid)` (SECURITY DEFINER, `search_path=''`) answers
"does `auth.uid()` own this project?" and is used by child-table policies.
Writes to pipeline tables are performed by the worker with the service role,
after the worker has itself verified ownership.

## Applying migrations

* Local stack: `npx supabase start` (Docker), then `npx supabase db reset`.
* Hosted: `npx supabase link --project-ref <ref>` then `npx supabase db push`.

## Testing migrations

```bash
pnpm test:db                                   # throwaway local Postgres + auth stub
SUPABASE_PG_URL=postgres://… pnpm test:db      # disposable supabase/postgres instance
```

The suite asserts: tenant isolation for reads/updates/deletes, no attaching
rows to another user's project, owner spoofing rejected, users cannot author
assistant messages or non-QUEUED sessions or change session state, cancel
works only for the owner, path traversal rejected, anon has no access.

## Conventions

* New tables: enable RLS in the same migration; add a test to `10_rls_test.sql`.
* Use transactions for multi-row metadata changes (worker side).
* Never store secrets in ordinary tables.
