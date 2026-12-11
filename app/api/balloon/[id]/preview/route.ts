import { NextRequest, NextResponse } from "next/server";
import { parseCommand, previewPlan, previewWarm } from "@/lib/sim/fleet";
import { bad, denied, opsAuthorized } from "@/lib/server/auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Planner live preview: forecast path if this draft plan were uplinked now. Body: a plan command.
 * Answers in NDJSON so the path shows as soon as it is flown: line 1 {path, computedAt, landing, overfly}, line 2 {winds}
 * (wind profiles along it, for the wind panel), line 3 {terrain} (the terrain check along it). A request the planner has dropped (a newer edit) stops computing.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!opsAuthorized(req)) return denied();
  const { id } = await params;
  let res: Awaited<ReturnType<typeof previewPlan>>;
  try {
    const cmd = parseCommand(await req.json());
    if (cmd.type !== "plan" && cmd.type !== "hold") throw new Error("preview takes a plan");
    res = await previewPlan(id, cmd, req.signal);
  } catch (e) {
    return bad(e);
  }
  const enc = new TextEncoder();
  const body = new ReadableStream({
    async start(ctl) {
      ctl.enqueue(enc.encode(JSON.stringify({ path: res.path, computedAt: res.computedAt, resumedAt: res.resumedAt, landing: res.landing, overfly: res.overfly }) + "\n"));
      try {
        ctl.enqueue(enc.encode(JSON.stringify({ winds: res.winds() }) + "\n"));
      } catch {
        /* no winds: the panel keeps the forecast's */
      }
      try {
        ctl.enqueue(enc.encode(JSON.stringify({ terrain: await res.terrain() }) + "\n"));
      } catch (e) {
        ctl.enqueue(enc.encode(JSON.stringify({ terrainError: (e as Error).message }) + "\n"));
      }
      ctl.close();
    },
  });
  return new Response(body, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
}

/** Warm-up when the planner opens: load the balloon, its forecast winds and the terrain along its path. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!opsAuthorized(req)) return denied();
  const { id } = await params;
  try {
    await previewWarm(id);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return bad(e);
  }
}
