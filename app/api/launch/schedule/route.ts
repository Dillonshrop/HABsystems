import { NextRequest, NextResponse } from "next/server";
import type { LaunchInput } from "@/lib/sim/fleet";
import { cancelScheduled, listScheduled, scheduleLaunch } from "@/lib/sim/schedule";
import { bad, denied, opsAuthorized } from "@/lib/server/auth";

export const dynamic = "force-dynamic";

/** Scheduled launches (pending, and the latest released). */
export async function GET() {
  return NextResponse.json(await listScheduled());
}

/** Schedule a launch: the launch body plus launchAt (ms UTC, 1 min to 14 days ahead). */
export async function POST(req: NextRequest) {
  if (!opsAuthorized(req)) return denied();
  try {
    const body = (await req.json()) as LaunchInput & { launchAt?: number };
    const { launchAt, ...input } = body;
    return NextResponse.json(await scheduleLaunch(input, Number(launchAt)));
  } catch (e) {
    return bad(e);
  }
}

/** Cancel a scheduled launch: ?id=S-… */
export async function DELETE(req: NextRequest) {
  if (!opsAuthorized(req)) return denied();
  try {
    await cancelScheduled(req.nextUrl.searchParams.get("id") ?? "");
    return NextResponse.json({ ok: true });
  } catch (e) {
    return bad(e);
  }
}
