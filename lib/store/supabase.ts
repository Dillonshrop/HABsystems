import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { WindNode } from "../wind/types";
import type { BalloonRecord, CommandRecord, SaveParts, Store, TrackPoint } from "./types";

let client: SupabaseClient | null = null;

function sb() {
  if (!client) {
    client = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
      auth: { persistSession: false },
    });
  }
  return client;
}

function check<T>(r: { data: T; error: { message: string } | null }): T {
  if (r.error) throw new Error(`supabase: ${r.error.message}`);
  return r.data;
}

const iso = (ms: number) => new Date(ms).toISOString();
const ms = (s: string) => new Date(s).getTime();

interface BalloonRow {
  id: string;
  status: string;
  launched_at: string;
  launch_site: BalloonRecord["launchSite"];
  params: BalloonRecord["params"];
  state: BalloonRecord["state"];
  power: BalloonRecord["power"];
  last_packet: BalloonRecord["lastPacket"];
  prediction?: BalloonRecord["prediction"];
  soundings?: BalloonRecord["soundings"];
  settings?: { horizonH?: number; floorOverride?: BalloonRecord["floorOverride"] } | null;
  updated_at: string;
}

const toRec = (r: BalloonRow): BalloonRecord => ({
  id: r.id,
  launchedAt: ms(r.launched_at),
  launchSite: r.launch_site,
  params: r.params,
  state: r.state,
  power: r.power,
  lastPacket: r.last_packet,
  prediction: r.prediction ?? null,
  soundings: r.soundings ?? [],
  horizonH: r.settings?.horizonH,
  floorOverride: r.settings?.floorOverride ?? null,
  updatedAt: ms(r.updated_at),
});

/** The columns a save writes: the flight always (all the NOT NULL ones, so a bulk upsert works), the rest as asked. */
export function toRow(b: BalloonRecord, parts: SaveParts = {}): BalloonRow {
  const row: BalloonRow = {
    id: b.id,
    status: b.state.status,
    launched_at: iso(b.launchedAt),
    launch_site: b.launchSite,
    params: b.params,
    state: b.state,
    power: b.power,
    last_packet: b.lastPacket,
    settings: { horizonH: b.horizonH, floorOverride: b.floorOverride ?? null },
    updated_at: iso(b.updatedAt),
  };
  if (parts.prediction !== false) row.prediction = b.prediction;
  if (parts.soundings !== false) row.soundings = b.soundings;
  return row;
}

interface TrackRow {
  balloon_id: string;
  t: string;
  lat: number;
  lon: number;
  alt: number;
  vz: number;
  coarse: boolean;
}

const toTrack = (r: TrackRow): TrackPoint => ({
  balloonId: r.balloon_id,
  t: ms(r.t),
  lat: r.lat,
  lon: r.lon,
  alt: r.alt,
  vz: r.vz,
  coarse: r.coarse,
});

interface CommandRow {
  id: number;
  balloon_id: string;
  command: CommandRecord["command"];
  created_at: string;
  deliver_at: string;
  status: CommandRecord["status"];
  executed_at: string | null;
}

const toCmd = (r: CommandRow): CommandRecord => ({
  id: r.id,
  balloonId: r.balloon_id,
  command: r.command,
  createdAt: ms(r.created_at),
  deliverAt: ms(r.deliver_at),
  status: r.status,
  executedAt: r.executed_at ? ms(r.executed_at) : null,
});

/** Paged select: PostgREST caps responses at 1000 rows. */
async function all<T>(q: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>) {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const rows = check(await q(from, from + 999)) ?? [];
    out.push(...rows);
    if (rows.length < 1000) return out;
  }
}

