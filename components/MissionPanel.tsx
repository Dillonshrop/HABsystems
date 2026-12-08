"use client";

import { useState } from "react";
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
import { AltitudeChart, BalloonGlyph } from "./charts";
import SkewT, { buildProfile, liftParcel } from "./SkewT";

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
      {shown === "mission" && !props.canCommand && (
        <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
          <button className={`btn${props.plannerOpen ? " primary" : ""}`} style={{ flex: 1 }} onClick={() => props.setPlannerOpen(!props.plannerOpen)}>
            {props.plannerOpen ? "CLOSE PATH PLANNER" : "OPEN PATH PLANNER"}
          </button>
          <button className={`btn${props.showSpaghetti ? " primary" : ""}`} onClick={() => props.setShowSpaghetti(!props.showSpaghetti)}>
            SUGGESTIONS {props.showSpaghetti ? "ON" : "OFF"}
          </button>
        </div>
      )}
      {shown === "mission" && <Mission d={d} units={units} now={now} />}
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
function LiveGlyph({ p, landed, now }: { p: NonNullable<BalloonDetail["lastPacket"]>; landed: boolean; now: number }) {
  const dt = landed ? 0 : Math.max(0, Math.min(90, (now - p.t) / 1000));
  const dz = p.vz * dt;
  const P = p.P * Math.exp(-dz / ((287.05 * p.T) / 9.80665));
  const free = (p.fill * p.P) / P; // V/Vmax if the film could stretch
  const fill = Math.min(1, free);
  const vol = (p.volume / Math.max(1e-6, p.fill)) * fill;
  const sp = free > 1 ? Math.max((p.superpressure ?? 0) / Math.max(1, p.P), free - 1) : 0;
  return (
    <BalloonGlyph
      fill={fill}
      superpressure={sp}
      loading={(p.ice ?? 0) + (p.water ?? 0)}
      caption={`${Math.round(fill * 100)}% · ${vol.toFixed(vol < 10 ? 1 : 0)} m³ · ${Math.round(P / 100)} hPa`}
    />
  );
}

