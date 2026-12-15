-- Row Level Security assertions. Any failed assertion raises and aborts.
\set ON_ERROR_STOP on

insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-00000000000a', 'a@example.test'),
  ('00000000-0000-4000-8000-00000000000b', 'b@example.test');

do $$ begin
  assert (select count(*) from public.profiles) = 2, 'profiles should be created on signup';
end $$;

-- ---- user A creates a project, conversation, message, session ----------------
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000000a', false);

insert into public.projects (id, name) values ('10000000-0000-4000-8000-000000000001', 'A project');
insert into public.conversations (id, project_id) values
  ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001');
insert into public.messages (conversation_id, project_id, role, content) values
  ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'user', 'Build a todo app');
insert into public.generation_sessions (id, project_id, prompt) values
  ('30000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'Build a todo app');
insert into public.project_files (project_id, path, content, sha256, size_bytes) values
  ('10000000-0000-4000-8000-000000000001', 'src/app.tsx', 'x', repeat('a', 64), 1);

do $$ begin
  assert (select count(*) from public.projects) = 1, 'A sees own project';
  assert (select owner_id from public.projects limit 1) = '00000000-0000-4000-8000-00000000000a', 'owner defaults to auth.uid()';
end $$;

-- A cannot forge assistant messages or non-QUEUED sessions.
do $$ begin
  begin
    insert into public.messages (conversation_id, project_id, role, content) values
      ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'assistant', 'fake');
    raise exception 'A inserted an assistant message';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.generation_sessions (project_id, prompt, state) values
      ('10000000-0000-4000-8000-000000000001', 'x', 'READY');
    raise exception 'A inserted a READY session';
  exception when insufficient_privilege then null;
  end;
end $$;

-- A cannot change session state directly (no update policy).
update public.generation_sessions set state = 'READY';
do $$ begin
  assert (select state from public.generation_sessions limit 1) = 'QUEUED', 'state must not be user-writable';
end $$;

-- Path traversal is rejected by constraint.
do $$ begin
  begin
    insert into public.project_files (project_id, path, content, sha256, size_bytes) values
      ('10000000-0000-4000-8000-000000000001', '../etc/passwd', 'x', repeat('a', 64), 1);
    raise exception 'path traversal accepted';
  exception when check_violation then null;
  end;
end $$;

-- ---- user B ------------------------------------------------------------------
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000000b', false);

do $$ begin
  assert (select count(*) from public.projects) = 0, 'B must not see A projects';
  assert (select count(*) from public.messages) = 0, 'B must not see A messages';
  assert (select count(*) from public.project_files) = 0, 'B must not see A files';
  assert (select count(*) from public.generation_sessions) = 0, 'B must not see A sessions';
  assert (select count(*) from public.profiles) = 1, 'B sees only own profile';
  assert public.request_generation_cancel('30000000-0000-4000-8000-000000000001') = false, 'B cannot cancel A session';
end $$;

update public.projects set name = 'hijacked';
delete from public.projects;

-- B cannot attach rows to A's project by guessing its id.
do $$ begin
  begin
    insert into public.conversations (project_id) values ('10000000-0000-4000-8000-000000000001');
    raise exception 'B attached a conversation to A project';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.projects (owner_id, name) values ('00000000-0000-4000-8000-00000000000a', 'spoof');
    raise exception 'B created a project owned by A';
  exception when insufficient_privilege then null;
  end;
end $$;

-- ---- back to A: data intact, cancel works -------------------------------------
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-00000000000a', false);
do $$ begin
  assert (select name from public.projects where id = '10000000-0000-4000-8000-000000000001') = 'A project', 'B must not modify A project';
  assert public.request_generation_cancel('30000000-0000-4000-8000-000000000001') = true, 'A can request cancel';
  assert (select cancel_requested from public.generation_sessions limit 1), 'cancel flag set';
end $$;

-- ---- anonymous: nothing -------------------------------------------------------
reset role;
set role anon;
select set_config('request.jwt.claim.sub', '', false);
do $$ begin
  begin
    perform count(*) from public.projects;
    raise exception 'anon can read projects';
  exception when insufficient_privilege then null;
  end;
end $$;

reset role;
\o
\echo 'RLS tests passed'
