import { NextResponse } from "next/server";
import { catchUp, fleetView } from "@/lib/sim/fleet";
import { launchesDue, runDueLaunches } from "@/lib/sim/schedule";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET() {
  try {
    // Scheduled launches: the minute cron releases them; without it (local dev), or if one is 3 min overdue, here.
    const grace = process.env.CRON_SECRET ? 3 * 60_000 : 0;
    if (await launchesDue(Date.now() - grace)) await runDueLaunches();
  } catch (e) {
    console.error("scheduled launch failed:", (e as Error).message);
  }
  try {
    await catchUp();
  } catch (e) {
    console.error("catch-up failed:", (e as Error).message);
  }
  return NextResponse.json(await fleetView());
}
