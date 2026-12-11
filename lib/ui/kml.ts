/** Landing-zone polygons from a KML file (Google Earth and the like), read in the browser. */

export type Zone = [number, number][];

/** Corners kept per polygon (the server takes up to 200); finer outlines are thinned evenly. */
const MAX_CORNERS = 200;

export interface KmlZones {
  zones: Zone[];
  /** The placemark name of each zone ("" when it has none). */
  names: string[];
  /** Polygons left out (too few corners). */
  skipped: number;
}

/**
 * Every <Polygon> in the file (inside MultiGeometry too), by its outer boundary. KML coordinates are
 * "lon,lat[,alt]" separated by whitespace; the closing corner (a repeat of the first) is dropped.
 */
export function parseKmlZones(text: string): KmlZones {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) throw new Error("not a readable KML file");
  const polys = Array.from(doc.getElementsByTagNameNS("*", "Polygon"));
  const zones: Zone[] = [];
  const names: string[] = [];
  let skipped = 0;
  for (const poly of polys) {
    const outer = poly.getElementsByTagNameNS("*", "outerBoundaryIs")[0] ?? poly;
    const coords = outer.getElementsByTagNameNS("*", "coordinates")[0]?.textContent ?? "";
    let pts: Zone = coords
      .trim()
      .split(/\s+/)
      .map((c) => c.split(",").map(Number))
      .filter((c) => c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]))
      .map(([lon, lat]) => [+lat.toFixed(5), +lon.toFixed(5)] as [number, number]);
    if (pts.length > 1 && pts[0][0] === pts.at(-1)![0] && pts[0][1] === pts.at(-1)![1]) pts = pts.slice(0, -1);
    if (pts.length < 3) {
      skipped++;
      continue;
    }
    if (pts.length > MAX_CORNERS) {
      const step = pts.length / MAX_CORNERS;
      pts = Array.from({ length: MAX_CORNERS }, (_, i) => pts[Math.floor(i * step)]);
    }
    zones.push(pts);
    let pm: Element | null = poly.parentElement;
    while (pm && pm.localName !== "Placemark") pm = pm.parentElement;
    const name = pm ? Array.from(pm.children).find((c) => c.localName === "name")?.textContent?.trim() ?? "" : "";
    names.push(name);
  }
  if (!zones.length) throw new Error(skipped ? "the KML's polygons have fewer than 3 corners" : "no polygons in this KML file");
  return { zones, names, skipped };
}
