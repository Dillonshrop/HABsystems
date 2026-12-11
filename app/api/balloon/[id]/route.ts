import { NextResponse, type NextRequest } from "next/server";
import { opsAuthorized } from "@/lib/server/auth";
import { balloonDetail } from "@/lib/sim/fleet";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const d = await balloonDetail(id, opsAuthorized(req));
  if (!d) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json(d);
}
