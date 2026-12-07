import { NextRequest, NextResponse } from "next/server";
import { cancelCommand, parseCommand, queueCommand } from "@/lib/sim/fleet";
import { bad, denied, opsAuthorized } from "@/lib/server/auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Queue a command: { type: "vent", seconds } | { type: "ballast", grams } | { type: "hold", altitude, band? } | ... */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!opsAuthorized(req)) return denied();
  const { id } = await params;
  try {
    const cmd = parseCommand(await req.json());
    return NextResponse.json(await queueCommand(id, cmd));
  } catch (e) {
    return bad(e);
  }
}

/** Cancel a queued command: ?commandId=123 */
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!opsAuthorized(req)) return denied();
  const { id } = await params;
  try {
    await cancelCommand(id, Number(req.nextUrl.searchParams.get("commandId")));
    return NextResponse.json({ ok: true });
  } catch (e) {
    return bad(e);
  }
}
