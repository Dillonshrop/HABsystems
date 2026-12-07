import { NextRequest, NextResponse } from "next/server";
import { tick } from "@/lib/sim/fleet";
import { cronAuthorized, denied } from "@/lib/server/auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Every minute: advance all active balloons to the current minute. */
export async function GET(req: NextRequest) {
  if (!cronAuthorized(req)) return denied();
  return NextResponse.json(await tick());
}
