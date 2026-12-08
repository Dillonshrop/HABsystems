"use client";

import { useState } from "react";
import { altUnit, fromUserAlt, type Units } from "@/lib/ui/format";
import type { Site } from "./MenuDrawer";

interface Props {
  point: [number, number] | null;
  setPoint: (p: [number, number]) => void;
  token: string;
  setToken: (t: string) => void;
  units: Units;
  sites: Site[];
  reloadSites: () => Promise<void>;
  onClose: () => void;
  onLaunched: (id: string) => void;
}

export default function LaunchPanel({ point, setPoint, token, setToken, units, sites, reloadSites, onClose, onLaunched }: Props) {
  const [site, setSite] = useState("");
  const [freeLift, setFreeLift] = useState("25");
  const [ballast, setBallast] = useState("4.0");
  const [soundings, setSoundings] = useState<"auto" | "0" | "1" | "2">("auto");
  const [profile, setProfile] = useState<"standard" | "strat">("standard");
  const pickProfile = (v: "standard" | "strat") => {
    setProfile(v);
    setBallast(v === "strat" ? "5.0" : "4.0");
  };
  const [saveName, setSaveName] = useState("");
  const [saved, setSaved] = useState<string | null>(null);
  const [payload, setPayload] = useState("1.3");
  const [gas, setGas] = useState<"He" | "H2">("He");
  const [hold, setHold] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const pickSite = (name: string) => {
    const s = sites.find((x) => x.name === name);
    setSite(name);
    if (s) setPoint([s.lat, s.lon]);
  };

  async function saveSite() {
    setErr(null);
    setSaved(null);
    if (!point) return setErr("Pick a point on the map first.");
    if (!saveName.trim()) return setErr("Give the site a name.");
    const r = await fetch("/api/sites", {
      method: "POST",
      headers: { "content-type": "application/json", "x-ops-token": token },
      body: JSON.stringify({ name: saveName.trim(), lat: point[0], lon: point[1] }),
    });
    const j = await r.json();
    if (!r.ok) return setErr(j.error ?? "could not save site");
    await reloadSites();
    setSite(j.name);
    setSaveName("");
    setSaved(`Saved ${j.name}`);
  }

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
          soundings: soundings === "auto" ? null : Number(soundings),
          profile,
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
        Pick a saved site or click the map. The balloon is released now, flies on live model winds and takes over autonomously at float.
      </div>

      <div className="field" style={{ marginBottom: 8 }}>
        <span className="k">Site</span>
        <select className="in" value={site} onChange={(e) => pickSite(e.target.value)}>
          <option value="">{sites.length ? "Custom (click map)" : "No saved sites — click the map"}</option>
          {sites.map((s) => (
            <option key={s.id} value={s.name}>{s.name}</option>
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

      {point && !sites.some((x) => x.name === site) && (
        <div style={{ display: "flex", gap: 4, marginBottom: 8 }}>
          <input className="in" placeholder="Save this point as…" value={saveName} onChange={(e) => setSaveName(e.target.value)} />
          <button className="btn" onClick={saveSite}>SAVE SITE</button>
        </div>
      )}
      {saved && <div className="ok" style={{ marginBottom: 6 }}>{saved}</div>}

      <div className="sep" />
      <div className="field" style={{ marginBottom: 8 }}>
        <span className="k">Flight profile</span>
        <select className="in" value={profile} onChange={(e) => pickProfile(e.target.value as typeof profile)}>
          <option value="standard">Standard · 50 m³ envelope, floats ~16 km, soundings down toward the safe floor</option>
          <option value="strat">Stratospheric · 130 m³ envelope, autonomous flight kept within 9–24 km</option>
        </select>
      </div>
      <div className="k" style={{ marginBottom: 6, textTransform: "none" }}>
        {profile === "strat"
          ? "Vehicle · 130 m³ envelope (4.0 kg), floats ~20–22 km. Sounding dips stay above 11.5 km; cruise stays below 22.5 km."
          : "Vehicle · 50 m³ envelope with 5% pressure margin (2.2 kg)"}
      </div>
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
      <div className="field" style={{ marginBottom: 8 }}>
        <span className="k">Autonomous soundings per day</span>
        <select className="in" value={soundings} onChange={(e) => setSoundings(e.target.value as typeof soundings)}>
          <option value="auto">Automatic (2 while ballast ≥80%, 1 to 35%, then none)</option>
          <option value="2">2 · 00Z and 12Z</option>
          <option value="1">1 · whichever is nearest local dawn</option>
          <option value="0">None</option>
        </select>
      </div>
      <div className="field" style={{ marginBottom: 12 }}>
        <span className="k">Hold altitude after ascent ({altUnit(units)}, optional — disables autonomy)</span>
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
