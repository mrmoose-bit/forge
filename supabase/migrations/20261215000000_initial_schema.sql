-- FORGE initial schema
-- ---------------------------------------------------------------------------
-- Ownership model: every resource hangs off a project, and every project has
-- exactly one owner (auth.users). Row Level Security enforces that users can
-- only see and modify their own data. Pipeline records (sessions, tasks,
-- agent executions, sandbox sessions, build logs, blueprints, versions) are
-- READ-ONLY for end users: they are written by trusted server code (the
-- worker, using the service role) after explicit authorization checks, so a
-- client can never fabricate a "READY" build or a passing test.
-- ---------------------------------------------------------------------------

create extension if not exists pgcrypto;

-- updated_at maintenance --------------------------------------------------
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- profiles ------------------------------------------------------------------
create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text check (display_name is null or char_length(display_name) <= 80),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger profiles_updated_at before update on public.profiles
  for each row execute function public.set_updated_at();

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id) values (new.id) on conflict (id) do nothing;
  return new;
end;
$$;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- projects ------------------------------------------------------------------
create table public.projects (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 120),
  description text not null default '' check (char_length(description) <= 2000),
  project_type text check (project_type in ('web', '3d', 'simulation', 'data', 'hybrid')),
  -- Compact, continuously maintained project memory (purpose, architecture,
  -- implemented features, file index, decisions, recent changes).
  context jsonb not null default '{}'::jsonb,
  current_blueprint_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index projects_owner_updated_idx on public.projects (owner_id, updated_at desc);

create trigger projects_updated_at before update on public.projects
  for each row execute function public.set_updated_at();

-- Ownership helper used by child-table policies. SECURITY DEFINER so the
-- lookup itself is not subject to (recursive) RLS; it only ever answers for
-- the calling user.
create or replace function public.owns_project(target_project_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.projects p
    where p.id = target_project_id and p.owner_id = auth.uid()
  );
$$;

-- project_files ---------------------------------------------------------------
create table public.project_files (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  path text not null check (
    char_length(path) between 1 and 512
    and path !~ '^/'
    and path !~ '(^|/)\.\.(/|$)'
    and path !~ '\\'
    and path !~ '[[:cntrl:]]'
  ),
  -- Small text files are stored inline; large or binary assets live in
  -- Supabase Storage and are referenced by storage_path.
  content text,
  storage_path text,
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes integer not null check (size_bytes >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, path),
  check ((content is not null) <> (storage_path is not null))
);

create trigger project_files_updated_at before update on public.project_files
  for each row execute function public.set_updated_at();

-- blueprints ----------------------------------------------------------------
create table public.blueprints (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  version integer not null check (version >= 1),
  schema_version integer not null default 1,
  parent_id uuid references public.blueprints (id) on delete set null,
  content jsonb not null,
  change_summary text not null default '',
  created_at timestamptz not null default now(),
  unique (project_id, version)
);

create index blueprints_parent_idx on public.blueprints (parent_id);

alter table public.projects
  add constraint projects_current_blueprint_fk
  foreign key (current_blueprint_id) references public.blueprints (id) on delete set null;

create index projects_current_blueprint_idx on public.projects (current_blueprint_id);

