import { NextResponse } from "next/server";
import { getStore } from "@/lib/store";
import { fleetKml } from "@/lib/sim/kml";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Every balloon flying (or landed in the last 10 days): position, flown path, GFS forecast path. */
export async function GET() {
  const store = getStore();
  const now = Date.now();
  const recs = (await store.getBalloons()).filter(
    (b) => b.state.status !== "landed" || now - (b.state.landedAt ?? b.updatedAt) < 10 * 86400_000,
  );
  const since = Math.max(now - 30 * 86400_000, Math.min(now, ...recs.map((b) => b.launchedAt)));
  const tracks = await store.getCoarseTracks(recs.map((b) => b.id), since);
  return new NextResponse(fleetKml(recs, tracks), {
    headers: { "content-type": "application/vnd.google-earth.kml+xml; charset=utf-8", "cache-control": "no-store" },
  });
}