function Mission({ d, units, now }: { d: BalloonDetail; units: Units; now: number }) {
  const p = d.lastPacket;
  const s = d.state;
  if (!p) return <div className="k">Waiting for first packet…</div>;
  const wspd = Math.hypot(p.windU, p.windV);
  return (
    <div style={{ position: "relative" }}>
      <div style={{ fontFamily: "var(--sans)", fontSize: 15, color: "var(--hi)" }}>
        <span style={{ color: STATUS_COLOR[s.status] }}>{s.status.toUpperCase()}</span>
      </div>
      {s.status === "landed" && (
        <div className="box" style={{ margin: "8px 0 10px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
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
      <div className="k" style={{ marginBottom: 6, textTransform: "none" }}>
        {fmtLat(p.lat)}, {fmtLat(p.lon)} · from {d.launchSite.name}
      </div>
      <WeatherAlerts p={p} units={units} />
      <div className="k" style={{ marginBottom: 10, textTransform: "none" }}>
        mode <span style={{ color: "var(--hi)" }}>{(p.mode ?? "auto").toUpperCase()}</span>
        {s.auto?.band ? <span> · strat band {(s.auto.band.min / 1000).toFixed(0)}–{(s.auto.band.max / 1000).toFixed(0)} km</span> : null}
        {p.nextSounding ? <> · next sounding {new Date(p.nextSounding).toISOString().slice(11, 13)}Z {new Date(p.nextSounding).toISOString().slice(5, 10)}</> : null}
        {p.floor ? <> · floor {fmtAlt(p.floor, units)}</> : null}
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "3px 10px", marginBottom: 10 }}>
        <span><span style={{ color: "#e9a23b" }}>▬</span> {fmtTemp(p.T)}</span>
        <span><span style={{ color: "#e9d23b" }}>▬</span> {Math.round(p.P / 100)} hPa</span>
        <span><span style={{ color: "#9aa8ff" }}>▬</span> {fmtSpeed(wspd, units)} {String(windDir(p.windU, p.windV)).padStart(3, "0")}°</span>
        <span><span style={{ color: "#7fc8a9" }}>▬</span> gas {fmtTemp(p.gasT)} ({(p.gasT - p.T >= 0 ? "+" : "") + (p.gasT - p.T).toFixed(1)}K)</span>
      </div>

      <div style={{ position: "absolute", right: -4, top: 70 }}>
        <LiveGlyph p={p} landed={s.status === "landed"} now={now} />
      </div>

      <div className="k">Mission clock</div>
      <div className="vl">{clock((s.landedAt ?? now) - d.launchedAt)}</div>
      <div className="k" style={{ textTransform: "none", marginBottom: 10 }}>day hr min sec</div>

      <div style={{ display: "flex", gap: 18, marginBottom: 10 }}>
        <div>
          <div className="k">Altitude</div>
          <div className="v">{fmtAlt(p.alt, units)}</div>
        </div>
        <div>
          <div className="k">Ascent rate</div>
          <div className="v">{fmtRate(p.vz, units)}</div>
        </div>
      </div>

      <div className="grid2" style={{ width: 200, marginBottom: 10 }}>
        <div className="box" style={{ gridColumn: "span 2" }}>
          <div className="k">Envelope volume</div>
          <div className="v">{p.volume.toFixed(2)} m³ <span className="k">{Math.round(p.fill * 100)}%</span></div>
        </div>
        <div className="box">
          <div className="k">Battery</div>
          <div className="v">{Math.round(p.batteryPct)}%</div>
        </div>
        <div className="box">
          <div className="k">Solar</div>
          <div className="v">{p.solarW.toFixed(1)} W</div>
        </div>
        <div className="box" style={{ gridColumn: "span 2" }}>
          <div className="k">Ballast</div>
          <div className="v">{Math.round(p.ballastPct ?? 100)}% · {(p.ballast * 1000).toFixed(0)} g</div>
          {(p.ballastQueue ?? 0) > 0.0005 && <div className="k" style={{ color: "var(--amber)", textTransform: "none" }}>dropping · {(p.ballastQueue * 1000).toFixed(0)} g left</div>}
        </div>
      </div>

      <div className="sep" />
      <div className="row"><span className="k">Lift gas</span><span>{p.gasMass.toFixed(3)} kg {d.params.gas}</span></div>
      <div className="row"><span className="k">Free lift</span><span>{(p.freeLift * 1000).toFixed(0)} g</span></div>
      <div className="row"><span className="k">Gas vented</span><span>{(s.gasVented * 1000).toFixed(0)} g</span></div>
      <div className="row"><span className="k">Sun elevation</span><span>{p.sunElev.toFixed(1)}°</span></div>
      <div className="row"><span className="k">Envelope pressure</span><span>{p.superpressure ? `+${p.superpressure} Pa (full)` : "slack"}</span></div>
      <div className="row"><span className="k">Ice / water load</span><span>{Math.round((p.ice ?? 0) * 1000)} g / {Math.round((p.water ?? 0) * 1000)} g</span></div>
      <div className="row"><span className="k">Precip at balloon</span><span>{(p.precip ?? 0).toFixed(1)} mm/h{p.radarDbz != null ? ` · radar ${p.radarDbz} dBZ` : ""}</span></div>
      <div className="row"><span className="k">Cloud / icing</span><span>{p.inCloud ? "in cloud" : "clear"}{p.icing ? ` · ${["", "light", "moderate", "severe"][p.icing]} icing` : ""}</span></div>
      <div className="row"><span className="k">Humidity</span><span>{p.rh != null ? `${p.rh}%` : "—"}</span></div>
      <div className="row"><span className="k">Plan</span><span>{s.plan ? (s.plan.source === "auto" ? "autonomous" : s.plan.points.length === 1 ? `hold ${fmtAlt(s.plan.points[0][1], units)}` : `operator, ${s.plan.points.length} pts`) + (s.plan.aggressive ? " · manoeuvre" : "") : "none"}</span></div>
      <div className="row"><span className="k">Wind models</span><span>{p.models.map(labelOf).join(" · ") || "—"} (this packet)</span></div>
      <div className="row"><span className="k">Last packet</span><span>{ago(now - p.t)}</span></div>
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

  const nextPass = Math.ceil(now / 60000) * 60000;
  const queued = d.commands.filter((c) => c.status === "queued");
  const recent = d.commands.filter((c) => c.status !== "queued").slice(0, 6);
  const here = d.windColumn.reduce((best, l, i, a) => (Math.abs(l.z - d.state.alt) < Math.abs(a[best].z - d.state.alt) ? i : best), 0);
  const models = [...new Set(d.windColumn.flatMap((l) => Object.keys(l.models)))];

  return (
    <div>
      <div className="row">
        <span className="k">Link · simulated satcom</span>
        <span className="k">next pass {Math.max(0, Math.round((nextPass - now) / 1000))}s</span>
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
  }
}
