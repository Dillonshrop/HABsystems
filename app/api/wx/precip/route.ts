import { NextRequest, NextResponse } from "next/server";
import { precipWindow } from "@/lib/wx/precip";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Model precipitation window (ECMWF + HRRR over CONUS) around ?lat=&lon=, for the planner's time scrubber. */
export async function GET(req: NextRequest) {
  const lat = Number(req.nextUrl.searchParams.get("lat"));
  const lon = Number(req.nextUrl.searchParams.get("lon"));
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 720) {
    return NextResponse.json({ error: "lat/lon required" }, { status: 400 });
  }
  try {
    return NextResponse.json(await precipWindow(lat, lon));
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
