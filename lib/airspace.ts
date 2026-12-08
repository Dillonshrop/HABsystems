/**
 * US airspace a balloon must respect, for the planner: FAA special use airspace (restricted R-, prohibited
 * P-) from the FAA AIS open-data service, and active TFRs (VIP, security, hazards, …) from tfr.faa.gov
 * (polygons from its map service, altitudes and times from each NOTAM's detail XML).
 * Altitudes are converted to metres MSL (AGL limits are treated as MSL: conservative over high terrain is
 * not guaranteed, but the planner only uses them as guidance).
 */

export interface Area {
  id: string;
  kind: "R" | "P" | "TFR";
  sub?: string; // TFR type: VIP, SECURITY, HAZARDS, SPACE OPERATIONS, …
  name: string;
  lo: number; // m
  hi: number; // m
  from?: number; // ms (TFRs)
  to?: number; // ms
  times?: string; // SUA times of use
  rings: [number, number][][]; // [lon, lat]
}

const FT = 0.3048;
const UNLIMITED = 30000;
const SUA_URL =
  "https://services6.arcgis.com/ssFJjBXIUyZDrSYZ/arcgis/rest/services/Special_Use_Airspace/FeatureServer/0/query" +
  "?where=TYPE_CODE+IN+('R','P')&outFields=NAME,TYPE_CODE,UPPER_VAL,UPPER_UOM,UPPER_CODE,LOWER_VAL,LOWER_UOM,LOWER_CODE,TIMESOFUSE" +
  "&geometryPrecision=3&maxAllowableOffset=0.005&f=geojson";
const TFR_LIST = "https://tfr.faa.gov/tfrapi/getTfrList";
const TFR_WFS =
  "https://tfr.faa.gov/geoserver/TFR/ows?service=WFS&version=1.1.0&request=GetFeature&typeName=TFR:V_TFR_LOC" +
  "&maxFeatures=2000&outputFormat=application/json&srsname=EPSG:4326";

type Geo = { type: string; coordinates: unknown };
function ringsOf(g: Geo | null): [number, number][][] {
  if (!g) return [];
  const r1 = (pts: number[][]) => pts.map((p) => [Math.round(p[0] * 1000) / 1000, Math.round(p[1] * 1000) / 1000] as [number, number]);
  if (g.type === "Polygon") return (g.coordinates as number[][][]).slice(0, 1).map(r1);
  if (g.type === "MultiPolygon") return (g.coordinates as number[][][][]).map((p) => r1(p[0]));
  return [];
}

function suaAlt(val: unknown, uom: unknown, code: unknown, upper: boolean) {
  if (code === "UNLTD") return UNLIMITED;
  if (code === "SFC" && !upper) return 0;
  const v = Number(val);
  if (!Number.isFinite(v)) return upper ? UNLIMITED : 0;
  return uom === "FL" ? v * 100 * FT : v * FT;
}

async function json(url: string, ms = 20000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`${new URL(url).host} ${r.status}`);
  return r.json();
}

async function sua(): Promise<Area[]> {
  type R = { features?: { properties: Record<string, unknown>; geometry: Geo | null }[]; error?: { message?: string; code?: number } };
  let j = (await json(SUA_URL, 30000)) as R;
  if (!j.features) j = (await json(SUA_URL + "&v=2", 30000)) as R; // ArcGIS occasionally answers with a transient error
  if (!j.features) throw new Error(`ArcGIS ${j.error?.code ?? ""} ${j.error?.message ?? JSON.stringify(j).slice(0, 160)}`);
  return j.features
    .map((f, i): Area => {
      const p = f.properties;
      return {
        id: `sua-${i}-${p.NAME}`,
        kind: p.TYPE_CODE === "P" ? "P" : "R",
        name: String(p.NAME ?? ""),
        lo: suaAlt(p.LOWER_VAL, p.LOWER_UOM, p.LOWER_CODE, false),
        hi: suaAlt(p.UPPER_VAL, p.UPPER_UOM, p.UPPER_CODE, true),
        times: p.TIMESOFUSE ? String(p.TIMESOFUSE) : undefined,
        rings: ringsOf(f.geometry),
      };
    })
    .filter((a) => a.rings.length);
}

