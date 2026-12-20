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
  -- Spec (set by the delegator when delegating; fixed afterwards)
  project        text check (char_length(project) <= 80),               -- project / board the task belongs to (delegator may re-file it)
  checklist      jsonb,              -- ["verifiable outcome", ...] the judge checks one by one
  estimate_min   int check (estimate_min between 1 and 10000),                -- planned effort in minutes, for velocity and estimate accuracy
  calibration    boolean not null default false,  -- deliberate fake, seeded to teach the judge what failure looks like
  integration    jsonb,              -- { provider, kind, params, taskId }: a task on a site that needs a sign-in, done in the cloud browser (app/js/integrations.js)
  source         jsonb,              -- { kind: 'a2a' | 'agent_card', to_agent, caller_agent: { name, url }, context_id }: delegated agent to agent
  -- Capture (written by the assignee's browser while working)
  checklist_result jsonb,            -- [{ "met": bool, "evidence": text }] per checklist item, latest verdict
  trace          jsonb,              -- verdict timeline [{ t, activity, progress, completed, confidence }]
  active_seconds int not null default 0,  -- time the screen was being shared and judged
  confidence     real,               -- judge confidence at completion
  low_confidence boolean not null default false,  -- completed on repeated mid-confidence verdicts: review carefully
  training_opt_in boolean not null default false, -- assignee agreed to keep frames for training (separate, paid opt-in)
  work_method    text check (work_method in ('manual', 'ai', 'ai_assisted')),  -- done by hand, by the assignee's AI agent, or both
  ai_usage       jsonb,              -- { person, ai, pages, runs, input_tokens, output_tokens, model }: actions and agent tokens
  integration_state jsonb,           -- not used since API checks were replaced by the cloud browser; kept so existing databases still match
  -- Label (human review of the judge's "done")
  review         text check (review in ('approved', 'rejected', 'disputed')),
  reviews        jsonb not null default '[]'::jsonb,  -- append-only log [{ at, by, verdict, item, note }]
  -- Timing, set by the database (see guard_task_update), never trusted from clients
  accepted_at    timestamptz,
  completed_at   timestamptz,
  reviewed_at    timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  check (delegator_id <> assignee_id)
);

-- Upgrading an existing project: add columns introduced after the first release.
alter table public.tasks add column if not exists done_when text check (char_length(done_when) <= 500);
alter table public.tasks add column if not exists project text check (char_length(project) <= 80);
alter table public.tasks add column if not exists checklist jsonb;
alter table public.tasks add column if not exists estimate_min int check (estimate_min between 1 and 10000);
alter table public.tasks add column if not exists calibration boolean not null default false;
alter table public.tasks add column if not exists checklist_result jsonb;
alter table public.tasks add column if not exists trace jsonb;
alter table public.tasks add column if not exists active_seconds int not null default 0;
alter table public.tasks add column if not exists confidence real;
alter table public.tasks add column if not exists low_confidence boolean not null default false;
alter table public.tasks add column if not exists training_opt_in boolean not null default false;
alter table public.tasks add column if not exists work_method text check (work_method in ('manual', 'ai', 'ai_assisted'));
alter table public.tasks add column if not exists ai_usage jsonb;
alter table public.tasks add column if not exists integration jsonb;
alter table public.tasks add column if not exists integration_state jsonb;
alter table public.tasks add column if not exists source jsonb;
alter table public.tasks add column if not exists review text check (review in ('approved', 'rejected', 'disputed'));
alter table public.tasks add column if not exists reviews jsonb not null default '[]'::jsonb;
alter table public.tasks add column if not exists accepted_at timestamptz;
alter table public.tasks add column if not exists completed_at timestamptz;
alter table public.tasks add column if not exists reviewed_at timestamptz;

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

-- Who may change what:
--   assignee:  pending -> accepted | declined,  accepted -> completed,
--              completed -> accepted (rework) after a rejection or dispute,
--              review rejected -> disputed
--   delegator: pending | accepted -> cancelled,
--              review a completed task: approved | rejected (also after a dispute)
-- Nobody may change who the task is between or what it asks for.
-- Timing columns are always set here, from the database clock.
create or replace function public.guard_task_update()
returns trigger language plpgsql as $$
declare
  me uuid := auth.uid();
  old_n int := jsonb_array_length(coalesce(old.reviews, '[]'::jsonb));
begin
  -- The A2A server (api/a2a, service role) acts for the delegator who called it: it checked the
  -- caller's agent key first, and like the delegator it can only cancel and review.
  if coalesce(auth.role(), '') = 'service_role' then
    me := old.delegator_id;
  end if;
  if new.delegator_id <> old.delegator_id or new.assignee_id <> old.assignee_id
     or new.title <> old.title or new.created_at <> old.created_at
     or new.packet is distinct from old.packet or new.transcript is distinct from old.transcript
     or new.done_when is distinct from old.done_when or new.checklist is distinct from old.checklist
     or new.estimate_min is distinct from old.estimate_min or new.calibration <> old.calibration
     or new.integration is distinct from old.integration or new.source is distinct from old.source then
    raise exception 'task details cannot be changed';
  end if;
  if new.project is distinct from old.project and me <> old.delegator_id then
    raise exception 'only the delegator can move a task to another project';
  end if;

  -- Status transitions
  if new.status <> old.status then
    if me = old.assignee_id and (
         (old.status = 'pending'  and new.status in ('accepted', 'declined')) or
         (old.status = 'accepted' and new.status = 'completed') or
         (old.status = 'completed' and new.status = 'accepted' and old.review in ('rejected', 'disputed'))) then
      null;
    elsif me = old.delegator_id and old.status in ('pending', 'accepted') and new.status = 'cancelled' then
      null;
    else
      raise exception 'not allowed to move task from % to %', old.status, new.status;
    end if;
  end if;

  -- Review labels
  if new.review is distinct from old.review then
    if new.status = 'accepted' and old.status = 'completed' and new.review is not distinct from old.review then
      null;
    elsif old.status = 'completed' and new.status = 'completed' and me = old.delegator_id
          and new.review in ('approved', 'rejected') and old.review is distinct from 'approved' then
      null;
    elsif old.status = 'completed' and new.status = 'completed' and me = old.assignee_id
          and old.review = 'rejected' and new.review = 'disputed' then
      null;
    elsif old.status = 'accepted' and new.status = 'completed' and new.review is null then
      null; -- a resubmission after rework clears the previous verdict
    else
      raise exception 'review change not allowed';
    end if;
  end if;
  -- The review log only grows, and earlier entries never change.
  if jsonb_array_length(coalesce(new.reviews, '[]'::jsonb)) < old_n
     or (old_n > 0 and (select jsonb_agg(e order by i) from jsonb_array_elements(new.reviews) with ordinality x(e, i) where i <= old_n)
         is distinct from old.reviews) then
    raise exception 'review history is append-only';
  end if;

  -- Screen-reading results are written by the assignee's browser while the task is in progress.
  if (new.activity, new.progress, new.evidence, new.evidence_image, new.checklist_result, new.trace,
      new.active_seconds, new.confidence, new.low_confidence, new.training_opt_in, new.work_method, new.ai_usage, new.integration_state) is distinct from
     (old.activity, old.progress, old.evidence, old.evidence_image, old.checklist_result, old.trace,
      old.active_seconds, old.confidence, old.low_confidence, old.training_opt_in, old.work_method, old.ai_usage, old.integration_state)
     and not (me = old.assignee_id and old.status = 'accepted') then
    raise exception 'only the assignee can report progress on an accepted task';
  end if;
  if length(coalesce(new.ai_usage::text, '')) > 2000 then
    raise exception 'ai_usage too large';
  end if;
  if length(coalesce(new.integration_state::text, '')) > 100000 then
    raise exception 'integration_state too large';
  end if;
  if length(coalesce(new.evidence_image, '')) > 600000 or length(coalesce(new.trace::text, '')) > 200000 then
    raise exception 'evidence too large';
  end if;

  -- Timing from the database clock
  if new.status = 'accepted' and old.status = 'pending' then new.accepted_at := now(); else new.accepted_at := old.accepted_at; end if;
  if new.status = 'completed' and old.status <> 'completed' then new.completed_at := now(); else new.completed_at := old.completed_at; end if;
  if new.review is distinct from old.review and new.review is not null then new.reviewed_at := now(); else new.reviewed_at := old.reviewed_at; end if;

  new.updated_at := now();
  return new;
end;
$$;

-- Inserted tasks start clean: no results, labels or timing supplied by the client.
create or replace function public.guard_task_insert()
returns trigger language plpgsql as $$
begin
  if length(coalesce(new.integration::text, '')) > 4000 or length(coalesce(new.source::text, '')) > 4000 then
    raise exception 'integration or source too large';
  end if;
  new.checklist_result := null; new.trace := null; new.active_seconds := 0; new.confidence := null;
  new.low_confidence := false; new.training_opt_in := false; new.work_method := null; new.ai_usage := null; new.integration_state := null; new.review := null; new.reviews := '[]'::jsonb;
  new.accepted_at := null; new.completed_at := null; new.reviewed_at := null;
  new.activity := null; new.progress := 0; new.evidence := null; new.evidence_image := null;
  return new;
end;
$$;

drop trigger if exists guard_task_insert on public.tasks;
create trigger guard_task_insert
  before insert on public.tasks
  for each row execute function public.guard_task_insert();

drop trigger if exists guard_task_update on public.tasks;
create trigger guard_task_update
  before update on public.tasks
  for each row execute function public.guard_task_update();

-- -------------------------------------------------------------- task frames
-- Screen frames kept for training the judge, ONLY when the assignee opted in for that task.
create table if not exists public.task_frames (
  task_id uuid not null references public.tasks (id) on delete cascade,
  idx     int not null check (idx between 0 and 199),
  t_ms    int not null,             -- milliseconds since screen sharing started (same clock as tasks.trace)
  image   text not null check (length(image) <= 200000),  -- small JPEG data URL
  primary key (task_id, idx)
);

alter table public.task_frames enable row level security;

drop policy if exists "parties can read frames" on public.task_frames;
create policy "parties can read frames" on public.task_frames
  for select to authenticated
  using (exists (select 1 from public.tasks t where t.id = task_id and auth.uid() in (t.delegator_id, t.assignee_id)));

drop policy if exists "opted-in assignee uploads frames" on public.task_frames;
create policy "opted-in assignee uploads frames" on public.task_frames
  for insert to authenticated
  with check (exists (select 1 from public.tasks t where t.id = task_id and t.assignee_id = auth.uid()
                      and t.training_opt_in and t.status = 'accepted'));

drop policy if exists "assignee can delete own frames" on public.task_frames;
create policy "assignee can delete own frames" on public.task_frames
  for delete to authenticated
  using (exists (select 1 from public.tasks t where t.id = task_id and t.assignee_id = auth.uid()));

-- ------------------------------------------------------------ agent cards
-- Each person can publish an agent card (A2A protocol): other agents find it at
-- /agents/<handle>/.well-known/agent-card.json and delegate tasks to its owner through /api/a2a/<handle>.
create table if not exists public.agents (
  owner_id    uuid primary key references public.profiles (id) on delete cascade,
  handle      text not null unique check (handle ~ '^[a-z0-9][a-z0-9-]{1,39}$'),
  name        text not null check (char_length(name) between 1 and 80),
  description text check (char_length(description) <= 600),
  skills      jsonb not null default '[]'::jsonb check (jsonb_typeof(skills) = 'array' and length(skills::text) <= 8000),
  accepting   boolean not null default true,  -- takes delegations from other agents
  listed      boolean not null default true,  -- shown in the site's agent directory
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

alter table public.agents enable row level security;

drop policy if exists "anyone can read listed agent cards" on public.agents;
create policy "anyone can read listed agent cards" on public.agents
  for select using (listed or owner_id = auth.uid());

drop policy if exists "owners manage their agent card" on public.agents;
create policy "owners manage their agent card" on public.agents
  for all to authenticated using (owner_id = auth.uid()) with check (owner_id = auth.uid());

-- Keys an owner gives their own agents to call other agents through this site. Only a hash is stored;
-- the key itself is shown once, when it is made in the app.
create table if not exists public.agent_keys (
  id           uuid primary key default gen_random_uuid(),
  owner_id     uuid not null references public.profiles (id) on delete cascade,
  label        text check (char_length(label) <= 80),
  key_hash     text not null unique check (key_hash ~ '^[0-9a-f]{64}$'),
  created_at   timestamptz not null default now(),
  last_used_at timestamptz
);

alter table public.agent_keys enable row level security;

drop policy if exists "owners manage their agent keys" on public.agent_keys;
create policy "owners manage their agent keys" on public.agent_keys
  for all to authenticated using (owner_id = auth.uid()) with check (owner_id = auth.uid());

-- ------------------------------------------------------------- portability
-- What carries over between devices, recorders and sites (see portable.md).

-- The person's memory: interests imported from a chatbot export (app/js/memory.js), kept with the
-- account instead of one browser.
create table if not exists public.memories (
  user_id    uuid primary key references public.profiles (id) on delete cascade,
  profile    jsonb not null check (length(profile::text) <= 200000),
  updated_at timestamptz not null default now()
);
alter table public.memories enable row level security;
drop policy if exists "owners manage their memory" on public.memories;
create policy "owners manage their memory" on public.memories
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Finished tasks brought in from a delegation bundle (another site, or demo mode), kept as history
-- so velocity carries over. Read-only once imported; they never change live tasks.
create table if not exists public.imported_tasks (
  owner_id    uuid not null references public.profiles (id) on delete cascade,
  id          text not null check (char_length(id) <= 100),
  data        jsonb not null check (length(data::text) <= 300000),
  imported_at timestamptz not null default now(),
  primary key (owner_id, id)
);
alter table public.imported_tasks enable row level security;
drop policy if exists "owners read their imported tasks" on public.imported_tasks;
create policy "owners read their imported tasks" on public.imported_tasks
  for select to authenticated using (owner_id = auth.uid());
drop policy if exists "owners import tasks" on public.imported_tasks;
create policy "owners import tasks" on public.imported_tasks
  for insert to authenticated with check (owner_id = auth.uid());
drop policy if exists "owners delete imported tasks" on public.imported_tasks;
create policy "owners delete imported tasks" on public.imported_tasks
  for delete to authenticated using (owner_id = auth.uid());

-- Arbitrary velocity (app/js/arbitrary.js): tasks a model derived from what the person did in the browser
-- while recording was on (the Chrome extension). Nobody delegated them; only the person sees them. The id is
-- made on the device, so re-sending a task is harmless. "removed" keeps a task the person said was wrong
-- out of their velocity.
create table if not exists public.arbitrary_tasks (
  owner_id       uuid not null references public.profiles (id) on delete cascade,
  id             text not null check (char_length(id) <= 100),
  title          text not null check (char_length(title) between 1 and 200),
  category       text not null default 'other' check (char_length(category) <= 40),
  kind           text not null default 'task' check (kind in ('task', 'browsing')),
  completed      boolean not null default false,
  outcome        text check (char_length(outcome) <= 300),
  evidence       text check (char_length(evidence) <= 300),
  estimate_min   integer check (estimate_min between 0 and 480),
  confidence     real check (confidence between 0 and 1),
  active_seconds integer not null default 0 check (active_seconds between 0 and 86400),
  agent_seconds  integer not null default 0 check (agent_seconds between 0 and 86400), -- an agent working for them
  method         text not null default 'manual' check (method in ('manual', 'ai', 'assisted')),
  sites          jsonb not null default '[]'::jsonb check (jsonb_typeof(sites) = 'array' and length(sites::text) <= 2000),
  started_at     timestamptz not null,
  ended_at       timestamptz not null,
  site           text check (char_length(site) <= 120),        -- the host where it was fulfilled
  site_task      text check (char_length(site_task) <= 40),    -- which of that site's tasks it is ('visit' for browsing)
  fulfillment    text check (char_length(fulfillment) <= 300), -- the sign it was fulfilled, or what is missing
  visits         integer check (visits between 0 and 10000),   -- visits to that site in the stretch
  derived_by     text check (char_length(derived_by) <= 80), -- the model, or 'local' without one
  removed        boolean not null default false,
  created_at     timestamptz not null default now(),
  primary key (owner_id, id)
);
-- Tables made before agents were recorded:
alter table public.arbitrary_tasks add column if not exists agent_seconds integer not null default 0 check (agent_seconds between 0 and 86400);
alter table public.arbitrary_tasks add column if not exists method text not null default 'manual' check (method in ('manual', 'ai', 'assisted'));
alter table public.arbitrary_tasks add column if not exists site text check (char_length(site) <= 120);
alter table public.arbitrary_tasks add column if not exists site_task text check (char_length(site_task) <= 40);
alter table public.arbitrary_tasks add column if not exists fulfillment text check (char_length(fulfillment) <= 300);
alter table public.arbitrary_tasks add column if not exists visits integer check (visits between 0 and 10000);
create index if not exists arbitrary_tasks_owner_time on public.arbitrary_tasks (owner_id, started_at desc);
alter table public.arbitrary_tasks enable row level security;
drop policy if exists "owners manage their arbitrary tasks" on public.arbitrary_tasks;
create policy "owners manage their arbitrary tasks" on public.arbitrary_tasks
  for all to authenticated using (owner_id = auth.uid()) with check (owner_id = auth.uid());

-- Device sign-in (api/portable.js): a recorder or other app on the person's computer shows a code,
-- the person approves it in the signed-in app, and the device gets its own session. Server only:
-- no policies, so only the service role reads or writes it.
create table if not exists public.device_logins (
  id          uuid primary key default gen_random_uuid(),
  secret_hash text not null unique check (secret_hash ~ '^[0-9a-f]{64}$'),
  user_code   text not null unique check (user_code ~ '^[A-Z0-9]{4}-[A-Z0-9]{4}$'),
  name        text not null check (char_length(name) between 1 and 80),
  status      text not null default 'pending' check (status in ('pending', 'approved', 'denied', 'used')),
  user_id     uuid references public.profiles (id) on delete cascade,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null default now() + interval '10 minutes'
);
alter table public.device_logins enable row level security;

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
