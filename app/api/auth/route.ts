import { NextRequest, NextResponse } from "next/server";
import { opsAuthorized } from "@/lib/server/auth";

export const dynamic = "force-dynamic";

/** Checks the X-Ops-Token header: { ok } unlocks the command controls in the UI (the API checks it again). */
export async function POST(req: NextRequest) {
  await new Promise((r) => setTimeout(r, 250)); // slow down guessing
  return NextResponse.json({ ok: opsAuthorized(req) }, { headers: { "cache-control": "no-store" } });
}
