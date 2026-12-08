/**
 * "Where is it?" for broadcast captions: nearest city or town ("Dallas, TX, USA"), otherwise the region
 * ("Krasnoyarsk Krai, Russia"), otherwise the sea or ocean basin ("Northeast Pacific", "Gulf of Mexico").
 * Land names come from OpenStreetMap Nominatim (one request per ~10 km cell, cached); water is named here.
 */

const SHORT_COUNTRY: Record<string, string> = {
  "United States": "USA",
  "United Kingdom": "UK",
  "United Arab Emirates": "UAE",
  "Russian Federation": "Russia",
  "People's Republic of China": "China",
};
const ABBREV_REGION = new Set(["us", "ca", "au"]); // use the state / province code: TX, ON, NSW

// [name, latMin, latMax, lonMin, lonMax] — checked in order, so smaller seas come first.
const SEAS: [string, number, number, number, number][] = [
  ["Gulf of Mexico", 18, 31, -98, -81],
  ["Caribbean Sea", 9, 22, -88, -60],
  ["Gulf of California", 22, 32, -115, -106],
  ["Hudson Bay", 51, 64, -95, -77],
  ["Gulf of Alaska", 54, 61, -155, -135],
  ["Bering Sea", 52, 66, 162, 180],
  ["Bering Sea", 52, 66, -180, -157],
  ["Labrador Sea", 53, 66, -64, -45],
  ["Gulf of St. Lawrence", 45, 51, -67, -56],
  ["Black Sea", 40.5, 47, 27, 42],
  ["Caspian Sea", 36.5, 47.5, 46.5, 55],
  ["Baltic Sea", 53, 66, 10, 30],
  ["North Sea", 51, 61, -4, 9],
  ["Mediterranean Sea", 30, 46, -6, 36],
  ["Red Sea", 12, 30, 32, 44],
  ["Persian Gulf", 23, 30.5, 47, 57],
  ["Arabian Sea", 5, 25, 50, 75],
  ["Bay of Bengal", 5, 23, 80, 95],
  ["South China Sea", 0, 23, 105, 121],
  ["East China Sea", 23, 33, 119, 130],
  ["Sea of Japan", 33, 52, 127, 142],
  ["Sea of Okhotsk", 43, 62, 135, 163],
  ["Philippine Sea", 5, 30, 121, 140],
  ["Coral Sea", -30, -10, 142, 165],
  ["Tasman Sea", -45, -30, 150, 172],
  ["Gulf of Guinea", -5, 6, -10, 10],
  ["Norwegian Sea", 61, 72, -5, 15],
  ["Barents Sea", 68, 80, 15, 60],
];

export function waterName(lat: number, lon: number) {
  for (const [n, a, b, c, d] of SEAS) if (lat >= a && lat <= b && lon >= c && lon <= d) return n;
  if (lat > 66) return "Arctic Ocean";
  if (lat < -60) return "Southern Ocean";
  let ocean: "Atlantic" | "Pacific" | "Indian";
  if ((lat < 30 && lon >= 20 && lon < 100) || (lat < 0 && lon >= 100 && lon < 135)) ocean = "Indian";
  else if (lat >= 0 && lon > -98 && lon < 20 && !(lat < 20 && lon < -84)) ocean = "Atlantic";
  else if (lat < 0 && lon > -70 && lon < 20) ocean = "Atlantic";
  else ocean = "Pacific";
  if (ocean === "Indian") return lat > -15 ? "North Indian Ocean" : "South Indian Ocean";
  if (Math.abs(lat) < 8) return `Equatorial ${ocean}`;
  const ns = lat > 0 ? "North" : "South";
  let ew = "";
  if (ocean === "Pacific") ew = lon > 0 && lon < 165 ? "west" : lon < -160 || lon >= 165 ? "" : "east";
  else ew = lon < -40 ? "west" : "east";
  return ew ? `${ns}${ew} ${ocean}` : `${ns} ${ocean}`;
}

interface Nominatim {
  error?: string;
  addresstype?: string;
  address?: Record<string, string>;
}

const cache = new Map<string, { at: number; place: Place }>();
export interface Place {
  label: string;
  kind: "city" | "region" | "water";
}

export async function placeName(lat: number, lon: number): Promise<Place> {
  const key = `${lat.toFixed(1)},${lon.toFixed(1)}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 7 * 86400_000) return hit.place;
  let place: Place = { label: waterName(lat, lon), kind: "water" };
  try {
    const r = await fetch(
      `https://nominatim.openstreetmap.org/reverse?lat=${lat.toFixed(2)}&lon=${lon.toFixed(2)}&zoom=10&format=jsonv2&accept-language=en`,
      { headers: { "user-agent": "HAB-fleet-simulator/1.0 (weather balloon simulation)" }, signal: AbortSignal.timeout(8000) },
    );
    if (r.ok) {
      const j = (await r.json()) as Nominatim;
      const a = j.address;
      if (!j.error && a) {
        const cc = (a.country_code ?? "").toLowerCase();
        const country = SHORT_COUNTRY[a.country ?? ""] ?? a.country ?? "";
        const iso = a["ISO3166-2-lvl4"]?.split("-")[1];
        const region = ABBREV_REGION.has(cc) && iso ? iso : (a.state ?? a.region ?? a.province ?? "");
        const city = a.city ?? a.town ?? a.municipality;
        if (city) place = { label: [city, region, country].filter(Boolean).join(", "), kind: "city" };
        else if (a.state || a.region || a.province || a.county) {
          place = { label: [a.state ?? a.region ?? a.province ?? a.county, country].filter(Boolean).join(", "), kind: "region" };
        } else if (country) place = { label: country, kind: "region" };
      }
    }
  } catch {
    /* fall back to the water / basin name */
  }
  cache.set(key, { at: Date.now(), place });
  if (cache.size > 5000) cache.clear();
  return place;
}
