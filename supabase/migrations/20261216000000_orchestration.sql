-- FORGE Milestone 2: orchestration engine
-- ---------------------------------------------------------------------------
-- * Session state machine for understanding → blueprint → plan, enforced by
--   a trigger (application code cannot perform an invalid transition).
-- * Worker leases with fencing tokens (safe claiming, abandoned-job recovery).
-- * Persistent, per-session ordered progress events.
-- * Versioned implementation plans and richer task rows.
-- * Shared, atomic rate limiting usable from every web and worker process.
-- All new tables have RLS enabled in this migration; pipeline records stay
-- read-only for end users (ADR-004).
-- ---------------------------------------------------------------------------

-- generation_sessions: M2 states -------------------------------------------------
alter table public.generation_sessions drop constraint generation_sessions_state_check;
alter table public.generation_sessions add constraint generation_sessions_state_check check (state in (
  'QUEUED', 'ANALYZING', 'ARCHITECTING', 'VALIDATING_BLUEPRINT', 'WAITING_FOR_APPROVAL',
  'PLANNING', 'VALIDATING_PLAN', 'READY', 'FAILED', 'CANCELLED'
));

alter table public.generation_sessions
  -- How provider/model were chosen (explicit, user-preference, configured-default, first-configured).
  add column selection_source text check (selection_source in ('explicit', 'user-preference', 'configured-default', 'first-configured')),
  -- Pause after the blueprint for the user's approval before planning.
  add column review_blueprint boolean not null default false,
  add column approved_at timestamptz,
  add column cancel_requested_at timestamptz,
  -- Structured requirements analysis (Architect, step 1).
  add column analysis jsonb,
  add column plan_id uuid,
  -- Worker lease. `lease_token` is a fencing token: every worker write is
  -- conditioned on it, so a worker that lost its lease cannot overwrite a
  -- session another worker has since claimed.
  add column lease_token uuid,
  add column locked_by text check (locked_by is null or char_length(locked_by) <= 200),
  add column lease_expires_at timestamptz,
  add column heartbeat_at timestamptz,
  add column attempt_count integer not null default 0 check (attempt_count >= 0),
  add column max_attempts integer not null default 3 check (max_attempts between 1 and 10),
  -- Last allocated progress-event sequence number (events are gapless per session).
  add column last_event_seq integer not null default 0 check (last_event_seq >= 0);

-- A READY session must have a validated blueprint and plan.
alter table public.generation_sessions add constraint generation_sessions_ready_requires_artifacts
  check (state <> 'READY' or (blueprint_id is not null and plan_id is not null));

-- One active session per project: concurrent generations would race on the
-- project's blueprint and files.
create unique index generation_sessions_one_active_per_project
  on public.generation_sessions (project_id)
  where state not in ('READY', 'FAILED', 'CANCELLED');

create index generation_sessions_claim_idx on public.generation_sessions (created_at)
  where state in ('QUEUED', 'WAITING_FOR_APPROVAL');
create index generation_sessions_lease_idx on public.generation_sessions (lease_expires_at)
  where state in ('ANALYZING', 'ARCHITECTING', 'VALIDATING_BLUEPRINT', 'PLANNING', 'VALIDATING_PLAN');

-- implementation_plans -------------------------------------------------------------
create table public.implementation_plans (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  session_id uuid not null references public.generation_sessions (id) on delete cascade,
  blueprint_id uuid not null references public.blueprints (id) on delete cascade,
  version integer not null check (version >= 1),
  schema_version integer not null,
  content jsonb not null,
  created_at timestamptz not null default now(),
  unique (project_id, version)
);

create index implementation_plans_session_idx on public.implementation_plans (session_id);
create index implementation_plans_blueprint_idx on public.implementation_plans (blueprint_id);

alter table public.generation_sessions
  add constraint generation_sessions_plan_fk foreign key (plan_id)
  references public.implementation_plans (id) on delete set null;
create index generation_sessions_plan_idx on public.generation_sessions (plan_id);

