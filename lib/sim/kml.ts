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
