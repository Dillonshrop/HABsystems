-- HAB fleet simulator schema. Tables are prefixed hab_ so it can share a project with other apps.
-- All access goes through the Next.js server with the service-role key, so RLS is enabled with no policies: the anon key can read or write nothing.

create table if not exists hab_balloons (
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
create index if not exists hab_balloons_status_idx on hab_balloons (status);

create table if not exists hab_track_points (
  balloon_id text not null references hab_balloons (id) on delete cascade,
  t timestamptz not null,
  lat double precision not null,
  lon double precision not null,
  alt real not null,
  vz real not null,
  coarse boolean not null default false,
  primary key (balloon_id, t)
);
create index if not exists hab_track_points_coarse_idx on hab_track_points (balloon_id, t) where coarse;

create table if not exists hab_commands (
  id bigint generated always as identity primary key,
  balloon_id text not null references hab_balloons (id) on delete cascade,
  command jsonb not null,
  created_at timestamptz not null default now(),
  deliver_at timestamptz not null,
  status text not null default 'queued' check (status in ('queued', 'executed', 'cancelled')),
  executed_at timestamptz
);
create index if not exists hab_commands_queued_idx on hab_commands (balloon_id) where status = 'queued';

create table if not exists hab_wind_nodes (
  key text primary key,
  fetched_at timestamptz not null,
  data jsonb not null
);
create index if not exists hab_wind_nodes_fetched_idx on hab_wind_nodes (fetched_at);

create table if not exists hab_meta (
  key text primary key,
  value jsonb
);

create table if not exists hab_locks (
  name text primary key,
  expires_at timestamptz not null
);

-- Atomic lease: returns true if the caller now holds the lock.
create or replace function hab_try_lock(lock_name text, ttl_ms integer)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  got boolean;
begin
  insert into hab_locks (name, expires_at)
  values (lock_name, now() + make_interval(secs => ttl_ms / 1000.0))
  on conflict (name) do update
    set expires_at = excluded.expires_at
    where hab_locks.expires_at < now()
  returning true into got;
  return coalesce(got, false);
end;
$$;
revoke all on function hab_try_lock(text, integer) from public, anon, authenticated;
grant execute on function hab_try_lock(text, integer) to service_role;

alter table hab_balloons enable row level security;
alter table hab_track_points enable row level security;
alter table hab_commands enable row level security;
alter table hab_wind_nodes enable row level security;
alter table hab_meta enable row level security;
alter table hab_locks enable row level security;

-- Housekeeping: old wind data and long-landed tracks.
create or replace function hab_prune_old_data()
returns void
language sql
security definer
set search_path = public
as $$
  delete from hab_wind_nodes where fetched_at < now() - interval '2 days';
  delete from hab_track_points where t < now() - interval '30 days';
$$;
revoke all on function hab_prune_old_data() from public, anon, authenticated;
grant execute on function hab_prune_old_data() to service_role;