-- generation_tasks: plan linkage and specification fields -------------------------
alter table public.generation_tasks
  add column plan_id uuid references public.implementation_plans (id) on delete cascade,
  add column task_type text check (task_type in (
    'setup', 'architecture', 'data-model', 'state', 'component', 'page', 'feature',
    'integration', 'styling', 'asset', 'runtime', 'testing', 'documentation'
  )),
  add column complexity text check (complexity in ('trivial', 'low', 'medium', 'high')),
  add column expected_outputs jsonb not null default '[]'::jsonb check (jsonb_typeof(expected_outputs) = 'array'),
  add column acceptance_criteria jsonb not null default '[]'::jsonb check (jsonb_typeof(acceptance_criteria) = 'array'),
  add column blueprint_refs text[] not null default '{}',
  -- Parallel group: tasks in the same group have no dependencies on each other.
  add column parallel_group integer check (parallel_group >= 0);

create index generation_tasks_plan_idx on public.generation_tasks (plan_id, order_index);

-- generation_events ----------------------------------------------------------------
create table public.generation_events (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.generation_sessions (id) on delete cascade,
  project_id uuid not null references public.projects (id) on delete cascade,
  seq integer not null check (seq >= 1),
  type text not null check (type ~ '^[a-z]+(\.[a-z_]+)+$' and char_length(type) <= 64),
  level text not null default 'info' check (level in ('info', 'warn', 'error')),
  message text not null check (char_length(message) between 1 and 500),
  -- Structured metadata only (counts, ids, codes). Never prompts, keys or raw model output.
  data jsonb not null default '{}'::jsonb check (jsonb_typeof(data) = 'object' and octet_length(data::text) <= 16384),
  created_at timestamptz not null default now(),
  unique (session_id, seq)
);

create index generation_events_project_idx on public.generation_events (project_id);

-- Appends an event with the next per-session sequence number. The session row
-- lock taken by the UPDATE serializes concurrent appends, so sequence numbers
-- are gapless and strictly ordered per session. Not callable by end users.
create or replace function public.append_generation_event(
  p_session_id uuid,
  p_type text,
  p_level text,
  p_message text,
  p_data jsonb default '{}'::jsonb
) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_seq integer;
  v_project uuid;
begin
  update public.generation_sessions
     set last_event_seq = last_event_seq + 1
   where id = p_session_id
  returning last_event_seq, project_id into v_seq, v_project;
  if v_seq is null then
    raise exception 'generation session % not found', p_session_id using errcode = 'no_data_found';
  end if;
  insert into public.generation_events (session_id, project_id, seq, type, level, message, data)
  values (p_session_id, v_project, v_seq, p_type, p_level, p_message, coalesce(p_data, '{}'::jsonb));
  return v_seq;
end;
$$;

