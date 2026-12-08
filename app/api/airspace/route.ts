import { NextResponse } from "next/server";
import { airspace } from "@/lib/airspace";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Restricted / prohibited airspace and active TFRs (US), for the planner and map. */
export async function GET() {
  const a = await airspace();
  return NextResponse.json(a, {
    headers: { "cache-control": a.errors.length ? "public, s-maxage=120" : "public, max-age=300, s-maxage=900, stale-while-revalidate=3600" },
  });
}
