import { NextResponse } from "next/server";
import { catchUp, fleetView } from "@/lib/sim/fleet";
import { getStore } from "@/lib/store";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MIN = 60_000;

/**
 * The page refreshes a few seconds after each minute, when that minute's packets should exist. If the
 * scheduled tick is still running then, answering at once would hand out the previous packet while the
 * selected balloon's detail (fetched right after) already has the new one: the marker one packet behind
 * its own track. So wait for this minute's tick to finish (it stamps last_tick when done), briefly.
 */
async function awaitThisMinutesTick() {
  if (!process.env.CRON_SECRET) return; // local dev: catchUp runs the tick itself
  const store = getStore();
  const minute = Math.floor(Date.now() / MIN) * MIN;
  if (Date.now() - minute > 25_000) return; // well past the boundary: the tick is late, don't hang on it
  const until = Date.now() + 12_000;
  while (Date.now() < until) {
    if (((await store.getMeta<number>("last_tick")) ?? 0) >= minute) return;
    await new Promise((r) => setTimeout(r, 750));
  }
}

export async function GET() {
  try {
    await catchUp();
  } catch (e) {
    console.error("catch-up failed:", (e as Error).message);
  }
  try {
    await awaitThisMinutesTick();
  } catch {
    /* best effort */
  }
  return NextResponse.json(await fleetView());
}