-- State machine -------------------------------------------------------------------
-- Mirrors SESSION_TRANSITIONS in packages/shared/src/domain.ts (kept in sync
-- by tests/integration: every (from, to) pair is checked against both).
create or replace function public.generation_transition_allowed(p_from text, p_to text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case p_from
    when 'QUEUED' then p_to in ('ANALYZING', 'PLANNING', 'WAITING_FOR_APPROVAL', 'FAILED', 'CANCELLED')
    when 'ANALYZING' then p_to in ('ARCHITECTING', 'QUEUED', 'FAILED', 'CANCELLED')
    when 'ARCHITECTING' then p_to in ('VALIDATING_BLUEPRINT', 'QUEUED', 'FAILED', 'CANCELLED')
    when 'VALIDATING_BLUEPRINT' then p_to in ('PLANNING', 'WAITING_FOR_APPROVAL', 'QUEUED', 'FAILED', 'CANCELLED')
    when 'WAITING_FOR_APPROVAL' then p_to in ('PLANNING', 'FAILED', 'CANCELLED')
    when 'PLANNING' then p_to in ('VALIDATING_PLAN', 'QUEUED', 'FAILED', 'CANCELLED')
    when 'VALIDATING_PLAN' then p_to in ('READY', 'QUEUED', 'FAILED', 'CANCELLED')
    else false
  end;
$$;

create or replace function public.generation_sessions_before_insert()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- System-managed columns always start from known values, whoever inserts.
  -- (`state` itself is checked, not rewritten: RLS rejects non-QUEUED inserts
  -- by users, and the READY constraint rejects fabricated completions.)
  new.blueprint_id := null;
  new.plan_id := null;
  new.analysis := null;
  new.approved_at := null;
  new.cancel_requested := false;
  new.cancel_requested_at := null;
  new.lease_token := null;
  new.locked_by := null;
  new.lease_expires_at := null;
  new.heartbeat_at := null;
  new.attempt_count := 0;
  new.max_attempts := 3;
  new.started_at := null;
  new.finished_at := null;
  new.error := null;
  new.checks := '{}'::jsonb;
  new.last_event_seq := 1;
  return new;
end;
$$;

create trigger generation_sessions_before_insert before insert on public.generation_sessions
  for each row execute function public.generation_sessions_before_insert();

create or replace function public.generation_sessions_after_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.generation_events (session_id, project_id, seq, type, level, message, data)
  values (new.id, new.project_id, 1, 'request.received', 'info', 'Request received and queued.',
          jsonb_build_object('provider', new.provider, 'model', new.model, 'reviewBlueprint', new.review_blueprint,
                             'promptLength', char_length(new.prompt)));
  return new;
end;
$$;

create trigger generation_sessions_after_insert after insert on public.generation_sessions
  for each row execute function public.generation_sessions_after_insert();

create or replace function public.generation_sessions_validate_transition()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.state is distinct from old.state then
    if not public.generation_transition_allowed(old.state, new.state) then
      raise exception 'invalid generation session transition % -> %', old.state, new.state
        using errcode = 'check_violation';
    end if;
    new.last_event_seq := old.last_event_seq + 1;
    if old.state = 'QUEUED' and new.started_at is null then
      new.started_at := now();
    end if;
    if new.state in ('READY', 'FAILED', 'CANCELLED') then
      new.finished_at := now();
      new.lease_token := null;
      new.locked_by := null;
      new.lease_expires_at := null;
    elsif new.state in ('QUEUED', 'WAITING_FOR_APPROVAL') then
      -- Nobody holds a session that is waiting to be (re)claimed.
      new.lease_token := null;
      new.locked_by := null;
      new.lease_expires_at := null;
    end if;
  end if;
  return new;
end;
$$;

create trigger generation_sessions_validate_transition before update on public.generation_sessions
  for each row execute function public.generation_sessions_validate_transition();

-- Every state change produces a persisted progress event, atomically.
create or replace function public.generation_sessions_after_transition()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.state is distinct from old.state then
    insert into public.generation_events (session_id, project_id, seq, type, level, message, data)
    values (
      new.id, new.project_id, new.last_event_seq, 'state.changed',
      case new.state when 'FAILED' then 'error' when 'CANCELLED' then 'warn' else 'info' end,
      'State ' || old.state || ' → ' || new.state || '.',
      jsonb_build_object('from', old.state, 'to', new.state)
        || case when new.state = 'FAILED' and new.error ? 'code'
                then jsonb_build_object('errorCode', new.error->>'code') else '{}'::jsonb end
    );
  end if;
  return new;
end;
$$;

create trigger generation_sessions_after_transition after update on public.generation_sessions
  for each row execute function public.generation_sessions_after_transition();

-- Cancellation: users request; the system performs the transition. A session
-- that no worker holds (queued or waiting for approval, no live lease) is
-- cancelled immediately; a running one is cancelled by its worker, which
-- observes the flag and aborts in-flight model calls.
create or replace function public.request_generation_cancel(target_session_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  s public.generation_sessions%rowtype;
begin
  select * into s from public.generation_sessions gs
   where gs.id = target_session_id
     and exists (select 1 from public.projects p where p.id = gs.project_id and p.owner_id = auth.uid())
   for update;
  if not found or s.state in ('READY', 'FAILED', 'CANCELLED') then
    return false;
  end if;
  if not s.cancel_requested then
    update public.generation_sessions
       set cancel_requested = true, cancel_requested_at = now()
     where id = s.id;
    perform public.append_generation_event(s.id, 'cancel.requested', 'warn', 'Cancellation requested.',
                                           jsonb_build_object('state', s.state));
  end if;
  if s.state in ('QUEUED', 'WAITING_FOR_APPROVAL')
     and (s.lease_expires_at is null or s.lease_expires_at < now()) then
    update public.generation_sessions
       set state = 'CANCELLED',
           error = jsonb_build_object('code', 'CANCELLED', 'message', 'Cancelled by the user.', 'stage', s.state)
     where id = s.id;
  end if;
  return true;
end;
$$;

-- Approval of a blueprint (WAITING_FOR_APPROVAL). Makes the session claimable
-- again; the worker performs the transition to PLANNING.
create or replace function public.approve_generation_blueprint(target_session_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  updated integer;
begin
  update public.generation_sessions s
     set approved_at = now(), attempt_count = 0
   where s.id = target_session_id
     and s.state = 'WAITING_FOR_APPROVAL'
     and s.approved_at is null
     and not s.cancel_requested
     and exists (select 1 from public.projects p where p.id = s.project_id and p.owner_id = auth.uid());
  get diagnostics updated = row_count;
  if updated > 0 then
    perform public.append_generation_event(target_session_id, 'approval.granted', 'info',
                                           'Blueprint approved; planning will start.', '{}'::jsonb);
  end if;
  return updated > 0;
end;
$$;

-- Shared rate limiting ---------------------------------------------------------------
-- Fixed-window counters keyed by (subject, bucket), updated with a single
-- atomic upsert. Shared by all web instances and workers because it lives in
-- Postgres. No direct table access for users; only through the functions.
create table public.rate_limit_buckets (
  subject uuid not null,
  bucket text not null check (bucket ~ '^[a-z][a-z0-9:_-]{0,63}$'),
  window_start timestamptz not null,
  count integer not null check (count >= 0),
  primary key (subject, bucket)
);

create or replace function public.consume_rate_limit_internal(
  p_subject uuid,
  p_bucket text,
  p_limit integer,
  p_window_seconds integer
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_start timestamptz;
  v_count integer;
  v_window interval;
begin
  if p_subject is null then
    raise exception 'rate limit subject required' using errcode = 'insufficient_privilege';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 1000000 or p_window_seconds is null
     or p_window_seconds < 1 or p_window_seconds > 86400 then
    raise exception 'invalid rate limit parameters' using errcode = 'invalid_parameter_value';
  end if;
  v_window := make_interval(secs => p_window_seconds);
  insert into public.rate_limit_buckets as b (subject, bucket, window_start, count)
  values (p_subject, p_bucket, clock_timestamp(), 1)
  on conflict (subject, bucket) do update
     set window_start = case when b.window_start + v_window <= clock_timestamp() then clock_timestamp() else b.window_start end,
         count = case when b.window_start + v_window <= clock_timestamp() then 1 else least(b.count + 1, p_limit + 1) end
  returning window_start, count into v_start, v_count;
  return jsonb_build_object(
    'allowed', v_count <= p_limit,
    'limit', p_limit,
    'remaining', greatest(p_limit - v_count, 0),
    'retryAfterMs', case when v_count <= p_limit then 0
                         else greatest(ceil(extract(epoch from (v_start + v_window - clock_timestamp())) * 1000)::integer, 0) end
  );
end;
$$;

-- For signed-in users: the subject is always the caller (auth.uid()), so a
-- user can only ever consume their own budget.
create or replace function public.consume_rate_limit(p_bucket text, p_limit integer, p_window_seconds integer)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select public.consume_rate_limit_internal(auth.uid(), p_bucket, p_limit, p_window_seconds);
$$;

-- Grants -------------------------------------------------------------------------------
alter table public.implementation_plans enable row level security;
alter table public.generation_events enable row level security;
alter table public.rate_limit_buckets enable row level security;

create policy implementation_plans_select on public.implementation_plans for select to authenticated
  using (public.owns_project(project_id));
create policy generation_events_select on public.generation_events for select to authenticated
  using (public.owns_project(project_id));
-- rate_limit_buckets: no policies (no direct access).

revoke all on function public.append_generation_event(uuid, text, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.consume_rate_limit_internal(uuid, text, integer, integer) from public, anon, authenticated;
revoke all on function public.consume_rate_limit(text, integer, integer) from public, anon;
grant execute on function public.consume_rate_limit(text, integer, integer) to authenticated;
revoke all on function public.approve_generation_blueprint(uuid) from public, anon;
grant execute on function public.approve_generation_blueprint(uuid) to authenticated;
revoke all on function public.request_generation_cancel(uuid) from public, anon;
grant execute on function public.request_generation_cancel(uuid) to authenticated;
revoke all on function public.generation_transition_allowed(text, text) from public, anon;
revoke all on function public.generation_sessions_before_insert() from public, anon, authenticated;
revoke all on function public.generation_sessions_after_insert() from public, anon, authenticated;
revoke all on function public.generation_sessions_validate_transition() from public, anon, authenticated;
revoke all on function public.generation_sessions_after_transition() from public, anon, authenticated;
revoke all on public.rate_limit_buckets from anon, authenticated;
revoke all on public.generation_events from anon;
revoke all on public.implementation_plans from anon;
revoke insert, update, delete on public.generation_events from authenticated;
revoke insert, update, delete on public.implementation_plans from authenticated;
