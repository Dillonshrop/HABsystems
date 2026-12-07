import { NextRequest, NextResponse } from "next/server";
import { refreshWeather } from "@/lib/sim/fleet";
import { cronAuthorized, denied } from "@/lib/server/auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Every 15 minutes: check for new model runs, refresh stale wind data, recompute GFS predictions. */
export async function GET(req: NextRequest) {
  if (!cronAuthorized(req)) return denied();
  return NextResponse.json(await refreshWeather());
}
