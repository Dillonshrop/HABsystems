"use client";

import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { trackAt } from "@/lib/ui/live";
import { createPortal } from "react-dom";
import type { BalloonDetail } from "@/lib/ui/types";
import { labelOf } from "@/lib/wind/models";
import {
  ago,
  altUnit,
  clock,
  duration,
  fmtAlt,
  fmtLat,
  fmtRate,
  fmtSpeed,
  fmtTemp,
  fromUserAlt,
  STATUS_COLOR,
  toUserAlt,
  windDir,
  type Units,
} from "@/lib/ui/format";
import { AltitudeChart, BalloonGlyph, RadiosondeGlyph } from "./charts";
import SkewT, { buildProfile, liftParcel } from "./SkewT";
import { fmtDT, fmtP, fmtT, fmtW, useUnitPrefs } from "@/lib/ui/unitprefs";

type Tab = "mission" | "soundings" | "command";

interface Props {
  d: BalloonDetail;
  units: Units;
  now: number;
  token: string;
  setToken: (t: string) => void;
  onClose: () => void;
  onChanged: () => Promise<void>;
  plannerOpen: boolean;
  setPlannerOpen: (v: boolean) => void;
  showSpaghetti: boolean;
  setShowSpaghetti: (v: boolean) => void;
  canCommand: boolean; // a verified command code is saved on this device
  replayT: number | null; // time being replayed in the flight history (null = live / not replaying)
  setReplayT: Dispatch<SetStateAction<number | null>>;
  /** Landing zone being drawn on the map ([lat, lon] vertices; null = not drawing). */
  zoneDraft: [number, number][] | null;
  setZoneDraft: (z: [number, number][] | null) => void;
}

export default function MissionPanel(props: Props) {
  const { d, units, now, token, setToken, onClose, onChanged } = props;
  const [tab, setTab] = useState<Tab>("mission");
  const tabs: Tab[] = props.canCommand ? ["mission", "soundings", "command"] : ["mission", "soundings"];
  const shown = tabs.includes(tab) ? tab : "mission";
  return (
    <div className="side-scroll">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span className="callsign">{d.id}</span>
        <button className="btn ghost" onClick={onClose} aria-label="Close">x</button>
      </div>
      <div className="tabs">
        {tabs.map((t) => (
          <button key={t} className={`tab${shown === t ? " on" : ""}`} onClick={() => setTab(t)}>
            {t === "mission" ? "MISSION CONTROL" : t.toUpperCase()}
          </button>
        ))}
      </div>
      {shown === "mission" && <Mission d={d} units={units} now={now} replayT={props.replayT} setReplayT={props.setReplayT} />}
      {shown === "soundings" && <Soundings d={d} units={units} />}
      {shown === "command" && (
        <CommandDesk
          d={d}
          units={units}
          now={now}
          token={token}
          setToken={setToken}
          onChanged={onChanged}
          plannerOpen={props.plannerOpen}
          setPlannerOpen={props.setPlannerOpen}
          showSpaghetti={props.showSpaghetti}
          setShowSpaghetti={props.setShowSpaghetti}
          zoneDraft={props.zoneDraft}
          setZoneDraft={props.setZoneDraft}
        />
      )}
    </div>
  );
}

/**
 * The envelope at this moment: between packets the altitude is carried forward at the last vertical rate,
 * pressure follows hydrostatically (scale height from the packet's air temperature) and the slack gas
 * volume scales as 1/P (ideal gas, gas temperature held), capped at full inflation.
 */
function LiveGlyph({ p, landed, now, latex, burst }: { p: NonNullable<BalloonDetail["lastPacket"]>; landed: boolean; now: number; latex?: boolean; burst?: boolean }) {
  const dt = landed ? 0 : Math.max(0, Math.min(90, (now - p.t) / 1000));
  const dz = p.vz * dt;
  const P = p.P * Math.exp(-dz / ((287.05 * p.T) / 9.80665));
  const free = (p.fill * p.P) / P; // V/Vmax if the film could stretch
  const fill = Math.min(1, free);
  const vol = (p.volume / Math.max(1e-6, p.fill)) * fill;
  const sp = free > 1 ? Math.max((p.superpressure ?? 0) / Math.max(1, p.P), free - 1) : 0;
  if (latex) {
    return (
      <RadiosondeGlyph
        fill={burst ? 0 : fill}
        burst={!!burst}
        caption={burst ? "BURST" : `${(2 * Math.cbrt((3 * vol) / (4 * Math.PI))).toFixed(1)} m Ø · ${Math.round(P / 100)} hPa`}
      />
    );
  }
  return (
    <BalloonGlyph
      fill={fill}
      superpressure={sp}
      loading={(p.ice ?? 0) + (p.water ?? 0)}
      caption={`${Math.round(fill * 100)}% · ${vol.toFixed(vol < 10 ? 1 : 0)} m³ · ${Math.round(P / 100)} hPa`}
    />
  );
}