function xmlAll(xml: string, tag: string) {
  return [...xml.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, "g"))].map((m) => m[1]);
}

/** Altitude limits and effective window from a TFR's detail XML. */
async function tfrDetail(notam: string) {
  const r = await fetch(`https://tfr.faa.gov/download/detail_${notam.replace("/", "_")}.xml`, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) return null;
  const xml = await r.text();
  const alt = (code: string, val: string, uom: string) => {
    const v = Number(val);
    if (!Number.isFinite(v)) return NaN;
    return code === "STD" || uom === "FL" ? v * 100 * FT : v * FT;
  };
  const uc = xmlAll(xml, "codeDistVerUpper");
  const uv = xmlAll(xml, "valDistVerUpper");
  const uu = xmlAll(xml, "uomDistVerUpper");
  const lc = xmlAll(xml, "codeDistVerLower");
  const lv = xmlAll(xml, "valDistVerLower");
  const lu = xmlAll(xml, "uomDistVerLower");
  const his = uv.map((v, i) => alt(uc[i], v, uu[i])).filter(Number.isFinite);
  const los = lv.map((v, i) => alt(lc[i], v, lu[i])).filter(Number.isFinite);
  const t = (s: string) => Date.parse(s.endsWith("Z") ? s : `${s}Z`);
  const from = xmlAll(xml, "dateEffective").map(t).filter(Number.isFinite);
  const to = xmlAll(xml, "dateExpire").map(t).filter(Number.isFinite);
  return {
    hi: his.length ? Math.max(...his) : UNLIMITED,
    lo: los.length ? Math.min(...los) : 0,
    from: from.length ? Math.min(...from) : undefined,
    to: to.length ? Math.max(...to) : undefined,
  };
}

async function tfrs(): Promise<Area[]> {
  const [list, wfs] = await Promise.all([
    json(TFR_LIST) as Promise<{ notam_id: string; type: string; description: string }[]>,
    json(TFR_WFS, 30000) as Promise<{ features: { properties: Record<string, unknown>; geometry: Geo | null }[] }>,
  ]);
  const active = new Map(list.map((x) => [x.notam_id, x]));
  const geo = new Map<string, [number, number][][]>();
  for (const f of wfs.features) {
    const id = String(f.properties.NOTAM_KEY ?? "").split("-")[0];
    if (!active.has(id)) continue;
    geo.set(id, [...(geo.get(id) ?? []), ...ringsOf(f.geometry)]);
  }
  const ids = [...geo.keys()];
  const details = new Map<string, Awaited<ReturnType<typeof tfrDetail>>>();
  for (let i = 0; i < ids.length; i += 8) {
    const chunk = ids.slice(i, i + 8);
    const got = await Promise.all(chunk.map((id) => tfrDetail(id).catch(() => null)));
    chunk.forEach((id, k) => details.set(id, got[k]));
  }
  return ids.map((id): Area => {
    const l = active.get(id)!;
    const d = details.get(id);
    return {
      id: `tfr-${id}`,
      kind: "TFR",
      sub: l.type,
      name: `${id} · ${l.description}`,
      lo: d?.lo ?? 0,
      hi: d?.hi ?? UNLIMITED,
      from: d?.from,
      to: d?.to,
      rings: geo.get(id)!,
    };
  });
}

const g = globalThis as unknown as { __habAirspace?: { at: number; areas: Area[]; errors: string[] } };

/** Cached for 20 minutes per instance; whichever source fails is left out (and reported). */
export async function airspace() {
  if (g.__habAirspace && Date.now() - g.__habAirspace.at < 20 * 60_000) return g.__habAirspace;
  const errors: string[] = [];
  const [a, b] = await Promise.all([
    sua().catch((e) => (errors.push(`restricted airspace: ${(e as Error).message}`), [] as Area[])),
    tfrs().catch((e) => (errors.push(`TFRs: ${(e as Error).message}`), [] as Area[])),
  ]);
  const out = { at: Date.now(), areas: [...a, ...b], errors };
  if (!errors.length || !g.__habAirspace) g.__habAirspace = out;
  return out;
}
