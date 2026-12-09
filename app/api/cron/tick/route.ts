import { after, NextRequest, NextResponse } from "next/server";
import { tick } from "@/lib/sim/fleet";
import { launchesDue } from "@/lib/sim/schedule";
import { cronAuthorized, denied } from "@/lib/server/auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Every minute: advance all active balloons to the current minute, and release any scheduled launch now due. */
export async function GET(req: NextRequest) {
  if (!cronAuthorized(req)) return denied();
  try {
    // A launch takes several seconds (winds, terrain, first forecast), so it runs in its own request alongside
    // the tick rather than inside the tick's time budget. The request goes out now; its answer is awaited after.
    if (await launchesDue()) {
      const sent = fetch(new URL("/api/cron/launch", req.url), { headers: { authorization: req.headers.get("authorization") ?? "" }, cache: "no-store" })
        .then((r) => r.text())
        .catch((e) => console.error("scheduled launch request failed:", (e as Error).message));
      after(sent);
    }
  } catch (e) {
    console.error("scheduled launch check failed:", (e as Error).message);
  }
  return NextResponse.json(await tick());
}
