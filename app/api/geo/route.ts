import { NextRequest, NextResponse } from "next/server";
import { placeName } from "@/lib/geo";

export const dynamic = "force-dynamic";

/** Place name for a position, snapped to a 0.1° cell (≈10 km) so the CDN serves repeats. */
export async function GET(req: NextRequest) {
  const lat = Number(req.nextUrl.searchParams.get("lat"));
  const lon = Number(req.nextUrl.searchParams.get("lon"));
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return NextResponse.json({ error: "lat/lon required" }, { status: 400 });
  }
  const place = await placeName(Math.round(lat * 10) / 10, Math.round(lon * 10) / 10);
  return NextResponse.json(place, { headers: { "cache-control": "public, max-age=86400, s-maxage=2592000" } });
}
