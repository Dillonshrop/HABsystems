"use client";

import { useEffect, useRef, useState } from "react";
import { altUnit, fmtAlt, fromUserAlt, type Units } from "@/lib/ui/format";
import type { BalloonRecord } from "@/lib/store/types";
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
  preview: BalloonRecord | null;
  onPreview: (rec: BalloonRecord | null) => void;
  plannerOpen: boolean;
  setPlannerOpen: (v: boolean) => void;
  soundings: "auto" | "0" | "1" | "2"; // shared with the planner, which can change it on the prediction
  setSoundings: (v: "auto" | "0" | "1" | "2") => void;
  canCommand: boolean;
}

export default function LaunchPanel(props: Props) {
  const { point, setPoint, token, setToken, units, sites, reloadSites, onClose, onLaunched, preview, onPreview, plannerOpen, setPlannerOpen, soundings, setSoundings, canCommand } = props;
  const [launchAt, setLaunchAt] = useState(""); // datetime-local, UTC; empty = now
  const [horizonH, setHorizonH] = useState("72");
  const [predicting, setPredicting] = useState(false);
  // Free-text lat/lon (so "-" or "35." can be typed); synced when the point changes from the map or a site.
  const [latText, setLatText] = useState("");
  const [lonText, setLonText] = useState("");
  useEffect(() => {
    if (point && Number(latText) !== point[0]) setLatText(String(point[0]));
    if (point && Number(lonText) !== point[1]) setLonText(String(point[1]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [point]);
  const editLatLon = (la: string, lo: string) => {
    setLatText(la);
    setLonText(lo);
    const a = Number(la);
    const b = Number(lo);
    if (la.trim() && lo.trim() && Number.isFinite(a) && Number.isFinite(b) && Math.abs(a) <= 85 && Math.abs(b) <= 180) setPoint([a, b]);
  };
  const [site, setSite] = useState("");
  const [freeLift, setFreeLift] = useState("25");
  const [ballast, setBallast] = useState("4.0");
  const [profile, setProfile] = useState<"standard" | "strat" | "radiosonde">("standard");
  const sonde = profile === "radiosonde";
  const pickProfile = (v: "standard" | "strat" | "radiosonde") => {
    setProfile(v);
    setBallast(v === "strat" ? "5.0" : v === "radiosonde" ? "0" : "4.0");
    setFreeLift(v === "radiosonde" ? "810" : "25"); // radiosonde: neck lift in grams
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

  /** The launch request body from the form, or an error message. */
  function body(): Record<string, unknown> | string {
    if (!point) return "Pick a site or click the map first.";
    const fl = Number(freeLift);
    const bl = Number(ballast);
    const pl = Number(payload);
    if (sonde && !(fl >= 300 && fl <= 2500)) return "Neck lift must be 300–2,500 g.";
    if (!sonde && !(fl >= 5 && fl <= 100)) return "Free lift must be 5–100%.";
    if (!sonde && !(bl >= 0 && bl <= 20)) return "Ballast must be 0–20 kg.";
    if (!sonde && !(pl >= 0.2 && pl <= 10)) return "Payload must be 0.2–10 kg.";
    const holdM = hold.trim() ? fromUserAlt(Number(hold), units) : undefined;
    return {
      lat: point[0],
      lon: point[1],
      site: site || undefined,
      // Radiosonde: neck lift (g) → free lift as a fraction of balloon 600 g + RS41 84 g + unwinder 31 g.
      freeLift: sonde ? (fl / 1000 - 0.115) / 0.715 : fl / 100,
      ballast: bl,
      payloadMass: pl,
      gas,
      holdAltitude: sonde ? undefined : holdM,
      soundings: soundings === "auto" ? null : Number(soundings),
      profile,
    };
  }

  async function predict() {
    setErr(null);
    const b = body();
    if (typeof b === "string") return setErr(b);
    const at = launchAt ? Date.parse(`${launchAt}:00Z`) : undefined;
    if (at !== undefined && !(at >= Date.now() - 5 * 60_000 && at <= Date.now() + 72 * 3600_000)) return setErr("Launch time must be within the next 72 h (UTC).");
    const h = Number(horizonH);
    if (!(h >= 6 && h <= 120)) return setErr("Prediction length must be 6–120 h.");
    setPredicting(true);
    try {
      const r = await fetch("/api/launch/preview", {
        method: "POST",
        headers: { "content-type": "application/json", "x-ops-token": token },
        body: JSON.stringify({ ...b, launchAt: at, horizonH: h }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? `prediction failed (${r.status})`);
      if (!j.prediction?.path?.length) throw new Error("No forecast winds yet for this site; try again in a minute.");
      onPreview(j as BalloonRecord);
      setPlannerOpen(true);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setPredicting(false);
    }
  }

  // Changing soundings per day (here or in the planner) re-runs an open prediction.
  const lastSoundings = useRef(soundings);
  useEffect(() => {
    if (lastSoundings.current === soundings) return;
    lastSoundings.current = soundings;
    if (preview && !predicting) predict();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [soundings]);

  async function go() {
    setErr(null);
    const b = body();
    if (typeof b === "string") return setErr(b);
    setBusy(true);
    try {
      const r = await fetch("/api/launch", {
        method: "POST",
        headers: { "content-type": "application/json", "x-ops-token": token },
        body: JSON.stringify(b),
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
        Pick a saved site or click the map. Predict first to see the forecast track (HRRR, then ECMWF) and the trajectories you could take; LAUNCH NOW releases the balloon on live model winds and it takes over autonomously at float.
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
          <input className="in" value={latText} onChange={(e) => editLatLon(e.target.value, lonText)} />
        </div>
        <div className="field">
          <span className="k">Lon</span>
          <input className="in" value={lonText} onChange={(e) => editLatLon(latText, e.target.value)} />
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
          <option value="radiosonde">Traditional radiosonde · Kaymont 600 g latex + Vaisala RS41-SGP, no control</option>
        </select>
      </div>
      <div className="k" style={{ marginBottom: 6, textTransform: "none" }}>
        {sonde
          ? "Vehicle · Kaymont 600 g latex balloon (bursts at 6.02 m diameter, ~114 m³) · RS41-SGP sonde 84 g on a 31 g unwinder with 50 m of line. No ballast, no valve, no parachute: it climbs until the balloon bursts, then falls fast with the shredded latex. Telemetry every second."
          : profile === "strat"
          ? "Vehicle · 130 m³ envelope (4.0 kg), floats ~20–22 km. Sounding dips stay above 11.5 km; cruise stays below 22.5 km."
          : "Vehicle · 50 m³ envelope with 5% pressure margin (2.2 kg)"}
      </div>
      <div className="grid2" style={{ marginBottom: 8 }}>
        <div className="field">
          <span className="k">{sonde ? "Neck lift g" : "Free lift %"}</span>
          <input className="in" value={freeLift} onChange={(e) => setFreeLift(e.target.value)} />
        </div>
        {!sonde && <div className="field">
          <span className="k">Ballast kg</span>
          <input className="in" value={ballast} onChange={(e) => setBallast(e.target.value)} />
        </div>}
        {!sonde && <div className="field">
          <span className="k">Payload kg</span>
          <input className="in" value={payload} onChange={(e) => setPayload(e.target.value)} />
        </div>}
        <div className="field">
          <span className="k">Lift gas</span>
          <select className="in" value={gas} onChange={(e) => setGas(e.target.value as "He" | "H2")}>
            <option value="He">Helium</option>
            <option value="H2">Hydrogen</option>
          </select>
        </div>
      </div>
      {sonde && (
        <div className="k" style={{ marginBottom: 8, textTransform: "none" }}>
          Neck lift {Math.round(Number(freeLift) || 0)} g − sonde 84 g − unwinder 31 g = free lift {Math.round((Number(freeLift) || 0) - 115)} g
        </div>
      )}
      {!sonde && <div className="field" style={{ marginBottom: 8 }}>
        <span className="k">Autonomous soundings per day</span>
        <select className="in" value={soundings} onChange={(e) => setSoundings(e.target.value as typeof soundings)}>
          <option value="auto">Automatic (2 while ballast ≥80%, 1 to 35%, then none)</option>
          <option value="2">2 · 00Z and 12Z</option>
          <option value="1">1 · whichever is nearest local dawn</option>
          <option value="0">None</option>
        </select>
      </div>}
      {!sonde && <div className="field" style={{ marginBottom: 12 }}>
        <span className="k">Hold altitude after ascent ({altUnit(units)}, optional — disables autonomy)</span>
        <input className="in" placeholder={units === "imperial" ? "49000" : "15000"} value={hold} onChange={(e) => setHold(e.target.value)} />
      </div>}

      <div className="sep" />
      <div className="k" style={{ marginBottom: 6 }}>Pre-launch prediction</div>
      <div className="grid2" style={{ marginBottom: 8 }}>
        <div className="field">
          <span className="k">Launch time (UTC, blank = now)</span>
          <input className="in" type="datetime-local" value={launchAt} onChange={(e) => setLaunchAt(e.target.value)} />
        </div>
        <div className="field">
          <span className="k">Predict for (h)</span>
          <input className="in" value={horizonH} onChange={(e) => setHorizonH(e.target.value)} />
        </div>
      </div>
      <button className="btn" style={{ width: "100%", marginBottom: 6 }} disabled={predicting} onClick={predict}>
        {predicting ? "PREDICTING…" : preview ? "RE-RUN PREDICTION" : "PREDICT FLIGHT"}
      </button>
      {preview?.prediction && <PreviewSummary rec={preview} units={units} plannerOpen={plannerOpen} setPlannerOpen={setPlannerOpen} onClear={() => onPreview(null)} />}

      {canCommand ? (
        <div className="k" style={{ margin: "12px 0", textTransform: "none", color: "var(--green)" }}>Command code verified on this device.</div>
      ) : (
        <div className="field" style={{ margin: "12px 0" }}>
          <span className="k">Command code (or save it in Menu › Settings)</span>
          <input className="in" type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="Required to predict and launch" autoComplete="off" />
        </div>
      )}

      <button className="btn primary" style={{ width: "100%", padding: 9 }} disabled={busy} onClick={go}>
        {busy ? "LAUNCHING…" : "LAUNCH NOW"}
      </button>
      {err && <div className="err">{err}</div>}
    </div>
  );
}

/** Key numbers from the pre-launch prediction. */
function PreviewSummary({ rec, units, plannerOpen, setPlannerOpen, onClear }: { rec: BalloonRecord; units: Units; plannerOpen: boolean; setPlannerOpen: (v: boolean) => void; onClear: () => void }) {
  const p = rec.prediction!;
  const path = p.path;
  const t0 = rec.state.t;
  // Float: the first point after the climb where the vertical rate drops below 0.3 m/s.
  const floatAt = path.find((q, i) => i > 0 && q[3] > 5000 && Math.abs(q[3] - path[i - 1][3]) / Math.max(1, (q[0] - path[i - 1][0]) / 1000) < 0.3);
  const top = floatAt ? floatAt[3] : path.reduce((m, q) => Math.max(m, q[3]), 0);
  const last = path[path.length - 1];
  const dips = p.suggestions.filter((s) => (s.kind ?? "dips") === "dips").length;
  return (
    <div className="box" style={{ marginBottom: 6, lineHeight: 1.6 }}>
      <div className="k" style={{ textTransform: "none" }}>
        Launch {new Date(t0).toISOString().slice(5, 16).replace("T", " ")}Z · HRRR→ECMWF · {p.horizonH} h
      </div>
      <div>Float ≈ {fmtAlt(top, units)}{floatAt ? ` after ${((floatAt[0] - t0) / 3600_000).toFixed(1)} h` : ""}</div>
      <div>End {last[1].toFixed(1)}°, {last[2].toFixed(1)}° at {fmtAlt(last[3], units)}{rec.state.status === "landed" ? " (landed)" : ""}</div>
      <div className="k" style={{ textTransform: "none" }}>{dips} suggested cruise altitudes, with sounding dips or fixed — in the planner and on the map (Suggestions on)</div>
      <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
        <button className="btn primary" onClick={() => setPlannerOpen(!plannerOpen)}>{plannerOpen ? "HIDE PLANNER" : "OPEN PLANNER"}</button>
        <button className="btn ghost" onClick={onClear}>clear</button>
      </div>
    </div>
  );
}