-- conversations & messages ----------------------------------------------------
create table public.conversations (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  title text not null default '' check (char_length(title) <= 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index conversations_project_idx on public.conversations (project_id, updated_at desc);

create trigger conversations_updated_at before update on public.conversations
  for each row execute function public.set_updated_at();

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations (id) on delete cascade,
  -- Denormalized for cheap RLS checks; kept consistent by trigger below.
  project_id uuid not null references public.projects (id) on delete cascade,
  role text not null check (role in ('user', 'assistant', 'system', 'tool')),
  content text not null check (char_length(content) <= 100000),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index messages_conversation_idx on public.messages (conversation_id, created_at);
create index messages_project_idx on public.messages (project_id);

create or replace function public.messages_match_conversation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.conversations c
    where c.id = new.conversation_id and c.project_id = new.project_id
  ) then
    raise exception 'message project_id does not match its conversation';
  end if;
  return new;
end;
$$;

create trigger messages_match_conversation before insert or update on public.messages
  for each row execute function public.messages_match_conversation();

-- generation_sessions ---------------------------------------------------------
create table public.generation_sessions (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  created_by uuid not null default auth.uid() references auth.users (id) on delete cascade,
  kind text not null default 'create' check (kind in ('create', 'modify', 'repair')),
  state text not null default 'QUEUED' check (state in (
    'QUEUED', 'ANALYZING', 'PLANNING', 'GENERATING', 'BUILDING', 'TESTING',
    'READY', 'FAILED', 'CANCELLED', 'WAITING_FOR_APPROVAL'
  )),
  prompt text not null check (char_length(prompt) between 1 and 20000),
  -- The user's explicit selection. The router never silently replaces it.
  provider text,
  model text,
  blueprint_id uuid references public.blueprints (id) on delete set null,
  cancel_requested boolean not null default false,
  error jsonb,
  -- Which checks passed/failed: build, runtime, tests, requirements.
  checks jsonb not null default '{}'::jsonb,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index generation_sessions_project_idx on public.generation_sessions (project_id, created_at desc);
create index generation_sessions_active_idx on public.generation_sessions (state)
  where state not in ('READY', 'FAILED', 'CANCELLED');
create index generation_sessions_blueprint_idx on public.generation_sessions (blueprint_id);
create index generation_sessions_created_by_idx on public.generation_sessions (created_by);

create trigger generation_sessions_updated_at before update on public.generation_sessions
  for each row execute function public.set_updated_at();

-- generation_tasks ------------------------------------------------------------
create table public.generation_tasks (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.generation_sessions (id) on delete cascade,
  project_id uuid not null references public.projects (id) on delete cascade,
  key text not null check (char_length(key) between 1 and 100),
  title text not null,
  description text not null default '',
  status text not null default 'pending' check (status in (
    'pending', 'running', 'succeeded', 'failed', 'skipped', 'cancelled'
  )),
  depends_on text[] not null default '{}',
  order_index integer not null default 0,
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 3 check (max_attempts between 1 and 10),
  output jsonb,
  error jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (session_id, key)
);

create index generation_tasks_project_idx on public.generation_tasks (project_id);

create trigger generation_tasks_updated_at before update on public.generation_tasks
  for each row execute function public.set_updated_at();

-- agent_executions --------------------------------------------------------------
create table public.agent_executions (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.generation_sessions (id) on delete cascade,
  task_id uuid references public.generation_tasks (id) on delete set null,
  project_id uuid not null references public.projects (id) on delete cascade,
  role text not null check (role in ('architect', 'planner', 'builder', 'debugger', 'tester', 'conversation')),
  provider text not null,
  model text not null,
  attempt integer not null default 1 check (attempt >= 1),
  status text not null default 'running' check (status in ('running', 'succeeded', 'failed', 'cancelled')),
  input_tokens integer check (input_tokens >= 0),
  output_tokens integer check (output_tokens >= 0),
  latency_ms integer check (latency_ms >= 0),
  -- Structured summary only. Raw prompts/completions are not stored by default.
  summary jsonb not null default '{}'::jsonb,
  error jsonb,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);

create index agent_executions_session_idx on public.agent_executions (session_id, started_at);
create index agent_executions_task_idx on public.agent_executions (task_id);
create index agent_executions_project_idx on public.agent_executions (project_id);

-- sandbox_sessions --------------------------------------------------------------
create table public.sandbox_sessions (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  generation_session_id uuid references public.generation_sessions (id) on delete set null,
  provider text not null,
  external_id text,
  status text not null default 'provisioning' check (status in (
    'provisioning', 'ready', 'running', 'stopped', 'failed', 'terminated'
  )),
  -- Opaque preview handle; resolved to a URL only after an ownership check.
  preview_token_hash text,
  limits jsonb not null default '{}'::jsonb,
  last_heartbeat_at timestamptz,
  created_at timestamptz not null default now(),
  terminated_at timestamptz
);

create index sandbox_sessions_project_idx on public.sandbox_sessions (project_id, created_at desc);
create index sandbox_sessions_generation_idx on public.sandbox_sessions (generation_session_id);
create index sandbox_sessions_live_idx on public.sandbox_sessions (status)
  where status not in ('stopped', 'failed', 'terminated');

-- build_logs --------------------------------------------------------------------
create table public.build_logs (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  sandbox_session_id uuid references public.sandbox_sessions (id) on delete cascade,
  generation_session_id uuid references public.generation_sessions (id) on delete cascade,
  phase text not null check (phase in ('install', 'build', 'test', 'run', 'validate', 'system')),
  stream text not null check (stream in ('stdout', 'stderr', 'system')),
  seq integer not null check (seq >= 0),
  line text not null check (char_length(line) <= 16000),
  created_at timestamptz not null default now()
);

create index build_logs_sandbox_idx on public.build_logs (sandbox_session_id, seq);
create index build_logs_generation_idx on public.build_logs (generation_session_id, seq);
create index build_logs_project_idx on public.build_logs (project_id);

-- project_versions ------------------------------------------------------------
create table public.project_versions (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  version integer not null check (version >= 1),
  label text not null default '' check (char_length(label) <= 200),
  blueprint_id uuid references public.blueprints (id) on delete set null,
  generation_session_id uuid references public.generation_sessions (id) on delete set null,
  -- { "path": "sha256", ... } — content-addressed snapshot of the file tree.
  file_manifest jsonb not null default '{}'::jsonb,
  snapshot_storage_path text,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  unique (project_id, version)
);

create index project_versions_blueprint_idx on public.project_versions (blueprint_id);
create index project_versions_generation_idx on public.project_versions (generation_session_id);
create index project_versions_created_by_idx on public.project_versions (created_by);

-- provider_preferences ----------------------------------------------------------
-- Preferences only. API keys are NEVER stored here (see docs/SANDBOX_SECURITY.md
-- and docs/AI_SYSTEM.md for the credential model).
create table public.provider_preferences (
  user_id uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  default_provider text check (default_provider in ('gemini', 'groq', 'ollama')),
  default_model text check (default_model is null or char_length(default_model) <= 200),
  -- Optional per-agent-role overrides: { "builder": { "provider": "...", "model": "..." } }
  role_overrides jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create trigger provider_preferences_updated_at before update on public.provider_preferences
  for each row execute function public.set_updated_at();

-- Row Level Security -------------------------------------------------------------
alter table public.profiles enable row level security;
alter table public.projects enable row level security;
alter table public.project_files enable row level security;
alter table public.blueprints enable row level security;
alter table public.conversations enable row level security;
alter table public.messages enable row level security;
alter table public.generation_sessions enable row level security;
alter table public.generation_tasks enable row level security;
alter table public.agent_executions enable row level security;
alter table public.sandbox_sessions enable row level security;
alter table public.build_logs enable row level security;
alter table public.project_versions enable row level security;
alter table public.provider_preferences enable row level security;

-- profiles: own row
create policy profiles_select_own on public.profiles for select to authenticated
  using (id = (select auth.uid()));
create policy profiles_update_own on public.profiles for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

-- projects: full CRUD on own projects
create policy projects_select_own on public.projects for select to authenticated
  using (owner_id = (select auth.uid()));
create policy projects_insert_own on public.projects for insert to authenticated
  with check (owner_id = (select auth.uid()));
create policy projects_update_own on public.projects for update to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
create policy projects_delete_own on public.projects for delete to authenticated
  using (owner_id = (select auth.uid()));

-- project_files: owners may read and edit files directly
create policy project_files_select on public.project_files for select to authenticated
  using (public.owns_project(project_id));
create policy project_files_insert on public.project_files for insert to authenticated
  with check (public.owns_project(project_id));
create policy project_files_update on public.project_files for update to authenticated
  using (public.owns_project(project_id)) with check (public.owns_project(project_id));
create policy project_files_delete on public.project_files for delete to authenticated
  using (public.owns_project(project_id));

-- conversations: owners read/create/rename
create policy conversations_select on public.conversations for select to authenticated
  using (public.owns_project(project_id));
create policy conversations_insert on public.conversations for insert to authenticated
  with check (public.owns_project(project_id));
create policy conversations_update on public.conversations for update to authenticated
  using (public.owns_project(project_id)) with check (public.owns_project(project_id));
create policy conversations_delete on public.conversations for delete to authenticated
  using (public.owns_project(project_id));

-- messages: owners read; owners may only author 'user' messages
create policy messages_select on public.messages for select to authenticated
  using (public.owns_project(project_id));
create policy messages_insert_user on public.messages for insert to authenticated
  with check (public.owns_project(project_id) and role = 'user');

-- generation_sessions: owners read; owners may enqueue (QUEUED only)
create policy generation_sessions_select on public.generation_sessions for select to authenticated
  using (public.owns_project(project_id));
create policy generation_sessions_insert on public.generation_sessions for insert to authenticated
  with check (
    public.owns_project(project_id)
    and created_by = (select auth.uid())
    and state = 'QUEUED'
    and cancel_requested = false
    and started_at is null
    and finished_at is null
    and error is null
    and checks = '{}'::jsonb
  );

-- Read-only pipeline records for owners.
create policy generation_tasks_select on public.generation_tasks for select to authenticated
  using (public.owns_project(project_id));
create policy agent_executions_select on public.agent_executions for select to authenticated
  using (public.owns_project(project_id));
create policy sandbox_sessions_select on public.sandbox_sessions for select to authenticated
  using (public.owns_project(project_id));
create policy build_logs_select on public.build_logs for select to authenticated
  using (public.owns_project(project_id));
create policy blueprints_select on public.blueprints for select to authenticated
  using (public.owns_project(project_id));
create policy project_versions_select on public.project_versions for select to authenticated
  using (public.owns_project(project_id));

-- provider_preferences: own row
create policy provider_preferences_select on public.provider_preferences for select to authenticated
  using (user_id = (select auth.uid()));
create policy provider_preferences_insert on public.provider_preferences for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy provider_preferences_update on public.provider_preferences for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy provider_preferences_delete on public.provider_preferences for delete to authenticated
  using (user_id = (select auth.uid()));

-- Cancellation is the one state change a user may request on a pipeline
-- record. It only sets a flag; the worker observes it and performs the
-- transition to CANCELLED, so state stays system-authored.
create or replace function public.request_generation_cancel(target_session_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  updated integer;
begin
  update public.generation_sessions s
     set cancel_requested = true
   where s.id = target_session_id
     and s.state not in ('READY', 'FAILED', 'CANCELLED')
     and exists (
       select 1 from public.projects p
       where p.id = s.project_id and p.owner_id = auth.uid()
     );
  get diagnostics updated = row_count;
  return updated > 0;
end;
$$;

revoke all on function public.request_generation_cancel(uuid) from public;
grant execute on function public.request_generation_cancel(uuid) to authenticated;
revoke all on function public.owns_project(uuid) from public;
grant execute on function public.owns_project(uuid) to authenticated;

-- Anonymous users get nothing.
revoke all on all tables in schema public from anon;
