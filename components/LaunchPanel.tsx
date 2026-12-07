"use client";

import { useState } from "react";
import { altUnit, fromUserAlt, type Units } from "@/lib/ui/format";

const SITES: { name: string; lat: number; lon: number }[] = [
  { name: "Boulder, CO", lat: 40.015, lon: -105.27 },
  { name: "Oakland, CA", lat: 37.72, lon: -122.22 },
  { name: "Hilo, HI", lat: 19.72, lon: -155.05 },
  { name: "Wallops Island, VA", lat: 37.94, lon: -75.46 },
  { name: "Cádiz, ES", lat: 36.53, lon: -6.29 },
  { name: "Tromsø, NO", lat: 69.65, lon: 18.96 },
  { name: "Ascension Island", lat: -7.95, lon: -14.36 },
  { name: "Darwin, AU", lat: -12.42, lon: 130.89 },
  { name: "Okinawa, JP", lat: 26.21, lon: 127.68 },
  { name: "Punta Arenas, CL", lat: -53.0, lon: -70.85 },
];

interface Props {
  point: [number, number] | null;
  setPoint: (p: [number, number]) => void;
  token: string;
  setToken: (t: string) => void;
  units: Units;
  onClose: () => void;
  onLaunched: (id: string) => void;
}

export default function LaunchPanel({ point, setPoint, token, setToken, units, onClose, onLaunched }: Props) {
  const [site, setSite] = useState("");
  const [freeLift, setFreeLift] = useState("25");
  const [ballast, setBallast] = useState("3.0");
  const [payload, setPayload] = useState("1.3");
  const [gas, setGas] = useState<"He" | "H2">("He");
  const [hold, setHold] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const pickSite = (name: string) => {
    const s = SITES.find((x) => x.name === name);
    setSite(name);
    if (s) setPoint([s.lat, s.lon]);
  };

  async function go() {
    setErr(null);
    if (!point) return setErr("Pick a site or click the map first.");
    const fl = Number(freeLift);
    const bl = Number(ballast);
    const pl = Number(payload);
    if (!(fl >= 5 && fl <= 100)) return setErr("Free lift must be 5–100%.");
    if (!(bl >= 0 && bl <= 20)) return setErr("Ballast must be 0–20 kg.");
    if (!(pl >= 0.2 && pl <= 10)) return setErr("Payload must be 0.2–10 kg.");
    const holdM = hold.trim() ? fromUserAlt(Number(hold), units) : undefined;
    if (holdM !== undefined && !(holdM >= 1000 && holdM <= 30000)) return setErr("Hold altitude out of range.");
    setBusy(true);
    try {
      const r = await fetch("/api/launch", {
        method: "POST",
        headers: { "content-type": "application/json", "x-ops-token": token },
        body: JSON.stringify({
          lat: point[0],
          lon: point[1],
          site: site || undefined,
          freeLift: fl / 100,
          ballast: bl,
          payloadMass: pl,
          gas,
          holdAltitude: holdM,
        }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? `launch failed (${r.status})`);
      onLaunched(j.id);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="side-scroll">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span className="callsign" style={{ fontSize: 20 }}>NEW LAUNCH</span>
        <button className="btn ghost" onClick={onClose} aria-label="Close">x</button>
      </div>
      <div className="k" style={{ margin: "4px 0 12px", textTransform: "none" }}>
        Pick a site or click the map. The balloon is released now and flies on live model winds.
      </div>

      <div className="field" style={{ marginBottom: 8 }}>
        <span className="k">Site</span>
        <select className="in" value={site} onChange={(e) => pickSite(e.target.value)}>
          <option value="">Custom (click map)</option>
          {SITES.map((s) => (
            <option key={s.name} value={s.name}>{s.name}</option>
          ))}
        </select>
      </div>
      <div className="grid2" style={{ marginBottom: 8 }}>
        <div className="field">
          <span className="k">Lat</span>
          <input className="in" value={point?.[0] ?? ""} onChange={(e) => setPoint([Number(e.target.value), point?.[1] ?? 0])} />
        </div>
        <div className="field">
          <span className="k">Lon</span>
          <input className="in" value={point?.[1] ?? ""} onChange={(e) => setPoint([point?.[0] ?? 0, Number(e.target.value)])} />
        </div>
      </div>

      <div className="sep" />
      <div className="k" style={{ marginBottom: 6 }}>Vehicle · 50 m³ zero-pressure envelope (2.2 kg)</div>
      <div className="grid2" style={{ marginBottom: 8 }}>
        <div className="field">
          <span className="k">Free lift %</span>
          <input className="in" value={freeLift} onChange={(e) => setFreeLift(e.target.value)} />
        </div>
        <div className="field">
          <span className="k">Ballast kg</span>
          <input className="in" value={ballast} onChange={(e) => setBallast(e.target.value)} />
        </div>
        <div className="field">
          <span className="k">Payload kg</span>
          <input className="in" value={payload} onChange={(e) => setPayload(e.target.value)} />
        </div>
        <div className="field">
          <span className="k">Lift gas</span>
          <select className="in" value={gas} onChange={(e) => setGas(e.target.value as "He" | "H2")}>
            <option value="He">Helium</option>
            <option value="H2">Hydrogen</option>
          </select>
        </div>
      </div>
      <div className="field" style={{ marginBottom: 12 }}>
        <span className="k">Hold altitude after ascent ({altUnit(units)}, optional)</span>
        <input className="in" placeholder={units === "imperial" ? "49000" : "15000"} value={hold} onChange={(e) => setHold(e.target.value)} />
      </div>

      <div className="field" style={{ marginBottom: 12 }}>
        <span className="k">Ops token</span>
        <input className="in" type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="Required in production" />
      </div>

      <button className="btn primary" style={{ width: "100%", padding: 9 }} disabled={busy} onClick={go}>
        {busy ? "LAUNCHING…" : "LAUNCH"}
      </button>
      {err && <div className="err">{err}</div>}
    </div>
  );
}
