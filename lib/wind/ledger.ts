import { getStore } from "../store";

/**
 * Open-Meteo usage shared by every server instance (the free tier counts per IP/key across them all:
 * 600 a minute, 5,000 an hour, 10,000 a day, weighted by locations × ⌈variables/10⌉).
 *
 * Callers come in tiers, so the live flight can never be starved by forecasts:
 * - live: the actual winds the balloons fly on (the minute tick) may use the whole allowance;
 * - forecast: predictions, the planner preview and landing/overfly guidance stop earlier;
 * - background: suggested flights and the wind map stop earliest.
 * Kept in the store's meta (read-modify-write every few seconds: concurrent instances may undercount a
 * little, which the tiers' margins absorb). A daily or hourly refusal from Open-Meteo is shared too.
 */
export type Tier = "live" | "forecast" | "background";

/** Allowance per window, with a little headroom under the free tier's limits. */
const LIMITS = { hour: 4800, day: 9600 };
/** Share of each allowance a tier may use. */
const SHARE: Record<Tier, number> = { live: 1, forecast: 0.6, background: 0.35 };
const META_KEY = "openmeteo_usage";
const SYNC_MS = 5_000;

interface Usage {
  hour: number; // hour number (ms / 3.6e6)
  h: number; // weight used in that hour
  day: number; // day number (UTC)
  d: number;
  blockedUntil: number; // ms: Open-Meteo refused (429); nobody asks until then
  /** Today's weight by tier (to see who spends it). */
  tiers?: Partial<Record<Tier, number>>;
}

let shared: Usage = { hour: 0, h: 0, day: 0, d: 0, blockedUntil: 0 };
let pending = 0; // weight spent here and not yet added to the shared count
let pendingTiers: Partial<Record<Tier, number>> = {};
let syncedAt = 0;
let syncing: Promise<void> | null = null;

function roll(u: Usage, now = Date.now()): Usage {
  const hour = Math.floor(now / 3_600_000);
  const day = Math.floor(now / 86_400_000);
  return { ...u, hour, day, h: u.hour === hour ? u.h : 0, d: u.day === day ? u.d : 0, tiers: u.day === day ? (u.tiers ?? {}) : {} };
}

async function sync() {
  try {
    const store = getStore();
    const stored = roll((await store.getMeta<Usage>(META_KEY)) ?? shared);
    const add = pending;
    const addTiers = pendingTiers;
    pending = 0;
    pendingTiers = {};
    const tiers = { ...stored.tiers };
    for (const [k, v] of Object.entries(addTiers) as [Tier, number][]) tiers[k] = (tiers[k] ?? 0) + v;
    shared = { ...stored, tiers, h: stored.h + add, d: stored.d + add, blockedUntil: Math.max(stored.blockedUntil ?? 0, shared.blockedUntil) };
    if (add > 0 || shared.blockedUntil !== stored.blockedUntil) await store.setMeta(META_KEY, shared);
  } catch (e) {
    console.warn("openmeteo usage sync failed:", (e as Error).message);
  } finally {
    syncedAt = Date.now();
  }
}

/** Bring the shared count up to date (at most every few seconds). */
async function fresh() {
  if (Date.now() - syncedAt < SYNC_MS) return;
  syncing ??= sync().finally(() => (syncing = null));
  await syncing;
}

/** May this tier spend `weight` now? Resolves to a reason when it may not. */
export async function refusal(tier: Tier, weight: number): Promise<string | null> {
  await fresh();
  const u = roll(shared);
  if (Date.now() < u.blockedUntil) return `Open-Meteo refused requests until ${new Date(u.blockedUntil).toISOString().slice(11, 16)}Z`;
  const h = u.h + pending;
  const d = u.d + pending;
  if (h + weight > LIMITS.hour * SHARE[tier]) return `hourly Open-Meteo allowance for ${tier} use reached (${Math.round(h)}/${LIMITS.hour})`;
  if (d + weight > LIMITS.day * SHARE[tier]) return `daily Open-Meteo allowance for ${tier} use reached (${Math.round(d)}/${LIMITS.day})`;
  return null;
}

/** Count weight spent (shared with the other instances at the next sync). */
export function spend(weight: number, tier: Tier) {
  pending += weight;
  pendingTiers[tier] = (pendingTiers[tier] ?? 0) + weight;
}

/** Open-Meteo refused us until `until` (ms): every instance holds off. */
export async function blockUntil(until: number) {
  shared = { ...shared, blockedUntil: Math.max(shared.blockedUntil, until) };
  syncedAt = 0;
  await fresh();
}

/** For tests and diagnostics. */
export function usageNow() {
  const u = roll(shared);
  return { hour: u.h + pending, day: u.d + pending, blockedUntil: u.blockedUntil };
}
