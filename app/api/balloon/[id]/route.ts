import { NextResponse, type NextRequest } from "next/server";
import { bad, denied, opsAuthorized } from "@/lib/server/auth";
import { balloonDetail, deleteBalloon } from "@/lib/sim/fleet";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const d = await balloonDetail(id, opsAuthorized(req));
  if (!d) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(d);
}

export const maxDuration = 60;

/** Delete a balloon, its track and its commands (operators only). */
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!opsAuthorized(req)) return denied();
  const { id } = await params;
  try {
    return NextResponse.json(await deleteBalloon(id));
  } catch (e) {
    return bad(e);
  }
}
