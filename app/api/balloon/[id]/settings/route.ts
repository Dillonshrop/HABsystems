import { NextRequest, NextResponse } from "next/server";
import { updateSettings } from "@/lib/sim/fleet";
import { bad, denied, opsAuthorized } from "@/lib/server/auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** { horizonH?: 6–120, floorOverride?: [t, alt][] | null } — ground-side, takes effect immediately. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!opsAuthorized(req)) return denied();
  const { id } = await params;
  try {
    return NextResponse.json(await updateSettings(id, await req.json()));
  } catch (e) {
    return bad(e);
  }
}
