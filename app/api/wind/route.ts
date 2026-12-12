import { NextRequest, NextResponse } from "next/server";
import { getStore } from "@/lib/store";
import { nodeColumn, sharedField } from "@/lib/wind/field";
import { PREDICTION_MODEL } from "@/lib/wind/models";
import { budgetFree, GRID, nodeKey } from "@/lib/wind/openmeteo";
import type { WindNode } from "@/lib/wind/types";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const H = 3600_000;
const MAX_NODES = 260; // per request (wider views thin the grid)
const MAX_FETCH = 20; // new forecast nodes fetched per request; the map asks again for the rest

/**
 * Wind map: the forecast (HRRR→ECMWF·GFS·ICON, the planner's model) on its 3° grid over a box, hourly over a window
 * around time t (2 h before to 10 h after), each node with its whole column (height, u, v per pressure level)
 * per hour, so the map can show any altitude and scrub through the window without asking again.
 * ?s=&n=&w=&e=&t= (ms). Wide boxes come back on a coarser grid (step, a multiple of 3°).
 */
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const num = (k: string, d: number) => (Number.isFinite(Number(q.get(k))) && q.get(k) !== null ? Number(q.get(k)) : d);
  const now = Date.now();
  const t = Math.min(now + 120 * H, Math.max(now - 2 * H, num("t", now)));
  const times: number[] = [];
  for (let k = -2; k <= 10; k++) times.push(Math.floor(t / H) * H + k * H);
  const s = Math.max(-90, Math.min(90, num("s", 20)));
  const n = Math.max(s, Math.min(90, num("n", 55)));
  let w = num("w", -130);
  let e = num("e", -60);
  if (e - w >= 360) {
    w = -180;
    e = 180;
  }
  const r = GRID.pred;
  const count = ((n - s) / r + 2) * ((e - w) / r + 2);
  const stride = Math.max(1, Math.ceil(Math.sqrt(count / MAX_NODES)));
  const step = r * stride;
  const norm = (lon: number) => ((((lon + 180) % 360) + 360) % 360) - 180;
  const keys: string[] = [];
  const at = new Map<string, [number, number]>();
  for (let la = Math.floor(s / step) * step; la <= Math.ceil(n / step) * step; la += step) {
    if (la < -90 || la > 90) continue;
    for (let lo = Math.floor(w / step) * step; lo <= Math.ceil(e / step) * step; lo += step) {
      const k = nodeKey("pred", la, norm(lo));
      if (at.has(k)) continue;
      at.set(k, [la, norm(lo)]);
      keys.push(k);
    }
  }

  const model = PREDICTION_MODEL.id;
  const field = sharedField();
  const tSec = t / 1000;
  const usable = (x: WindNode | undefined) => !!x && x.times.length > 0 && !!x.models[model] && tSec >= x.times[0] - 3600 && tSec <= x.times[x.times.length - 1] + 1800;
  type Col = [number[], number[], number[]] | null;
  let need = keys.filter((k) => !usable(field.nodes.get(k)));
  if (need.length) {
    try {
      for (const x of await getStore().getNodes(need)) if (usable(x) || !field.nodes.has(x.key)) field.nodes.set(x.key, x);
    } catch (err) {
      console.error("wind map: node read failed:", (err as Error).message);
    }
    need = keys.filter((k) => !usable(field.nodes.get(k)));
  }
  // Fetch new forecast nodes only while most of the request budget is free: the sim (ticks, predictions) comes first.
  if (need.length && budgetFree() > 0.5) {
    // Nearest the middle of the view first.
    const cy = (s + n) / 2;
    const cx = norm((w + e) / 2);
    const d = (k: string) => {
      const [la, lo] = at.get(k)!;
      return (la - cy) ** 2 + Math.min(Math.abs(lo - cx), 360 - Math.abs(lo - cx)) ** 2;
    };
    need.sort((a, b) => d(a) - d(b));
    try {
      await field.ensure(need.slice(0, MAX_FETCH), t, { model, tier: "background" });
    } catch (err) {
      console.error("wind map: forecast fetch failed:", (err as Error).message);
    }
    need = keys.filter((k) => !usable(field.nodes.get(k)));
  }

  const r1 = (v: number) => Math.round(v * 10) / 10;
  const nodes: [number, number, Col[]][] = [];
  for (const k of keys) {
    const x = field.nodes.get(k);
    if (!usable(x)) continue;
    const cols = times.map((tt): Col => {
      const c = nodeColumn(x!, tt, model);
      return c ? [c.z.map(Math.round), c.u.map(r1), c.v.map(r1)] : null;
    });
    if (!cols.some(Boolean)) continue;
    const [la, lo] = at.get(k)!;
    nodes.push([la, lo, cols]);
  }
  // A complete grid is good for minutes (the forecast runs hourly): the CDN answers repeats of the same view and
  // hour without the function or the database. Partial grids aren't cached, so the map's retries get the rest.
  return NextResponse.json(
    { t, times, step, model: PREDICTION_MODEL.label, missing: need.length, nodes },
    { headers: need.length ? { "cache-control": "no-store" } : { "cache-control": "public, s-maxage=600, stale-while-revalidate=1800" } },
  );
}
