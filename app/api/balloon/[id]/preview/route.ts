import { NextRequest, NextResponse } from "next/server";
import { parseCommand, previewPlan } from "@/lib/sim/fleet";
import { bad, denied, opsAuthorized } from "@/lib/server/auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Planner live preview: forecast path if this draft plan were uplinked now. Body: a plan command. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!opsAuthorized(req)) return denied();
  const { id } = await params;
  try {
    const cmd = parseCommand(await req.json());
    if (cmd.type !== "plan" && cmd.type !== "hold") throw new Error("preview takes a plan");
    return NextResponse.json(await previewPlan(id, cmd));
  } catch (e) {
    return bad(e);
  }
}
