import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/** A KML NetworkLink: open in Google Earth and it refreshes the whole fleet every minute. */
export async function GET(req: NextRequest) {
  const origin = req.nextUrl.origin;
  const kml = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
  <NetworkLink>
    <name>HAB fleet (live)</name>
    <open>1</open>
    <flyToView>0</flyToView>
    <refreshVisibility>0</refreshVisibility>
    <Link>
      <href>${origin}/api/kml/fleet</href>
      <refreshMode>onInterval</refreshMode>
      <refreshInterval>60</refreshInterval>
    </Link>
  </NetworkLink>
</kml>
`;
  return new NextResponse(kml, {
    headers: {
      "content-type": "application/vnd.google-earth.kml+xml; charset=utf-8",
      "content-disposition": 'attachment; filename="hab-fleet-live.kml"',
      "cache-control": "no-store",
    },
  });
}
