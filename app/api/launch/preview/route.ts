import { NextRequest, NextResponse } from "next/server";
import { previewLaunch, type LaunchInput } from "@/lib/sim/fleet";
import { bad, denied, opsAuthorized } from "@/lib/server/auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Pre-launch prediction (nothing is launched or stored): the launch body plus optional
 * launchAt (ms, now to +72 h) and horizonH. Returns a balloon record with its prediction and suggestions.
 */
export async function POST(req: NextRequest) {
  if (!opsAuthorized(req)) return denied();
  try {
    const body = (await req.json()) as LaunchInput & { launchAt?: number; horizonH?: number };
    return NextResponse.json(await previewLaunch(body));
  } catch (e) {
    return bad(e);
  }
}
