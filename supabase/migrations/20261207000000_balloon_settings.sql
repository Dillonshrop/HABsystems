-- Per-balloon operator settings (prediction horizon, safe-floor override).
alter table public.hab_balloons add column if not exists settings jsonb;
