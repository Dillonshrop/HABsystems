import type { BalloonRecord, TrackPoint } from "../store";

const esc = (s: string) => s.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]!);
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const coord = (p: TrackPoint) => `${p.lon.toFixed(5)},${p.lat.toFixed(5)},${Math.round(p.alt)}`;

/** Unwrap longitudes across the antimeridian so the line doesn't streak across the globe. */
function unwrapped(track: TrackPoint[]): TrackPoint[] {
  let off = 0;
  return track.map((p, i) => {
    if (i > 0) {
      const d = p.lon - track[i - 1].lon;
      if (d > 180) off -= 360;
      else if (d < -180) off += 360;
    }
    return { ...p, lon: p.lon + off };
  });
}

function placemark(name: string, style: string, p: TrackPoint, desc: string) {
  return `
    <Placemark>
      <name>${esc(name)}</name>
      <styleUrl>#${style}</styleUrl>
      <TimeStamp><when>${iso(p.t)}</when></TimeStamp>
      <description><![CDATA[${desc}]]></description>
      <Point><altitudeMode>absolute</altitudeMode><coordinates>${coord(p)}</coordinates></Point>
    </Placemark>`;
}

/** KML of a flight: 3-D path at true altitude, a time-animated gx:Track, and key event placemarks. */
export function flightKml(rec: BalloonRecord, rawTrack: TrackPoint[]): string {
  const track = unwrapped(rawTrack);
  const first = track[0];
  const last = track[track.length - 1];
  const max = track.reduce((m, p) => (p.alt > m.alt ? p : m), first);
  const hours = (last.t - first.t) / 3600_000;
  const ft = (m: number) => `${Math.round(m * 3.28084).toLocaleString("en-US")} ft (${Math.round(m).toLocaleString("en-US")} m)`;
  const s = rec.state;

  const summary = [
    `Launch site: ${esc(rec.launchSite.name)}`,
    `Launched: ${iso(rec.launchedAt)}`,
    s.landedAt ? `Landed: ${iso(s.landedAt)}` : `Status: ${s.status}`,
    `Duration: ${hours.toFixed(1)} h`,
    `Max altitude: ${ft(max.alt)}`,
    `Ballast dropped: ${Math.round(s.ballastDropped * 1000)} g of ${Math.round((s.ballast + s.ballastDropped) * 1000)} g`,
    `Gas vented: ${Math.round(s.gasVented * 1000)} g ${rec.params.gas}`,
    `Envelope: ${rec.params.vMax} m³ zero-pressure, payload ${rec.params.payloadMass} kg`,
  ].join("<br/>");

  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2">
  <Document>
    <name>${esc(rec.id)} flight</name>
    <description><![CDATA[${summary}]]></description>
    <Style id="path"><LineStyle><color>ff3bd2e9</color><width>3</width></LineStyle><PolyStyle><color>403bd2e9</color></PolyStyle></Style>
    <Style id="anim"><LineStyle><color>ff7ad35f</color><width>2</width></LineStyle><IconStyle><scale>0.8</scale></IconStyle></Style>
    <Style id="launch"><IconStyle><color>ff7ad35f</color><Icon><href>http://maps.google.com/mapfiles/kml/paddle/grn-circle.png</href></Icon></IconStyle></Style>
    <Style id="peak"><IconStyle><color>ff3bd2e9</color><Icon><href>http://maps.google.com/mapfiles/kml/paddle/ylw-stars.png</href></Icon></IconStyle></Style>
    <Style id="land"><IconStyle><color>ffa18f7d</color><Icon><href>http://maps.google.com/mapfiles/kml/paddle/wht-square.png</href></Icon></IconStyle></Style>
    <Placemark>
      <name>Flight path</name>
      <styleUrl>#path</styleUrl>
      <LineString>
        <extrude>1</extrude>
        <tessellate>1</tessellate>
        <altitudeMode>absolute</altitudeMode>
        <coordinates>
${track.map((p) => `          ${coord(p)}`).join("\n")}
        </coordinates>
      </LineString>
    </Placemark>
    <Placemark>
      <name>Flight (time animation)</name>
      <visibility>0</visibility>
      <styleUrl>#anim</styleUrl>
      <gx:Track>
        <altitudeMode>absolute</altitudeMode>
${track.map((p) => `        <when>${iso(p.t)}</when>`).join("\n")}
${track.map((p) => `        <gx:coord>${p.lon.toFixed(5)} ${p.lat.toFixed(5)} ${Math.round(p.alt)}</gx:coord>`).join("\n")}
      </gx:Track>
    </Placemark>${placemark("Launch", "launch", first, `${esc(rec.launchSite.name)}<br/>${iso(first.t)}`)}${placemark(
      "Max altitude",
      "peak",
      max,
      `${ft(max.alt)}<br/>${iso(max.t)}`,
    )}${placemark(s.landedAt ? "Landing" : "Last position", "land", last, `${iso(last.t)}<br/>${ft(last.alt)}`)}
  </Document>
</kml>
`;
}

/** Whole fleet: a folder per balloon with its position, flown path and GFS forecast. */
export function fleetKml(recs: BalloonRecord[], tracks: TrackPoint[]): string {
  const byId = new Map<string, TrackPoint[]>();
  for (const p of tracks) {
    if (!byId.has(p.balloonId)) byId.set(p.balloonId, []);
    byId.get(p.balloonId)!.push(p);
  }
  const folders = recs.map((rec) => {
    const s = rec.state;
    const pk = rec.lastPacket;
    const flown = unwrapped([...(byId.get(rec.id) ?? []), { balloonId: rec.id, t: s.t, lat: s.lat, lon: s.lon, alt: s.alt, vz: s.vz, coarse: true }]);
    const fc = s.status === "landed" ? [] : (rec.prediction?.path ?? []).map(([t, lat, lon, alt]) => ({ balloonId: rec.id, t, lat, lon, alt, vz: 0, coarse: true }));
    const desc = [
      `Status: ${s.status}`,
      `Altitude: ${Math.round(s.alt).toLocaleString("en-US")} m`,
      `Vertical: ${s.vz.toFixed(1)} m/s`,
      pk ? `Ballast: ${Math.round(pk.ballast * 1000)} g (${pk.ballastPct.toFixed(0)}%)` : "",
      pk ? `Packet: ${iso(pk.t)}` : "",
    ]
      .filter(Boolean)
      .join("<br/>");
    const line = (pts: TrackPoint[], style: string, name: string) =>
      pts.length < 2
        ? ""
        : `
      <Placemark><name>${name}</name><styleUrl>#${style}</styleUrl>
        <LineString><tessellate>1</tessellate><altitudeMode>absolute</altitudeMode><coordinates>${unwrapped(pts).map(coord).join(" ")}</coordinates></LineString>
      </Placemark>`;
    return `
    <Folder>
      <name>${esc(rec.id)}</name>
      <Placemark>
        <name>${esc(rec.id)}</name>
        <styleUrl>#${s.status === "landed" ? "landed" : "balloon"}</styleUrl>
        <description><![CDATA[${desc}]]></description>
        <Point><altitudeMode>absolute</altitudeMode><coordinates>${coord(flown[flown.length - 1])}</coordinates></Point>
      </Placemark>${line(flown, s.status === "landed" ? "flownLanded" : "flown", "Flown path")}${line(fc, "forecast", "Forecast (HRRR→ECMWF·GFS·ICON)")}
    </Folder>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
  <Document>
    <name>HAB fleet · ${iso(Date.now())}</name>
    <Style id="balloon"><IconStyle><color>ff3bd2e9</color><scale>0.9</scale><Icon><href>http://maps.google.com/mapfiles/kml/shapes/placemark_circle.png</href></Icon></IconStyle><LabelStyle><scale>0.8</scale></LabelStyle></Style>
    <Style id="landed"><IconStyle><color>ffa18f7d</color><scale>0.7</scale><Icon><href>http://maps.google.com/mapfiles/kml/shapes/placemark_circle.png</href></Icon></IconStyle><LabelStyle><scale>0.7</scale></LabelStyle></Style>
    <Style id="flown"><LineStyle><color>ff3bd2e9</color><width>2.5</width></LineStyle></Style>
    <Style id="flownLanded"><LineStyle><color>ffa18f7d</color><width>2</width></LineStyle></Style>
    <Style id="forecast"><LineStyle><color>b4ffffff</color><width>1.5</width></LineStyle></Style>${folders.join("")}
  </Document>
</kml>
`;
}