/** Place name for the caption ("Dallas, TX, USA"), looked up per ~10 km cell and cached for the session. */
const placeCache = new Map<string, string>();
function usePlace(lat?: number, lon?: number) {
  const key = lat == null || lon == null ? null : `${lat.toFixed(1)},${lon.toFixed(1)}`;
  const [label, setLabel] = useState<string | null>(key ? placeCache.get(key) ?? null : null);
  useEffect(() => {
    if (!key) return;
    const hit = placeCache.get(key);
    if (hit) return setLabel(hit);
    let alive = true;
    const [a, b] = key.split(",");
    fetch(`/api/geo?lat=${a}&lon=${b}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (j?.label) placeCache.set(key, j.label);
        if (alive && j?.label) setLabel(j.label);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [key]);
  return label;
}

const MODE_LABEL: Record<string, string> = {
  auto: "Autonomous",
  suggested: "Autonomous · suggested path",
  plan: "Manual plan",
  maneuver: "Manual manoeuvre",
  hold: "Altitude hold",
  free: "Free drift",
  terminated: "Terminated",
  landed: "Recovered",
};

/** Replay the flight along its track (landed or still flying): play/pause, speed, and a scrub bar from launch
 * to touchdown or the latest fix. */
function Replay({ d, units, t, setT }: { d: BalloonDetail; units: Units; t: number | null; setT: Dispatch<SetStateAction<number | null>> }) {
  const start = d.track[0]?.[0] ?? d.launchedAt;
  const end = d.state.landedAt ?? d.track.at(-1)?.[0] ?? start;
  const span = Math.max(60_000, end - start);
  // Default speed plays the whole flight in about a minute.
  const speeds = [60, 300, 900, 3600, 14400];
  const [speed, setSpeed] = useState(() => speeds.reduce((a, b) => (Math.abs(span / 60_000 - b) < Math.abs(span / 60_000 - a) ? b : a)));
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    if (!playing) return;
    let last = performance.now();
    let raf = 0;
    const tickFn = (n: number) => {
      const dt = n - last;
      last = n;
      setT((prev) => {
        const next = (prev ?? start) + dt * speed;
        if (next >= end) {
          setPlaying(false);
          return end;
        }
        return next;
      });
      raf = requestAnimationFrame(tickFn);
    };
    raf = requestAnimationFrame(tickFn);
    return () => cancelAnimationFrame(raf);
  }, [playing, speed, start, end, setT]);
  const cur = t ?? end;
  const q = trackAt(d.track, cur);
  const play = () => {
    if (!playing && (t == null || t >= end)) setT(start);
    setPlaying(!playing);
  };
  const spd = (x: number) => (x >= 3600 ? `${x / 3600} h/s` : `${x / 60} min/s`);
  return (
    <div className="replay">
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <button className="btn primary" onClick={play} style={{ minWidth: 34 }} aria-label={playing ? "Pause replay" : "Play replay"}>{playing ? "❚❚" : "▶"}</button>
        <span className="k" style={{ flex: 1 }}>{d.state.status === "landed" ? "Flight replay" : "Flight history"}</span>
        <select className="in" style={{ width: "auto", padding: "3px 4px" }} value={speed} onChange={(e) => setSpeed(Number(e.target.value))} title="Replay speed">
          {speeds.map((x) => <option key={x} value={x}>{spd(x)}</option>)}
        </select>
        {t != null && <button className="btn" onClick={() => { setPlaying(false); setT(null); }} title={d.state.status === "landed" ? "Back to the landed position" : "Back to the live position"}>{d.state.status === "landed" ? "EXIT" : "LIVE"}</button>}
      </div>
      <input
        type="range"
        className="replay-bar"
        min={start}
        max={end}
        step={1000}
        value={cur}
        onChange={(e) => { setPlaying(false); setT(Number(e.target.value)); }}
        aria-label="Replay time"
      />
      <div style={{ display: "flex", justifyContent: "space-between" }} className="k">
        <span>T+{clock(cur - d.launchedAt)}</span>
        <span>{new Date(cur).toISOString().slice(5, 16).replace("T", " ")}Z</span>
        <span>{q ? fmtAlt(q[3], units) : "—"}</span>
      </div>
    </div>
  );
}

function Mission({ d, units, now, replayT, setReplayT }: { d: BalloonDetail; units: Units; now: number; replayT: number | null; setReplayT: Dispatch<SetStateAction<number | null>> }) {
  const p = d.lastPacket;
  const s = d.state;
  const up = useUnitPrefs(units);
  const place = usePlace(p?.lat, p?.lon);
  const [tech, setTech] = useState(false);
  if (!p) return <div className="k">Waiting for first packet…</div>;
  const sonde = !!d.params.latex;
  const burst = !!s.burstAt;
  const wspd = Math.hypot(p.windU, p.windV);
  const wdir = String(windDir(p.windU, p.windV)).padStart(3, "0");
  const landed = s.status === "landed";
  const verb = landed
    ? "Landed near"
    : s.status === "ascending"
      ? "Climbing over"
      : s.status === "descending" || s.status === "terminated"
        ? burst ? "Falling over" : "Descending over"
        : "Cruising over";
  const statusText = burst && !landed ? "BURST · FALLING" : s.status.toUpperCase();
  const mode = sonde ? "Radiosonde · no control" : MODE_LABEL[p.mode ?? "auto"] ?? p.mode;
  const diam = 2 * Math.cbrt((3 * p.volume) / (4 * Math.PI));
  const maxAlt = Math.max(p.alt, ...d.track.map((q) => q[3]));
  const rq = replayT != null ? trackAt(d.track, replayT) : null;
  const T = (k: number) => (
    <button className="tog" onClick={up.nextTemp} title="Click to switch °C / °F">{fmtT(k, up.temp)}</button>
  );
  return (
    <div className="mc">
      <div className="mc-loc">
        <div className="mc-verb">{verb}</div>
        <div className="mc-place">{place ?? `${p.lat.toFixed(2)}°, ${p.lon.toFixed(2)}°`}</div>
        <div className="mc-chips">
          <span className="chip-s" style={{ color: STATUS_COLOR[s.status], borderColor: STATUS_COLOR[s.status] }}>{statusText}</span>
          <span className="chip-s">{mode}</span>
          {s.plan?.source === "manual" && s.plan.terrainRisk && s.status !== "landed" && (
            <span className="chip-s" style={{ color: "var(--red)", borderColor: "var(--red)" }} title="The operator accepted the crash risk for this plan: terrain avoidance is off">
              TERRAIN AVOIDANCE OFF
            </span>
          )}
        </div>
      </div>

      {landed && (
        <div className="box" style={{ margin: "0 0 10px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <div>
            <div className="k">Touchdown</div>
            <div style={{ color: "var(--hi)" }}>{s.landedAt ? `${new Date(s.landedAt).toISOString().slice(0, 16).replace("T", " ")}Z` : "—"}</div>
            <div className="k" style={{ textTransform: "none" }}>Flight time {duration((s.landedAt ?? p.t) - d.launchedAt)}</div>
          </div>
          <a className="btn primary" href={`/api/balloon/${d.id}/kml`} download={`${d.id}-flight.kml`} style={{ textDecoration: "none" }}>
            DOWNLOAD KML
          </a>
        </div>
      )}
      {landed && d.track.length > 1 && <Replay d={d} units={units} t={replayT} setT={setReplayT} />}
      <WeatherAlerts p={p} units={units} />

      <div className="mc-hero">
        <div style={{ minWidth: 0 }}>
          <div className="k">{rq ? "Altitude · replay" : "Altitude"}</div>
          <div className="mc-big">{fmtAlt(rq ? rq[3] : p.alt, units)}</div>
          <div className="mc-sub">{fmtRate(rq ? rq[4] : p.vz, units)}</div>
          {!rq && (
            <div className="k" style={{ textTransform: "none", marginTop: 2 }} title={`Ground below: ${fmtAlt(p.ground ?? s.ground, units)} MSL`}>
              {fmtAlt(Math.max(0, p.alt - (p.ground ?? s.ground)), units)} AGL
            </div>
          )}
          <div className="k" style={{ marginTop: 10 }}>Mission clock</div>
          <div className="mc-clock">{clock((rq ? rq[0] : (s.landedAt ?? now)) - d.launchedAt)}</div>
          <div className="k" style={{ textTransform: "none" }}>from {d.launchSite.name}</div>
        </div>
        <LiveGlyph p={p} landed={landed} now={now} latex={sonde} burst={burst} />
      </div>

      <div className="mc-tiles">
        <button className="tile" onClick={up.nextTemp} title="Click to switch °C / °F">
          <span className="k">Air</span>
          <span className="val">{fmtT(p.T, up.temp)}</span>
        </button>
        <button className="tile" onClick={up.nextWind} title="Click to switch kt / mph / m/s">
          <span className="k">Wind {wdir}°</span>
          <span className="val">{fmtW(wspd, up.wind)}</span>
        </button>
        <button className="tile" onClick={up.nextPres} title="Click to switch hPa / inHg">
          <span className="k">Pressure</span>
          <span className="val">{fmtP(p.P, up.pres)}</span>
        </button>
      </div>

      <div className="mc-tiles">
        {sonde ? (
          <>
            <div className="tile">
              <span className="k">Balloon</span>
              <span className="val">{burst ? "burst" : `${diam.toFixed(1)} m`}</span>
              <span className="k" style={{ textTransform: "none" }}>bursts at 6.0 m</span>
            </div>
            <div className="tile">
              <span className="k">{burst ? "Burst alt" : "Peak"}</span>
              <span className="val">{fmtAlt(burst ? (s.burstAlt ?? maxAlt) : maxAlt, units)}</span>
            </div>
            <div className="tile">
              <span className="k">Sonde</span>
              <span className="val">RS41</span>
              <span className="k" style={{ textTransform: "none" }}>no parachute</span>
            </div>
          </>
        ) : (
          <>
            <div className="tile">
              <span className="k">Ballast</span>
              <span className="val">{Math.round(p.ballastPct ?? 100)}%</span>
              <span className="k" style={{ textTransform: "none" }}>{(p.ballast * 1000).toFixed(0)} g{(p.ballastQueue ?? 0) > 0.0005 ? " · dropping" : ""}</span>
            </div>
            <div className="tile">
              <span className="k">Envelope</span>
              <span className="val">{Math.round(p.fill * 100)}%</span>
              <span className="k" style={{ textTransform: "none" }}>{p.volume.toFixed(1)} m³</span>
            </div>
            <div className="tile">
              <span className="k">Battery</span>
              <span className="val" style={{ color: p.batteryPct < 20 ? "#f2d43a" : undefined }}>{Math.round(p.batteryPct)}%</span>
              <span className="k" style={{ textTransform: "none" }} title={p.sunInH == null ? "No usable sunlight expected within 36 h" : p.sunInH > 0 ? `Panels out-produce the load again in about ${p.sunInH.toFixed(1)} h` : "Panels are charging"}>
                solar {p.solarW.toFixed(1)} W{p.loadW != null ? ` · load ${p.loadW.toFixed(2)} W` : ""}{(p.linkMin ?? 1) > 1 ? ` · talks every ${p.linkMin} min` : ""}
              </span>
            </div>
          </>
        )}
      </div>

      <button
        className="mc-tech-toggle"
        onClick={() => {
          if (tech && !landed) setReplayT(null); // closing the section ends an in-flight history replay
          setTech(!tech);
        }}
        aria-expanded={tech}
      >
        <span>Technical details</span>
        <span style={{ transform: tech ? "rotate(180deg)" : "none", transition: "transform .15s" }}>▾</span>
      </button>
      {tech && (
        <div className="mc-tech">
          {/* In flight, the flight history (scrub back through it) and the KML so far live here, off the main view. */}
          {!landed && d.track.length > 1 && (
            <div style={{ margin: "0 0 8px" }}>
              <Replay d={d} units={units} t={replayT} setT={setReplayT} />
              <a className="btn" href={`/api/balloon/${d.id}/kml`} download={`${d.id}-flight.kml`} style={{ textDecoration: "none", display: "inline-block" }} title="The whole flight so far, from launch to the latest fix">
                DOWNLOAD KML
              </a>
            </div>
          )}
          <div className="row"><span className="k">Position</span><span>{fmtLat(p.lat)}, {fmtLat(p.lon)}</span></div>
          <div className="row"><span className="k">Mode</span><span>{(p.mode ?? "auto").toUpperCase()}{s.auto?.band ? ` · band ${(s.auto.band.min / 1000).toFixed(0)}–${(s.auto.band.max / 1000).toFixed(0)} km` : ""}</span></div>
          {p.floor ? <div className="row"><span className="k">Safe floor</span><span>{fmtAlt(p.floor, units)}</span></div> : null}
          {p.nextSounding ? <div className="row"><span className="k">Next sounding</span><span>{new Date(p.nextSounding).toISOString().slice(5, 13).replace("T", " ")}Z</span></div> : null}
          <div className="row"><span className="k">Plan</span><span>{s.plan ? (s.plan.source === "auto" ? "autonomous" : s.plan.source === "suggested" ? `suggested, ${s.plan.points.length} pts (autonomous)` : s.plan.points.length === 1 ? `hold ${fmtAlt(s.plan.points[0][1], units)}` : `manual, ${s.plan.points.length} pts`) + (s.plan.aggressive ? " · manoeuvre" : "") : "none"}</span></div>
          <div className="row"><span className="k">Gas temperature</span><span>{T(p.gasT)} <span className="k">({fmtDT(p.gasT - p.T, up.temp)})</span></span></div>
          <div className="row"><span className="k">Lift gas</span><span>{p.gasMass.toFixed(3)} kg {d.params.gas}</span></div>
          <div className="row"><span className="k">Free lift</span><span>{(p.freeLift * 1000).toFixed(0)} g</span></div>
          <div className="row"><span className="k">Gas vented</span><span>{(s.gasVented * 1000).toFixed(0)} g</span></div>
          {!sonde && <div className="row"><span className="k">Envelope pressure</span><span>{p.superpressure ? `+${p.superpressure} Pa (full)` : "slack"}</span></div>}
          <div className="row"><span className="k">Sun elevation</span><span>{p.sunElev.toFixed(1)}°</span></div>
          <div className="row"><span className="k">Ice / water load</span><span>{Math.round((p.ice ?? 0) * 1000)} g / {Math.round((p.water ?? 0) * 1000)} g</span></div>
          <div className="row"><span className="k">Precip at balloon</span><span>{(p.precip ?? 0).toFixed(1)} mm/h{p.radarDbz != null ? ` · radar ${p.radarDbz} dBZ` : ""}</span></div>
          <div className="row"><span className="k">Cloud / icing</span><span>{p.inCloud ? "in cloud" : "clear"}{p.icing ? ` · ${["", "light", "moderate", "severe"][p.icing]} icing` : ""}</span></div>
          <div className="row"><span className="k">Humidity</span><span>{p.rh != null ? `${p.rh}%` : "—"}</span></div>
          <div className="row"><span className="k">Wind models</span><span>{p.models.map(labelOf).join(" · ") || "—"}</span></div>
          <div className="row"><span className="k">Last packet</span><span>{ago(now - p.t)}</span></div>
        </div>
      )}
    </div>
  );
}

function Soundings({ d, units }: { d: BalloonDetail; units: Units }) {
  const list = [...d.soundings].reverse();
  const [idx, setIdx] = useState(0);
  const [big, setBig] = useState(false);
  const cur = list[Math.min(idx, list.length - 1)];
  if (!cur) return <div className="k" style={{ textTransform: "none" }}>No soundings yet. One is recorded on every climb or descent — the autopilot dips for 00Z/12Z.</div>;
  const depth = cur.samples.length ? Math.abs(cur.samples[cur.samples.length - 1][0] - cur.samples[0][0]) : 0;
  const parcel = liftParcel(buildProfile(cur.samples, cur.fill));
  const syn = Math.round((cur.end ?? cur.start) / (12 * 3600_000)) * 12 * 3600_000;
  return (
    <div>
      <div style={{ display: "flex", gap: 6, marginBottom: 8, flexWrap: "wrap" }}>
        {list.map((s, i) => (
          <button key={s.start} className={`btn${i === idx ? " primary" : ""}`} onClick={() => setIdx(i)}>
            {s.kind === "ascent" ? "▲" : "▼"} {new Date(s.end ?? s.start).toISOString().slice(5, 16).replace("T", " ")}Z
          </button>
        ))}
      </div>
      <div className="k" style={{ textTransform: "none", marginBottom: 6 }}>
        {cur.kind} · {fmtAlt(depth, units)} deep · nearest synoptic {new Date(syn).toISOString().slice(11, 13)}Z
        {cur.lat != null ? ` · ${cur.lat.toFixed(2)}, ${cur.lon?.toFixed(2)}` : ""}
      </div>
      <div style={{ position: "relative" }}>
        <SkewT samples={cur.samples} fill={cur.fill} width={312} />
        <button className="btn" style={{ position: "absolute", left: 30, top: 8, padding: "2px 6px" }} onClick={() => setBig(true)} title="Enlarge">⤢</button>
      </div>
      <div className="k" style={{ textTransform: "none", marginTop: 4, lineHeight: 1.5 }}>
        <span style={{ color: "#e05d5d" }}>━</span> T <span style={{ color: "#5fd37a" }}>━</span> Td (solid measured, dashed forecast below the balloon) ·{" "}
        <span style={{ color: "#e8eef3" }}>┅</span> surface parcel · <span style={{ color: "#e05d5d" }}>■</span> CAPE <span style={{ color: "#6a9be6" }}>■</span> CIN
        {parcel ? ` · CAPE ${parcel.cape} · CIN ${parcel.cin} J/kg` : ""}
      </div>
      {big && createPortal(
        <div className="skewt-modal" onClick={() => setBig(false)}>
          <div onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
              <span className="callsign" style={{ fontSize: 16 }}>{d.id} · {cur.kind} sounding {new Date(cur.end ?? cur.start).toISOString().slice(0, 16).replace("T", " ")}Z</span>
              <button className="btn ghost" onClick={() => setBig(false)}>x</button>
            </div>
            <SkewT samples={cur.samples} fill={cur.fill} width={720} />
          </div>
        </div>,
        document.body,
      )}
      <div className="sep" />
      <table className="wind">
        <thead>
          <tr><th>Alt</th><th>P</th><th>T</th><th>RH</th><th>Wind</th></tr>
        </thead>
        <tbody>
          {cur.samples
            .filter((_, i, a) => i % Math.max(1, Math.floor(a.length / 25)) === 0)
            .map((s) => (
              <tr key={s[0] + "-" + s[4]}>
                <td>{fmtAlt(s[0], units)}</td>
                <td>{Math.round(s[4] / 100)}</td>
                <td>{fmtTemp(s[1])}</td>
                <td>{s[5] != null ? `${s[5]}%` : "—"}</td>
                <td>{String(windDir(s[2], s[3])).padStart(3, "0")}° {fmtSpeed(Math.hypot(s[2], s[3]), units)}</td>
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}

function WeatherAlerts({ p, units }: { p: NonNullable<BalloonDetail["lastPacket"]>; units: Units }) {
  const load = (p.ice ?? 0) + (p.water ?? 0);
  const out: { red: boolean; text: string }[] = [];
  if ((p.precip ?? 0) >= 7.6) out.push({ red: true, text: `Heavy precipitation at balloon · ${(p.precip ?? 0).toFixed(1)} mm/h` });
  else if ((p.precip ?? 0) >= 2.5) out.push({ red: false, text: `Moderate precipitation at balloon · ${(p.precip ?? 0).toFixed(1)} mm/h` });
  if ((p.icing ?? 0) >= 2) out.push({ red: (p.icing ?? 0) >= 3, text: `${p.icing === 3 ? "Severe" : "Moderate"} icing conditions` });
  if (load >= 0.05) out.push({ red: load >= 0.3, text: `Envelope loaded with ${Math.round(load * 1000)} g of ${(p.ice ?? 0) > (p.water ?? 0) ? "ice" : "water"}` });
  if (p.floor && p.alt < p.floor - 200 && p.status !== "landed" && p.status !== "ascending") out.push({ red: true, text: `Below safe floor (${fmtAlt(p.floor, units)})` });
  if (!out.length) return null;
  return (
    <>
      {out.map((a) => (
        <div key={a.text} className={`alert${a.red ? " red" : ""}`}>{a.text}</div>
      ))}
    </>
  );
}

function CommandDesk({
  d,
  units,
  now,
  token,
  setToken,
  onChanged,
  plannerOpen,
  setPlannerOpen,
  showSpaghetti,
  setShowSpaghetti,
  zoneDraft,
  setZoneDraft,
}: {
  d: BalloonDetail;
  units: Units;
  now: number;
  token: string;
  setToken: (t: string) => void;
  onChanged: () => Promise<void>;
  plannerOpen: boolean;
  setPlannerOpen: (v: boolean) => void;
  showSpaghetti: boolean;
  setShowSpaghetti: (v: boolean) => void;
  zoneDraft: [number, number][] | null;
  setZoneDraft: (z: [number, number][] | null) => void;
}) {
  const [vent, setVent] = useState("30");
  const [aggr, setAggr] = useState(false);
  const [soundings, setSoundings] = useState<string>(d.state.auto?.soundings == null ? "auto" : String(d.state.auto.soundings));
  const [drop, setDrop] = useState("50");
  // Empty until the operator types: a hold is never sent with a pre-filled altitude.
  const [holdAlt, setHoldAlt] = useState("");
  const [band, setBand] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const landed = d.state.status === "landed";

  async function send(body: unknown, label: string) {
    setBusy(true);
    setMsg(null);
    try {
      const r = await fetch(`/api/balloon/${d.id}/command`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ops-token": token },
        body: JSON.stringify(body),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? `failed (${r.status})`);
      setMsg({ ok: true, text: `${label} queued for next pass` });
      await onChanged();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  async function cancel(id: number) {
    const r = await fetch(`/api/balloon/${d.id}/command?commandId=${id}`, { method: "DELETE", headers: { "x-ops-token": token } });
    if (!r.ok) setMsg({ ok: false, text: (await r.json()).error });
    await onChanged();
  }

  const num = (s: string, lo: number, hi: number, what: string) => {
    const n = s.trim() === "" ? NaN : Number(s.replace(/,/g, ""));
    if (!Number.isFinite(n)) {
      setMsg({ ok: false, text: `${what}: enter a number` });
      return null;
    }
    return Math.max(lo, Math.min(hi, n)); // manual commands are clamped to what the hardware can do, never refused
  };

  // The balloon stretches its satcom interval when power is short: commands wait for its next pass.
  const linkMin = d.lastPacket?.linkMin ?? 1;
  const nextPass = Math.max(Math.ceil(now / 60000) * 60000, d.lastPacket?.nextPass ?? 0);
  const passIn = Math.max(0, Math.round((nextPass - now) / 1000));
  const queued = d.commands.filter((c) => c.status === "queued");
  const recent = d.commands.filter((c) => c.status !== "queued").slice(0, 6);
  const here = d.windColumn.reduce((best, l, i, a) => (Math.abs(l.z - d.state.alt) < Math.abs(a[best].z - d.state.alt) ? i : best), 0);
  const models = [...new Set(d.windColumn.flatMap((l) => Object.keys(l.models)))];

  return (
    <div>
      <div className="row">
        <span className="k">Link · simulated satcom</span>
        <span className="k" style={{ color: linkMin > 1 ? "#f2d43a" : undefined }} title={linkMin > 1 ? `Power saving: the balloon talks every ${linkMin} min` : undefined}>
          {linkMin > 1 ? `every ${linkMin} min · ` : ""}next pass {passIn >= 120 ? `${Math.round(passIn / 60)} min` : `${passIn}s`}
        </span>
      </div>
      <div style={{ display: "flex", gap: 6, margin: "8px 0" }}>
        <button className={`btn${plannerOpen ? " primary" : ""}`} style={{ flex: 1 }} onClick={() => setPlannerOpen(!plannerOpen)}>
          {plannerOpen ? "CLOSE PATH PLANNER" : "OPEN PATH PLANNER"}
        </button>
        <button className={`btn${showSpaghetti ? " primary" : ""}`} onClick={() => setShowSpaghetti(!showSpaghetti)} title="Suggested flights (spaghetti) on the map and planner">
          SPAGHETTI {showSpaghetti ? "ON" : "OFF"}
        </button>
      </div>
      <div className="k" style={{ margin: "8px 0 2px" }}>Altitude · flown / forecast with plan</div>
      <AltitudeChart d={d} units={units} now={now} />

      <div className="k" style={{ margin: "10px 0 4px" }}>Autonomy · mode {(d.lastPacket?.mode ?? "auto").toUpperCase()}</div>
      <div style={{ display: "flex", gap: 4, marginBottom: 6 }}>
        <select className="in" value={soundings} onChange={(e) => setSoundings(e.target.value)} aria-label="Soundings per day">
          <option value="auto">soundings: automatic</option>
          <option value="2">soundings: 2 / day</option>
          <option value="1">soundings: 1 / day</option>
          <option value="0">soundings: none</option>
        </select>
        <button
          className="btn primary"
          disabled={busy || landed}
          onClick={() => send({ type: "auto", soundings: soundings === "auto" ? null : Number(soundings) }, "Autonomous flight")}
        >
          {d.lastPacket?.mode === "auto" ? "UPDATE" : "RESUME"}
        </button>
      </div>

      <LandingDesk d={d} units={units} busy={busy} landed={landed} zoneDraft={zoneDraft} setZoneDraft={setZoneDraft} send={send} />

      <div className="k" style={{ margin: "10px 0 4px" }}>Quick command</div>
      <div className="grid2" style={{ marginBottom: 6 }}>
        <div style={{ display: "flex", gap: 4 }}>
          <input className="in" value={vent} onChange={(e) => setVent(e.target.value)} aria-label="Vent seconds" />
          <button className="btn" disabled={busy || landed} onClick={() => { const n = num(vent, 1, 600, "Vent seconds"); if (n) send({ type: "vent", seconds: n }, `Vent ${n}s`); }}>
            VENT s
          </button>
        </div>
        <div style={{ display: "flex", gap: 4 }}>
          <input className="in" value={drop} onChange={(e) => setDrop(e.target.value)} aria-label="Ballast grams" />
          <button className="btn" disabled={busy || landed} onClick={() => { const n = num(drop, 1, 20000, "Ballast grams"); if (n) send({ type: "ballast", grams: n }, `Drop ${n}g`); }}>
            DROP g
          </button>
        </div>
      </div>
      <div className="grid3" style={{ marginBottom: 6 }}>
        <div className="field">
          <span className="k">Hold {altUnit(units)}</span>
          <input className="in" value={holdAlt} onChange={(e) => setHoldAlt(e.target.value)} placeholder={`now ${Math.round(toUserAlt(d.state.alt, units) / 100) * 100}`} />
        </div>
        <div className="field">
          <span className="k">± band</span>
          <input className="in" value={band} onChange={(e) => setBand(e.target.value)} placeholder={`${Math.round(toUserAlt(300, units))} default`} />
        </div>
        <div className="field">
          <span className="k">&nbsp;</span>
          <button
            className="btn primary"
            disabled={busy || landed || holdAlt.trim() === ""}
            title={holdAlt.trim() === "" ? "Enter a hold altitude first" : undefined}
            onClick={() => {
              const a = num(holdAlt, 0, 140000, "Hold altitude");
              const b = band.trim() === "" ? toUserAlt(300, units) : num(band, 1, 10000, "Band");
              if (a != null && b) send({ type: "hold", altitude: Math.round(fromUserAlt(a, units)), band: Math.round(fromUserAlt(b, units)), aggressive: aggr }, aggr ? "Manoeuvre" : "Hold");
            }}
          >
            HOLD
          </button>
        </div>
      </div>
      <label className="k" style={{ display: "flex", gap: 6, alignItems: "center", textTransform: "none", marginBottom: 6 }}>
        <input type="checkbox" checked={aggr} onChange={(e) => setAggr(e.target.checked)} /> aggressive manoeuvre (tight band, larger vents/drops)
      </label>
      <div style={{ display: "flex", gap: 6 }}>
        <button
          className="btn danger"
          style={{ flex: 1 }}
          disabled={busy || landed}
          onClick={() => {
            if (confirm(`Terminate ${d.id}? The valve opens fully and the flight ends.`)) send({ type: "terminate" }, "Terminate");
          }}
        >
          TERMINATE
        </button>
      </div>
      {msg && <div className={msg.ok ? "ok" : "err"}>{msg.text}</div>}

      <div className="k" style={{ margin: "12px 0 4px" }}>Queue · {queued.length}</div>
      {queued.length === 0 && <div className="k" style={{ textTransform: "none" }}>Nothing queued.</div>}
      {queued.map((c) => (
        <div className="row" key={c.id}>
          <span>{describe(c.command, units)}</span>
          <span>
            <span className="k">in {Math.max(0, Math.round((c.deliverAt - now) / 1000))}s </span>
            <button className="btn ghost" onClick={() => cancel(c.id)}>cancel</button>
          </span>
        </div>
      ))}
      {recent.length > 0 && (
        <>
          <div className="k" style={{ margin: "8px 0 4px" }}>Recent</div>
          {recent.map((c) => (
            <div className="row" key={c.id} style={{ color: "var(--dim)" }}>
              <span>{describe(c.command, units)}</span>
              <span>{c.status} {c.executedAt ? new Date(c.executedAt).toISOString().slice(11, 16) + "Z" : ""}</span>
            </div>
          ))}
        </>
      )}

      <div className="sep" />
      <div className="k" style={{ marginBottom: 4 }}>Wind column at balloon · dir/{units === "imperial" ? "kt" : "m/s"} · median and per model</div>
      {d.windColumn.length === 0 ? (
        <div className="k">No wind data.</div>
      ) : (
        <table className="wind">
          <thead>
            <tr>
              <th>Alt</th>
              <th>Median</th>
              {models.map((m) => (
                <th key={m}>{labelOf(m)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[...d.windColumn].reverse().map((l) => (
              <tr key={l.level} className={d.windColumn[here] === l ? "here" : ""}>
                <td>{units === "imperial" ? `${Math.round(toUserAlt(l.z, units) / 1000)}k` : `${(l.z / 1000).toFixed(1)}`}</td>
                <td style={{ color: "var(--hi)" }}>
                  {String(l.median.dir).padStart(3, "0")}/{Math.round(units === "imperial" ? l.median.spd * 1.944 : l.median.spd)}
                </td>
                {models.map((m) => (
                  <td key={m}>{l.models[m] ? `${String(l.models[m].dir).padStart(3, "0")}/${Math.round(units === "imperial" ? l.models[m].spd * 1.944 : l.models[m].spd)}` : "—"}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function describe(c: BalloonDetail["commands"][number]["command"], units: Units) {
  switch (c.type) {
    case "vent":
      return `VENT ${c.seconds}s`;
    case "ballast":
      return `DROP ${c.grams}g`;
    case "hold":
      return `${c.aggressive ? "MANOEUVRE" : "HOLD"} ${fmtAlt(c.altitude, units)}`;
    case "release_hold":
      return "RELEASE HOLD";
    case "plan":
      return `PLAN ${c.points.length} pts${c.aggressive ? " · manoeuvre" : ""}`;
    case "auto":
      return `AUTONOMY${c.soundings != null ? ` · ${c.soundings}/day` : ""}`;
    case "soundings":
      return `SOUNDINGS ${c.perDay == null ? "AUTO" : `${c.perDay}/day`}`;
    case "terminate":
      return "TERMINATE";
    case "land":
      return `LAND IN ZONE · ${c.zone.length} pts`;
  }
}

const PHASE_TEXT: Record<string, string> = { approach: "APPROACH", descent: "FINAL DESCENT", waved_off: "WAVED OFF · HOLDING", landed: "LANDED" };

/**
 * Landing zone: draw a polygon on the map (click to add corners), uplink it, and follow the guidance:
 * approach altitude, planned descent, predicted touchdown, wave-off.
 */
function LandingDesk({
  d,
  units,
  busy,
  landed,
  zoneDraft,
  setZoneDraft,
  send,
}: {
  d: BalloonDetail;
  units: Units;
  busy: boolean;
  landed: boolean;
  zoneDraft: [number, number][] | null;
  setZoneDraft: (z: [number, number][] | null) => void;
  send: (body: unknown, label: string) => Promise<void>;
}) {
  const L = d.state.landing;
  const active = L && (L.phase === "approach" || L.phase === "descent");
  const pending = d.commands.some((c) => c.status === "queued" && c.command.type === "land");
  return (
    <div style={{ margin: "10px 0" }}>
      <div className="k" style={{ margin: "0 0 4px" }}>Landing zone</div>
      {L && !zoneDraft && (
        <div className="row" style={{ flexDirection: "column", alignItems: "stretch", gap: 2, marginBottom: 6 }}>
          <span style={{ color: L.phase === "waved_off" ? "#f2d43a" : L.phase === "landed" ? "var(--dim)" : "#ff9f43" }}>
            {PHASE_TEXT[L.phase] ?? L.phase}
            {L.cruise != null && L.phase === "approach" ? ` · cruise ${fmtAlt(L.cruise, units)}` : ""}
            {L.descentAt != null && L.phase === "approach" ? ` · descent ${new Date(L.descentAt).toISOString().slice(5, 16).replace("T", " ")}Z` : ""}
          </span>
          <span className="k" style={{ textTransform: "none" }}>{L.note}</span>
          {L.predicted && (
            <span className="k" style={{ textTransform: "none" }}>
              touchdown {L.predicted.miss > 0 ? `${(L.predicted.miss / 1000).toFixed(1)} km outside` : "inside the zone"} · {new Date(L.predicted.t).toISOString().slice(5, 16).replace("T", " ")}Z
            </span>
          )}
        </div>
      )}
      {zoneDraft ? (
        <>
          <div className="k" style={{ textTransform: "none", marginBottom: 4 }}>
            Click the map to add corners ({zoneDraft.length} so far, at least 3).
          </div>
          <div style={{ display: "flex", gap: 4 }}>
            <button
              className="btn primary"
              style={{ flex: 1 }}
              disabled={busy || zoneDraft.length < 3}
              onClick={async () => {
                await send({ type: "land", zone: zoneDraft }, "Landing zone");
                setZoneDraft(null);
              }}
            >
              UPLINK LANDING
            </button>
            <button className="btn" disabled={!zoneDraft.length} onClick={() => setZoneDraft(zoneDraft.slice(0, -1))}>UNDO</button>
            <button className="btn ghost" onClick={() => setZoneDraft(null)}>cancel</button>
          </div>
        </>
      ) : (
        <div style={{ display: "flex", gap: 4 }}>
          <button
            className="btn"
            style={{ flex: 1 }}
            disabled={busy || landed || pending}
            title="Draw a polygon on the map; the balloon steers with the winds to land inside it (or as close as it can), and waves off if the final descent is obviously going to miss"
            onClick={() => setZoneDraft([])}
          >
            {L && L.phase !== "landed" ? "NEW LANDING ZONE" : "DRAW LANDING ZONE"}
          </button>
          {active && (
            <button className="btn ghost" disabled={busy} onClick={() => send({ type: "auto" }, "Landing cancelled: autonomous flight")} title="Stop the landing and resume autonomous flight">
              cancel landing
            </button>
          )}
        </div>
      )}
    </div>
  );
}
