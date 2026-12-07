# HABsystems — live high-altitude balloon fleet simulator

A flight-control web app for a simulated fleet of steerable, long-duration zero-pressure balloons flying
on real numerical weather model data.

- **Truth path:** every balloon flies on the per-level **median** of GFS, ECMWF IFS and ICON, plus any
  high-resolution regional model covering it (HRRR, HRDPS, ICON-D2, AROME, JMA-MSM). The data comes from
  Open-Meteo pressure levels (1000–10 hPa), with bilinear interpolation in space, linear in time, and
  interpolation by geopotential height in the vertical.
- **Prediction:** GFS only. A 24 h full-physics forecast that includes queued commands and the altitude hold,
  plus a spaghetti plot of where the balloon would go if held at 8–22 km.
- **Physics:** U.S. Standard Atmosphere 1976 as the fallback, with model temperature and pressure where
  data exists.
  - Ideal-gas envelope with spill above full volume, buoyancy, drag and added mass.
  - Gas superheat: solar heating by day, IR cooling at night, and adiabatic compression and expansion.
  - Apex valve uses orifice flow; ballast leaves through a sand hopper.
  - RK4 integration at 1 s.
- **Cadence:** the sim ticks every minute (map and telemetry update once a minute). Weather is polled
  every 15 minutes: model run metadata is checked and stale wind nodes are refetched. Commands go out on
  the next simulated satcom pass, at the next whole minute.

## Run locally

```powershell
npm install
npm run dev
```

With no Supabase variables set, state is kept in `.data/db.json`. Page requests run any overdue tick
or weather poll inline, so nothing else needs to run. Tests: `npm test`.

## API

| Method | Path | Body / notes |
| --- | --- | --- |
| POST | `/api/launch` | `{ lat, lon, site?, freeLift?, ballast?, payloadMass?, envelopeMass?, vMax?, gas?, holdAltitude? }` (needs `x-ops-token`) |
| POST | `/api/balloon/{id}/command` | `{type:"vent",seconds}` · `{type:"ballast",grams}` · `{type:"hold",altitude,band?}` · `{type:"release_hold"}` · `{type:"terminate"}` |
| DELETE | `/api/balloon/{id}/command?commandId=` | cancel a queued command |
| GET | `/api/fleet` | all balloons, tracks, forecast tracks |
| GET | `/api/balloon/{id}` | state, packet, 48 h track, prediction, spaghetti, soundings, commands, wind column |
| GET | `/api/cron/tick` | every minute (`Authorization: Bearer $CRON_SECRET`) |
| GET | `/api/cron/weather` | every 15 min (same auth) |

## Deploy (GitHub → Vercel, Supabase)

1. **Supabase:** create a project and run `supabase/migrations/20261206000000_init.sql`. Use the SQL editor
   or `supabase db push`.
2. **Vercel:** import the GitHub repo and set these environment variables:
   - `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`
   - `CRON_SECRET`, `OPS_TOKEN`
   - optionally `OPEN_METEO_API_KEY`
3. **Schedulers:** `vercel.json` declares both crons. Per-minute crons need a Vercel Pro plan; Hobby only
   allows daily ones. On Hobby, schedule the two endpoints from Supabase instead (pg_cron + pg_net,
   free tier):

```sql
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.schedule('hab-tick', '* * * * *', $$
  select net.http_get('https://YOUR-APP.vercel.app/api/cron/tick',
    headers => '{"Authorization": "Bearer YOUR_CRON_SECRET"}'::jsonb, timeout_milliseconds => 60000) $$);
select cron.schedule('hab-weather', '*/15 * * * *', $$
  select net.http_get('https://YOUR-APP.vercel.app/api/cron/weather',
    headers => '{"Authorization": "Bearer YOUR_CRON_SECRET"}'::jsonb, timeout_milliseconds => 60000) $$);
select cron.schedule('hab-prune', '17 3 * * *', $$ select hab_prune_old_data() $$);
```

## Notes and limits

- **Open-Meteo usage:** the free API is for non-commercial use and allows about 10k weighted calls a day.
  Wind nodes are refetched only when a newer model run is published, or after 6 h. For heavy or
  commercial use, set `OPEN_METEO_API_KEY`.
- **Zero-pressure dynamics:** a zero-pressure balloon is neutrally stable below its ceiling. After venting
  it keeps sinking until ballast is dropped, and it sinks at night when the gas cools. The on-board hold
  controller spends ballast and gas to stay in its band, just as a real one would.
- **Basemap:** Esri World Dark Gray Canvas raster tiles, used without an API key.
