-- Schema for the Delegation Skill voice app (app/).
-- Run once in the Supabase SQL editor of a new project.

-- ---------------------------------------------------------------- profiles
create table if not exists public.profiles (
  id           uuid primary key references auth.users (id) on delete cascade,
  email        text,
  display_name text not null,
  handle       text not null,
  avatar_url   text,
  created_at   timestamptz not null default now()
);

alter table public.profiles enable row level security;

drop policy if exists "signed-in users can see everyone" on public.profiles;
create policy "signed-in users can see everyone" on public.profiles
  for select to authenticated using (true);

drop policy if exists "users edit their own profile" on public.profiles;
create policy "users edit their own profile" on public.profiles
  for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

-- Create a profile whenever someone signs up with Google or GitHub.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  meta jsonb := coalesce(new.raw_user_meta_data, '{}'::jsonb);
begin
  insert into public.profiles (id, email, display_name, handle, avatar_url)
  values (
    new.id,
    new.email,
    coalesce(meta->>'full_name', meta->>'name', meta->>'user_name', split_part(new.email, '@', 1)),
    lower(regexp_replace(coalesce(meta->>'user_name', meta->>'preferred_username', split_part(new.email, '@', 1)), '[^a-zA-Z0-9]', '', 'g')),
    coalesce(meta->>'avatar_url', meta->>'picture')
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ------------------------------------------------------------------- tasks
create table if not exists public.tasks (
  id           uuid primary key default gen_random_uuid(),
  delegator_id uuid not null references public.profiles (id) on delete cascade,
  assignee_id  uuid not null references public.profiles (id) on delete cascade,
  title        text not null check (char_length(title) between 1 and 300),
  transcript   text,
  packet       jsonb,               -- hand-off packet (skill/references/delegation-protocol.md)
  status       text not null default 'pending'
               check (status in ('pending', 'accepted', 'declined', 'completed', 'cancelled')),
  done_when      text,               -- what the screen shows when the task is finished (sent to the judge)
  activity       text,               -- latest "what's on screen" from the vision model
  progress       int not null default 0 check (progress between 0 and 100),
  evidence       text,               -- why the model judged the task done
  evidence_image text,               -- final screen frame (JPEG data URL) shown to the delegator
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  check (delegator_id <> assignee_id)
);

-- Upgrading an existing project: add columns introduced after the first release.
alter table public.tasks add column if not exists done_when text check (char_length(done_when) <= 500);

create index if not exists tasks_assignee_idx  on public.tasks (assignee_id, created_at desc);
create index if not exists tasks_delegator_idx on public.tasks (delegator_id, created_at desc);

alter table public.tasks enable row level security;

drop policy if exists "parties can read their tasks" on public.tasks;
create policy "parties can read their tasks" on public.tasks
  for select to authenticated
  using (auth.uid() in (delegator_id, assignee_id));

drop policy if exists "users delegate as themselves" on public.tasks;
create policy "users delegate as themselves" on public.tasks
  for insert to authenticated
  with check (delegator_id = auth.uid() and status = 'pending');

drop policy if exists "parties can update their tasks" on public.tasks;
create policy "parties can update their tasks" on public.tasks
  for update to authenticated
  using (auth.uid() in (delegator_id, assignee_id))
  with check (auth.uid() in (delegator_id, assignee_id));

-- Who may move a task to which status:
--   assignee:  pending -> accepted | declined,  accepted -> completed
--   delegator: pending | accepted -> cancelled
-- Nobody may change who the task is between or what it asks for.
create or replace function public.guard_task_update()
returns trigger language plpgsql as $$
declare
  me uuid := auth.uid();
begin
  if new.delegator_id <> old.delegator_id or new.assignee_id <> old.assignee_id
     or new.title <> old.title or new.created_at <> old.created_at
     or new.packet is distinct from old.packet or new.transcript is distinct from old.transcript
     or new.done_when is distinct from old.done_when then
    raise exception 'task details cannot be changed';
  end if;

  if new.status <> old.status then
    if me = old.assignee_id and (
         (old.status = 'pending'  and new.status in ('accepted', 'declined')) or
         (old.status = 'accepted' and new.status = 'completed')) then
      null;
    elsif me = old.delegator_id and old.status in ('pending', 'accepted') and new.status = 'cancelled' then
      null;
    else
      raise exception 'not allowed to move task from % to %', old.status, new.status;
    end if;
  end if;

  -- Screen-reading results are written by the assignee's browser while the task is in progress.
  if (new.activity, new.progress, new.evidence, new.evidence_image) is distinct from
     (old.activity, old.progress, old.evidence, old.evidence_image)
     and not (me = old.assignee_id and old.status = 'accepted') then
    raise exception 'only the assignee can report progress on an accepted task';
  end if;
  if length(coalesce(new.evidence_image, '')) > 600000 then
    raise exception 'evidence image too large';
  end if;

  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists guard_task_update on public.tasks;
create trigger guard_task_update
  before update on public.tasks
  for each row execute function public.guard_task_update();

-- ---------------------------------------------------------------- realtime
-- Lets the app push "new task" / "task done" notifications instantly.
do $$
begin
  alter publication supabase_realtime add table public.tasks;
exception when duplicate_object then null;
end $$;

do $$
begin
  alter publication supabase_realtime add table public.profiles;
exception when duplicate_object then null;
end $$;