export const supabaseStore: Store = {
  async getBalloons(opts) {
    // The forecast paths are ~95 % of the table: the fleet list leaves them (and the soundings) behind.
    let q = sb()
      .from("hab_balloons")
      .select(opts?.lite ? "id,status,launched_at,launch_site,params,state,power,last_packet,settings,updated_at" : "*");
    if (opts?.active) q = q.neq("status", "landed");
    return (check(await q.order("id")) as unknown as BalloonRow[]).map((r) => toRec(opts?.lite ? { ...r, prediction: null, soundings: [] } : r));
  },
  async getBalloon(id) {
    const r = check(await sb().from("hab_balloons").select("*").eq("id", id).maybeSingle()) as BalloonRow | null;
    return r ? toRec(r) : null;
  },
  async deleteBalloon(id) {
    // Track points and commands go with it (on delete cascade).
    check(await sb().from("hab_balloons").delete().eq("id", id));
  },
  async saveBalloons(bs, parts) {
    if (!bs.length) return;
    // Rows in one upsert must share their columns (ON CONFLICT updates just those).
    check(await sb().from("hab_balloons").upsert(bs.map((b) => toRow(b, parts))));
  },
  async addTrack(points) {
    if (!points.length) return;
    check(
      await sb()
        .from("hab_track_points")
        .upsert(
          points.map((p) => ({ balloon_id: p.balloonId, t: iso(p.t), lat: p.lat, lon: p.lon, alt: p.alt, vz: p.vz, coarse: p.coarse })),
          { onConflict: "balloon_id,t" },
        ),
    );
  },
  async getTrack(id, sinceMs, coarseOnly) {
    const rows = await all<TrackRow>((a, b) => {
      let q = sb().from("hab_track_points").select("*").eq("balloon_id", id).gte("t", iso(sinceMs));
      if (coarseOnly) q = q.eq("coarse", true);
      return q.order("t").range(a, b);
    });
    return rows.map(toTrack);
  },
  async getCoarseTracks(ids, sinceMs) {
    if (!ids.length) return [];
    const rows = await all<TrackRow>((a, b) =>
      sb().from("hab_track_points").select("*").in("balloon_id", ids).eq("coarse", true).gte("t", iso(sinceMs)).order("t").range(a, b),
    );
    return rows.map(toTrack);
  },
  async getCommands(id) {
    const rows = check(await sb().from("hab_commands").select("*").eq("balloon_id", id).order("id", { ascending: false }).limit(50)) as CommandRow[];
    return rows.map(toCmd);
  },
  async getQueuedCommands(ids) {
    if (!ids.length) return [];
    const rows = check(await sb().from("hab_commands").select("*").in("balloon_id", ids).eq("status", "queued")) as CommandRow[];
    return rows.map(toCmd);
  },
  async addCommand(c) {
    const r = check(
      await sb()
        .from("hab_commands")
        .insert({ balloon_id: c.balloonId, command: c.command, created_at: iso(c.createdAt), deliver_at: iso(c.deliverAt), status: c.status })
        .select()
        .single(),
    ) as CommandRow;
    return toCmd(r);
  },
  async updateCommands(cs) {
    for (const c of cs) {
      check(
        await sb()
          .from("hab_commands")
          .update({ status: c.status, executed_at: c.executedAt ? iso(c.executedAt) : null })
          .eq("id", c.id),
      );
    }
  },
  async getNodes(keys) {
    if (!keys.length) return [];
    const out: WindNode[] = [];
    for (let i = 0; i < keys.length; i += 100) {
      const rows = check(await sb().from("hab_wind_nodes").select("data").in("key", keys.slice(i, i + 100))) as { data: WindNode }[];
      out.push(...rows.map((r) => r.data));
    }
    return out;
  },
  async saveNodes(nodes) {
    for (let i = 0; i < nodes.length; i += 50) {
      check(
        await sb()
          .from("hab_wind_nodes")
          .upsert(nodes.slice(i, i + 50).map((n) => ({ key: n.key, fetched_at: iso(n.fetchedAt), data: n }))),
      );
    }
  },
  async getMeta<T>(key: string) {
    const r = check(await sb().from("hab_meta").select("value").eq("key", key).maybeSingle()) as { value: T } | null;
    return r?.value ?? null;
  },
  async setMeta(key, value) {
    check(await sb().from("hab_meta").upsert({ key, value }));
  },
  async tryLock(name, ttlMs) {
    return check(await sb().rpc("hab_try_lock", { lock_name: name, ttl_ms: ttlMs })) as boolean;
  },
  async unlock(name) {
    check(await sb().from("hab_locks").delete().eq("name", name));
  },
};
