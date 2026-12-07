-- HAB fleet simulator schema. All access goes through the Next.js server with the service-role key,
-- so RLS is enabled with no policies: the anon key can read or write nothing.

create table if not exists balloons (
  id text primary key,
  status text not null,
  launched_at timestamptz not null,
  launch_site jsonb not null,
  params jsonb not null,
  state jsonb not null,
  power jsonb not null,
  last_packet jsonb,
  prediction jsonb,
  soundings jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);
create index if not exists balloons_status_idx on balloons (status);

create table if not exists track_points (
  balloon_id text not null references balloons (id) on delete cascade,
  t timestamptz not null,
  lat double precision not null,
  lon double precision not null,
  alt real not null,
  vz real not null,
  coarse boolean not null default false,
  primary key (balloon_id, t)
);
create index if not exists track_points_coarse_idx on track_points (balloon_id, t) where coarse;

create table if not exists commands (
  id bigint generated always as identity primary key,
  balloon_id text not null references balloons (id) on delete cascade,
  command jsonb not null,
  created_at timestamptz not null default now(),
  deliver_at timestamptz not null,
  status text not null default 'queued' check (status in ('queued', 'executed', 'cancelled')),
  executed_at timestamptz
);
create index if not exists commands_queued_idx on commands (balloon_id) where status = 'queued';

create table if not exists wind_nodes (
  key text primary key,
  fetched_at timestamptz not null,
  data jsonb not null
);
create index if not exists wind_nodes_fetched_idx on wind_nodes (fetched_at);

create table if not exists meta (
  key text primary key,
  value jsonb
);

create table if not exists locks (
  name text primary key,
  expires_at timestamptz not null
);

-- Atomic lease: returns true if the caller now holds the lock.
create or replace function try_lock(lock_name text, ttl_ms integer)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  got boolean;
begin
  insert into locks (name, expires_at)
  values (lock_name, now() + make_interval(secs => ttl_ms / 1000.0))
  on conflict (name) do update
    set expires_at = excluded.expires_at
    where locks.expires_at < now()
  returning true into got;
  return coalesce(got, false);
end;
$$;
revoke all on function try_lock(text, integer) from public, anon, authenticated;

alter table balloons enable row level security;
alter table track_points enable row level security;
alter table commands enable row level security;
alter table wind_nodes enable row level security;
alter table meta enable row level security;
alter table locks enable row level security;

-- Housekeeping: old wind data and long-landed tracks.
create or replace function prune_old_data()
returns void
language sql
security definer
set search_path = public
as $$
  delete from wind_nodes where fetched_at < now() - interval '2 days';
  delete from track_points where t < now() - interval '30 days';
$$;
revoke all on function prune_old_data() from public, anon, authenticated;
