-- Additive migration: retain existing review decisions, monitoring data and APIs.
-- Apply before deploying the live-tracker Edge Function. Only service_role may access tracker state.
alter table public.monitoring_profiles add column if not exists last_sweep_at timestamptz;
create table if not exists public.monitoring_tracker_state (
  id smallint primary key check (id = 1),
  lease_token uuid,
  lease_expires_at timestamptz,
  cycle_started_at timestamptz,
  cycle_cutoff timestamptz,
  snapshot jsonb,
  check ((lease_token is null) = (lease_expires_at is null)),
  check ((cycle_started_at is null) = (cycle_cutoff is null))
);
alter table public.monitoring_tracker_state enable row level security;
revoke all on table public.monitoring_tracker_state from public, anon, authenticated;
grant select, update on table public.monitoring_tracker_state to service_role;
insert into public.monitoring_tracker_state (id) values (1) on conflict (id) do nothing;
