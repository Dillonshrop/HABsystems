import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WindNode } from "../wind/types";
import type { BalloonRecord, CommandRecord, Store, TrackPoint } from "./types";

/**
 * Local-development store: in-process, persisted to .data/db.json so restarts keep the fleet.
 * Production uses Supabase (see ./supabase.ts).
 */
interface Db {
  balloons: Record<string, BalloonRecord>;
  track: TrackPoint[];
  commands: CommandRecord[];
  nodes: Record<string, WindNode>;
  meta: Record<string, unknown>;
  locks: Record<string, number>;
  nextCommandId: number;
}

// Serverless filesystems are read-only except the temp dir; this store is a dev/demo fallback there.
const FILE = process.env.VERCEL ? path.join(os.tmpdir(), "hab-db.json") : path.join(process.cwd(), ".data", "db.json");

function load(): Db {
  try {
    return JSON.parse(fs.readFileSync(FILE, "utf8")) as Db;
  } catch {
    return { balloons: {}, track: [], commands: [], nodes: {}, meta: {}, locks: {}, nextCommandId: 1 };
  }
}

const g = globalThis as unknown as { __habDb?: Db; __habSave?: NodeJS.Timeout };

function db(): Db {
  if (!g.__habDb) g.__habDb = load();
  return g.__habDb;
}

function persist() {
  if (g.__habSave) return;
  g.__habSave = setTimeout(() => {
    g.__habSave = undefined;
    const d = db();
    // keep wind nodes for 24 h and track for 14 days
    const now = Date.now();
    for (const [k, n] of Object.entries(d.nodes)) if (now - n.fetchedAt > 86400000) delete d.nodes[k];
    d.track = d.track.filter((p) => now - p.t < 14 * 86400000);
    try {
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      fs.writeFileSync(FILE, JSON.stringify(d));
    } catch (e) {
      console.error("memory store persist failed:", (e as Error).message);
    }
  }, 1000);
}

const clone = <T>(x: T): T => structuredClone(x);

export const memoryStore: Store = {
  async getBalloons(opts) {
    return Object.values(db().balloons)
      .filter((b) => !opts?.active || b.state.status !== "landed")
      .map(clone);
  },
  async getBalloon(id) {
    const b = db().balloons[id];
    return b ? clone(b) : null;
  },
  async deleteBalloon(id) {
    const d = db();
    delete d.balloons[id];
    d.track = d.track.filter((p) => p.balloonId !== id);
    d.commands = d.commands.filter((c) => c.balloonId !== id);
    persist();
  },
  async saveBalloons(bs) {
    for (const b of bs) db().balloons[b.id] = clone(b);
    persist();
  },
  async addTrack(points) {
    db().track.push(...points.map(clone));
    persist();
  },
  async getTrack(id, sinceMs, coarseOnly) {
    return db()
      .track.filter((p) => p.balloonId === id && p.t >= sinceMs && (!coarseOnly || p.coarse))
      .sort((a, b) => a.t - b.t);
  },
  async getCoarseTracks(ids, sinceMs) {
    const set = new Set(ids);
    return db()
      .track.filter((p) => set.has(p.balloonId) && p.coarse && p.t >= sinceMs)
      .sort((a, b) => a.t - b.t);
  },
  async getCommands(id) {
    return db().commands.filter((c) => c.balloonId === id).map(clone);
  },
  async getQueuedCommands(ids) {
    const set = new Set(ids);
    return db().commands.filter((c) => set.has(c.balloonId) && c.status === "queued").map(clone);
  },
  async addCommand(c) {
    const rec = { ...c, id: db().nextCommandId++ };
    db().commands.push(rec);
    persist();
    return clone(rec);
  },
  async updateCommands(cs) {
    for (const c of cs) {
      const i = db().commands.findIndex((x) => x.id === c.id);
      if (i >= 0) db().commands[i] = clone(c);
    }
    persist();
  },
  async getNodes(keys) {
    return keys.map((k) => db().nodes[k]).filter(Boolean) as WindNode[];
  },
  async saveNodes(nodes) {
    for (const n of nodes) db().nodes[n.key] = n;
    persist();
  },
  async getMeta<T>(key: string) {
    return (db().meta[key] as T) ?? null;
  },
  async setMeta(key, value) {
    db().meta[key] = value;
    persist();
  },
  async tryLock(name, ttlMs) {
    const now = Date.now();
    if ((db().locks[name] ?? 0) > now) return false;
    db().locks[name] = now + ttlMs;
    return true;
  },
  async unlock(name) {
    delete db().locks[name];
  },
};
