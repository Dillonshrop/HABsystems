import { NextRequest, NextResponse } from "next/server";
import { launch, type LaunchInput } from "@/lib/sim/fleet";
import { bad, denied, opsAuthorized } from "@/lib/server/auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Launch a balloon now from a ground site:
 * { lat, lon, site?, freeLift?, ballast?, payloadMass?, envelopeMass?, vMax?, gas?, holdAltitude? }
 */
export async function POST(req: NextRequest) {
  if (!opsAuthorized(req)) return denied();
  try {
    const body = (await req.json()) as LaunchInput;
    const rec = await launch(body);
    return NextResponse.json({ id: rec.id, state: rec.state, launchSite: rec.launchSite });
  } catch (e) {
    return bad(e);
  }
}
