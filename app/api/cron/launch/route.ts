import { NextRequest, NextResponse } from "next/server";
import { runDueLaunches } from "@/lib/sim/schedule";
import { cronAuthorized, denied } from "@/lib/server/auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Release the scheduled launches whose time has come (called by the minute tick when any are due). */
export async function GET(req: NextRequest) {
  if (!cronAuthorized(req)) return denied();
  return NextResponse.json({ launched: await runDueLaunches() });
}
