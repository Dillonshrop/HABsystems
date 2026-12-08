import { NextRequest, NextResponse } from "next/server";
import { parseRun, renderFrame, type Layer, type ModelId } from "@/lib/wx/models";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * One model frame as a Web Mercator PNG: ?m=ecmwf|hrrr&run=YYYYMMDDHH&fh=6&layer=precip|cloud[&mask=1].
 * mask=1 (ECMWF) leaves the HRRR domain transparent so HRRR can be drawn there instead.
 * Bounds come back in the X-Bounds header (s,w,n,e). A frame never changes, so the CDN keeps it.
 */
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const m = q.get("m") as ModelId;
  const layer = q.get("layer") as Layer;
  const run = parseRun(q.get("run") ?? "");
  const fh = Number(q.get("fh"));
  if ((m !== "ecmwf" && m !== "hrrr") || (layer !== "precip" && layer !== "cloud") || run == null || !Number.isInteger(fh) || fh < 0 || fh > 240) {
    return NextResponse.json({ error: "bad request" }, { status: 400 });
  }
  if (run > Date.now() || run < Date.now() - 4 * 86400_000) return NextResponse.json({ error: "run out of range" }, { status: 400 });
  try {
    const r = await renderFrame(m, run, fh, layer, m === "ecmwf" && q.get("mask") === "1");
    if (!r) return new NextResponse(null, { status: 204, headers: { "cache-control": "public, s-maxage=86400" } });
    const b = r.bounds;
    return new NextResponse(new Uint8Array(r.png), {
      headers: {
        "content-type": "image/png",
        "x-bounds": `${b.s},${b.w},${b.n},${b.e}`,
        "access-control-expose-headers": "x-bounds",
        "cache-control": "public, max-age=86400, s-maxage=2592000, immutable",
      },
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
