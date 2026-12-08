import { NextRequest, NextResponse } from "next/server";
import { deleteSite, getSites, saveSite } from "@/lib/sim/fleet";
import { bad, denied, opsAuthorized } from "@/lib/server/auth";

export const dynamic = "force-dynamic";

/** Saved launch sites (none by default); ops only, like launching. */
export async function GET(req: NextRequest) {
  if (!opsAuthorized(req)) return denied();
  return NextResponse.json(await getSites());
}

/** Save a site: { name, lat, lon } (replaces one with the same name). */
export async function POST(req: NextRequest) {
  if (!opsAuthorized(req)) return denied();
  try {
    return NextResponse.json(await saveSite(await req.json()));
  } catch (e) {
    return bad(e);
  }
}

/** Delete a site: ?id= */
export async function DELETE(req: NextRequest) {
  if (!opsAuthorized(req)) return denied();
  return NextResponse.json(await deleteSite(req.nextUrl.searchParams.get("id") ?? ""));
}
