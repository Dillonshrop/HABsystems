import { NextResponse } from "next/server";
import { frames } from "@/lib/wx/models";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Latest ECMWF / HRRR runs and the forecast hours the planner overlays can show. */
export async function GET() {
  try {
    return NextResponse.json(await frames(), { headers: { "cache-control": "public, max-age=120, s-maxage=300" } });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
