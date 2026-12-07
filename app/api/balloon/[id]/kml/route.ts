import { NextResponse } from "next/server";
import { getStore } from "@/lib/store";
import { flightKml } from "@/lib/sim/kml";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Download the full flight as KML (Google Earth etc.). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const store = getStore();
  const rec = await store.getBalloon(id);
  if (!rec) return NextResponse.json({ error: "not found" }, { status: 404 });
  const track = await store.getTrack(id, rec.launchedAt - 60_000);
  if (track.length < 2) return NextResponse.json({ error: "not enough track data" }, { status: 409 });
  return new NextResponse(flightKml(rec, track), {
    headers: {
      "content-type": "application/vnd.google-earth.kml+xml; charset=utf-8",
      "content-disposition": `attachment; filename="${id}-flight.kml"`,
      "cache-control": "no-store",
    },
  });
}
