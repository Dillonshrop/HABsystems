import { after, NextResponse } from "next/server";
import { catchUp, fleetView } from "@/lib/sim/fleet";
import { launchesDue, runDueLaunches } from "@/lib/sim/schedule";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function housekeeping() {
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
}

export async function GET(req: Request) {
  // With the platform scheduler (production) the catch-up is only a fallback for a stalled cron: run it after
  // the response so a page load never waits on a tick (that wait was the 504s). Local dev has no scheduler,
  // so there it runs first and the view includes it.
  if (process.env.CRON_SECRET) after(housekeeping);
  else await housekeeping();
  return NextResponse.json(await fleetView(), {
    // ?cached=1 (a page's first load): the CDN may answer from a copy up to 5 s old (20 s while it fetches a
    // new one), so opening the page doesn't wait on the function. Polls ask without it and stay live.
    headers: process.env.CRON_SECRET && new URL(req.url).searchParams.has("cached") ? { "cache-control": "public, s-maxage=5, stale-while-revalidate=20" } : {},
  });
}
