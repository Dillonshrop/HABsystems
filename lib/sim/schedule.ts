import { getStore } from "../store";
import { launch, type LaunchInput } from "./fleet";

/**
 * Scheduled launches: a launch body and a UTC release time, kept in meta. The minute cron releases each one
 * whose time has come (in its own request, so a launch never eats into the tick's time budget).
 */
export interface ScheduledLaunch {
  id: string;
  at: number; // ms UTC, on a whole minute
  input: LaunchInput;
  createdAt: number;
  attempts?: number;
}
export interface LaunchOutcome {
  id: string;
  at: number;
  site: string;
  balloonId?: string;
  error?: string;
  doneAt: number;
}

const KEY = "scheduled_launches";
const LOG = "scheduled_launch_log";
const MIN = 60_000;
export const SCHEDULE_MAX_AHEAD = 14 * 86400_000;

export async function listScheduled() {
  const store = getStore();
  const [list, log] = await Promise.all([store.getMeta<ScheduledLaunch[]>(KEY), store.getMeta<LaunchOutcome[]>(LOG)]);
  return { scheduled: (list ?? []).sort((a, b) => a.at - b.at), recent: (log ?? []).slice(-10).reverse() };
}

export async function scheduleLaunch(input: LaunchInput, at: number) {
  const now = Date.now();
  if (!Number.isFinite(at)) throw new Error("launch time missing");
  const t = Math.round(at / MIN) * MIN;
  if (t < now + MIN) throw new Error("launch time must be at least a minute from now (UTC)");
  if (t > now + SCHEDULE_MAX_AHEAD) throw new Error("launch time must be within 14 days");
  if (!(Math.abs(input.lat) <= 85) || !(Math.abs(input.lon) <= 180)) throw new Error("pick a launch site");
  const store = getStore();
  const list = (await store.getMeta<ScheduledLaunch[]>(KEY)) ?? [];
  if (list.length >= 50) throw new Error("too many scheduled launches (50)");
  const item: ScheduledLaunch = { id: `S-${now.toString(36).slice(-5)}${Math.random().toString(36).slice(2, 5)}`, at: t, input, createdAt: now };
  await store.setMeta(KEY, [...list, item]);
  return item;
}

export async function cancelScheduled(id: string) {
  const store = getStore();
  const list = (await store.getMeta<ScheduledLaunch[]>(KEY)) ?? [];
  if (!list.some((x) => x.id === id)) throw new Error("no such scheduled launch");
  await store.setMeta(KEY, list.filter((x) => x.id !== id));
}

/** Cheap check for the minute cron: is any launch due? */
export async function launchesDue(now = Date.now()) {
  return ((await getStore().getMeta<ScheduledLaunch[]>(KEY)) ?? []).some((x) => x.at <= now);
}

/** Release every launch whose time has come. Locked, so the cron and a page's catch-up never launch twice. */
export async function runDueLaunches(now = Date.now()) {
  const store = getStore();
  if (!(await store.tryLock("launches", 55_000))) return [];
  const out: LaunchOutcome[] = [];
  try {
    const list = (await store.getMeta<ScheduledLaunch[]>(KEY)) ?? [];
    const due = list.filter((x) => x.at <= now);
    if (!due.length) return out;
    // Off the list before launching: a crash mid-launch must not release the same balloon twice.
    await store.setMeta(KEY, list.filter((x) => x.at > now));
    const retry: ScheduledLaunch[] = [];
    for (const s of due) {
      const site = s.input.site || `${s.input.lat.toFixed(2)}, ${s.input.lon.toFixed(2)}`;
      try {
        const rec = await launch(s.input);
        out.push({ id: s.id, at: s.at, site, balloonId: rec.id, doneAt: Date.now() });
      } catch (e) {
        const attempts = (s.attempts ?? 0) + 1;
        console.error(`scheduled launch ${s.id} failed (attempt ${attempts}):`, (e as Error).message);
        if (attempts < 3) retry.push({ ...s, attempts });
        else out.push({ id: s.id, at: s.at, site, error: (e as Error).message, doneAt: Date.now() });
      }
    }
    if (retry.length) await store.setMeta(KEY, [...((await store.getMeta<ScheduledLaunch[]>(KEY)) ?? []), ...retry]);
    if (out.length) await store.setMeta(LOG, [...((await store.getMeta<LaunchOutcome[]>(LOG)) ?? []), ...out].slice(-30));
    return out;
  } finally {
    await store.unlock("launches");
  }
}
