create extension if not exists "pgcrypto";

create table if not exists public.groups (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  position integer not null default 0,
  deleted_at timestamptz,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create table if not exists public.todos (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  group_id text not null references public.groups(id) on delete cascade,
  title text not null,
  description text,
  high_priority integer not null default 0,
  reminder_at timestamptz,
  recurrence_rule text check (recurrence_rule in ('daily', 'weekly', 'monthly') or recurrence_rule is null),
  recurrence_enabled integer not null default 0,
  next_occurrence_at timestamptz,
  is_completed integer not null default 0,
  completed_at timestamptz,
  position integer not null default 0,
  deleted_at timestamptz,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

alter table public.todos drop column if exists parent_todo_id;
alter table public.todos drop column if exists planning_level;

create table if not exists public.connections (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  name text,
  kind text not null default 'sequence' check (kind in ('sequence', 'branch', 'dependency', 'related')),
  deleted_at timestamptz,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create table if not exists public.connection_items (
  id text primary key,
  connection_id text not null references public.connections(id) on delete cascade,
  todo_id text not null references public.todos(id) on delete cascade,
  parent_todo_id text,
  position integer not null default 0,
  created_at timestamptz not null default timezone('utc', now()),
  unique (todo_id)
);

alter table public.connection_items add column if not exists parent_todo_id text;

create table if not exists public.activity_logs (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  entity_type text not null,
  entity_id text not null,
  action text not null,
  summary text not null,
  payload_json jsonb,
  created_at timestamptz not null default timezone('utc', now())
);

create index if not exists groups_user_position_idx on public.groups(user_id, position);
create unique index if not exists groups_user_name_unique
on public.groups(user_id, lower(name));
create index if not exists todos_user_group_position_idx on public.todos(user_id, group_id, position);
create index if not exists todos_user_deleted_idx on public.todos(user_id, deleted_at);
create unique index if not exists todos_user_group_title_active_unique
on public.todos(user_id, group_id, lower(title))
where deleted_at is null;
create index if not exists connections_user_created_idx on public.connections(user_id, created_at);
create index if not exists connection_items_connection_position_idx on public.connection_items(connection_id, position);
create index if not exists activity_logs_user_created_idx on public.activity_logs(user_id, created_at desc);

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = timezone('utc', now());
  return new;
end;
$$;

drop trigger if exists touch_groups_updated_at on public.groups;
create trigger touch_groups_updated_at
before update on public.groups
for each row execute procedure public.touch_updated_at();

drop trigger if exists touch_todos_updated_at on public.todos;
create trigger touch_todos_updated_at
before update on public.todos
for each row execute procedure public.touch_updated_at();

drop trigger if exists touch_connections_updated_at on public.connections;
create trigger touch_connections_updated_at
before update on public.connections
for each row execute procedure public.touch_updated_at();

alter table public.groups enable row level security;
alter table public.todos enable row level security;
alter table public.connections enable row level security;
alter table public.connection_items enable row level security;
alter table public.activity_logs enable row level security;

drop policy if exists "groups_select_own" on public.groups;
create policy "groups_select_own" on public.groups
for select using (auth.uid() = user_id);
drop policy if exists "groups_insert_own" on public.groups;
create policy "groups_insert_own" on public.groups
for insert with check (auth.uid() = user_id);
drop policy if exists "groups_update_own" on public.groups;
create policy "groups_update_own" on public.groups
for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "groups_delete_own" on public.groups;
create policy "groups_delete_own" on public.groups
for delete using (auth.uid() = user_id);

drop policy if exists "todos_select_own" on public.todos;
create policy "todos_select_own" on public.todos
for select using (auth.uid() = user_id);
drop policy if exists "todos_insert_own" on public.todos;
create policy "todos_insert_own" on public.todos
for insert with check (auth.uid() = user_id);
drop policy if exists "todos_update_own" on public.todos;
create policy "todos_update_own" on public.todos
for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "todos_delete_own" on public.todos;
create policy "todos_delete_own" on public.todos
for delete using (auth.uid() = user_id);

drop policy if exists "connections_select_own" on public.connections;
create policy "connections_select_own" on public.connections
for select using (auth.uid() = user_id);
drop policy if exists "connections_insert_own" on public.connections;
create policy "connections_insert_own" on public.connections
for insert with check (auth.uid() = user_id);
drop policy if exists "connections_update_own" on public.connections;
create policy "connections_update_own" on public.connections
for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "connections_delete_own" on public.connections;
create policy "connections_delete_own" on public.connections
for delete using (auth.uid() = user_id);

drop policy if exists "connection_items_select_own" on public.connection_items;
create policy "connection_items_select_own" on public.connection_items
for select using (
  exists (
    select 1
    from public.connections c
    where c.id = connection_items.connection_id
      and c.user_id = auth.uid()
  )
);
drop policy if exists "connection_items_insert_own" on public.connection_items;
create policy "connection_items_insert_own" on public.connection_items
for insert with check (
  exists (
    select 1
    from public.connections c
    where c.id = connection_items.connection_id
      and c.user_id = auth.uid()
  )
);
drop policy if exists "connection_items_update_own" on public.connection_items;
create policy "connection_items_update_own" on public.connection_items
for update using (
  exists (
    select 1
    from public.connections c
    where c.id = connection_items.connection_id
      and c.user_id = auth.uid()
  )
)
with check (
  exists (
    select 1
    from public.connections c
    where c.id = connection_items.connection_id
      and c.user_id = auth.uid()
  )
);
drop policy if exists "connection_items_delete_own" on public.connection_items;
create policy "connection_items_delete_own" on public.connection_items
for delete using (
  exists (
    select 1
    from public.connections c
    where c.id = connection_items.connection_id
      and c.user_id = auth.uid()
  )
);

drop policy if exists "activity_logs_select_own" on public.activity_logs;
create policy "activity_logs_select_own" on public.activity_logs
for select using (auth.uid() = user_id);
drop policy if exists "activity_logs_insert_own" on public.activity_logs;
create policy "activity_logs_insert_own" on public.activity_logs
for insert with check (auth.uid() = user_id);

-- GraphPlan node layout, synced per (user, group). Cosmetic, low-stakes data:
-- updated_at is written by the client to drive last-write-wins (no touch
-- trigger here on purpose), and the whole layout is one small JSONB blob.
create table if not exists public.graph_layouts (
  user_id uuid not null references auth.users(id) on delete cascade,
  group_id text not null references public.groups(id) on delete cascade,
  positions jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default timezone('utc', now()),
  primary key (user_id, group_id)
);

alter table public.graph_layouts enable row level security;

drop policy if exists "graph_layouts_select_own" on public.graph_layouts;
create policy "graph_layouts_select_own" on public.graph_layouts
for select using (auth.uid() = user_id);
drop policy if exists "graph_layouts_insert_own" on public.graph_layouts;
create policy "graph_layouts_insert_own" on public.graph_layouts
for insert with check (auth.uid() = user_id);
drop policy if exists "graph_layouts_update_own" on public.graph_layouts;
create policy "graph_layouts_update_own" on public.graph_layouts
for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "graph_layouts_delete_own" on public.graph_layouts;
create policy "graph_layouts_delete_own" on public.graph_layouts
for delete using (auth.uid() = user_id);

-- Live updates between devices: Supabase only broadcasts changes for tables in
-- this publication. Safe to re-run, and a no-op where it was enabled by hand.
do $$
declare
  synced_table text;
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
  foreach synced_table in array array['groups', 'todos', 'connections', 'connection_items', 'activity_logs']
  loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = synced_table
    ) then
      execute format('alter publication supabase_realtime add table public.%I', synced_table);
    end if;
  end loop;
end;
$$;

-- Empties the signed-in user's trash of what has been there for 30 days. The
-- app calls it when it syncs. It runs here because deleting is final: a device
-- with a wrong clock must not decide what has expired. updated_at is set by
-- this server, unlike deleted_at, so an item goes only once both are old.
create or replace function public.purge_expired_trash()
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  cutoff constant timestamptz := now() - interval '30 days';
  expired_todos text[];
  touched_connections text[];
begin
  select coalesce(array_agg(id), '{}') into expired_todos
  from public.todos
  where user_id = auth.uid() and deleted_at < cutoff and updated_at < cutoff;

  with removed as (
    delete from public.connection_items where todo_id = any(expired_todos) returning connection_id
  )
  select coalesce(array_agg(distinct connection_id), '{}') into touched_connections from removed;

  -- A connection needs at least two tasks.
  delete from public.connections c
  where c.id = any(touched_connections)
    and (select count(*) from public.connection_items i where i.connection_id = c.id) < 2;

  delete from public.todos where id = any(expired_todos);

  -- Deleting a group deletes its tasks too, so keep it while any are left.
  delete from public.groups g
  where g.user_id = auth.uid() and g.deleted_at < cutoff and g.updated_at < cutoff
    and not exists (select 1 from public.todos t where t.group_id = g.id);
end;
$$;

revoke execute on function public.purge_expired_trash() from public, anon;
grant execute on function public.purge_expired_trash() to authenticated;
