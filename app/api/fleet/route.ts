import { NextResponse } from "next/server";
import { catchUp, fleetView } from "@/lib/sim/fleet";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET() {
  try {
    await catchUp();
  } catch (e) {
    console.error("catch-up failed:", (e as Error).message);
  }
  return NextResponse.json(await fleetView());
}
