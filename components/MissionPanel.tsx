"use client";

import { useState } from "react";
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
import { AltitudeChart, BalloonGlyph, SoundingChart } from "./charts";

type Tab = "mission" | "soundings" | "command";

interface Props {
  d: BalloonDetail;
  units: Units;
  now: number;
  token: string;
  setToken: (t: string) => void;
  onClose: () => void;
  onChanged: () => Promise<void>;
}

export default function MissionPanel({ d, units, now, token, setToken, onClose, onChanged }: Props) {
  const [tab, setTab] = useState<Tab>("mission");
  return (
    <div className="side-scroll">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span className="callsign">{d.id}</span>
        <button className="btn ghost" onClick={onClose} aria-label="Close">x</button>
      </div>
      <div className="tabs">
        {(["mission", "soundings", "command"] as Tab[]).map((t) => (
          <button key={t} className={`tab${tab === t ? " on" : ""}`} onClick={() => setTab(t)}>
            {t === "mission" ? "MISSION CONTROL" : t.toUpperCase()}
          </button>
        ))}
      </div>
      {tab === "mission" && <Mission d={d} units={units} now={now} />}
      {tab === "soundings" && <Soundings d={d} units={units} />}
      {tab === "command" && <CommandDesk d={d} units={units} now={now} token={token} setToken={setToken} onChanged={onChanged} />}
    </div>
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
      <div className="k" style={{ marginBottom: 10, textTransform: "none" }}>
        {fmtLat(p.lat)}, {fmtLat(p.lon)} · from {d.launchSite.name}
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "3px 10px", marginBottom: 10 }}>
        <span><span style={{ color: "#e9a23b" }}>▬</span> {fmtTemp(p.T)}</span>
        <span><span style={{ color: "#e9d23b" }}>▬</span> {Math.round(p.P / 100)} hPa</span>
        <span><span style={{ color: "#9aa8ff" }}>▬</span> {fmtSpeed(wspd, units)} {String(windDir(p.windU, p.windV)).padStart(3, "0")}°</span>
        <span><span style={{ color: "#7fc8a9" }}>▬</span> gas {fmtTemp(p.gasT)} ({(p.gasT - p.T >= 0 ? "+" : "") + (p.gasT - p.T).toFixed(1)}K)</span>
      </div>

      <div style={{ position: "absolute", right: -4, top: 70 }}>
        <BalloonGlyph fill={p.fill} />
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
      <div className="row"><span className="k">Hold</span><span>{s.hold ? `${fmtAlt(s.hold.target, units)} ±${fmtAlt(s.hold.band, units)}` : "off"}</span></div>
      <div className="row"><span className="k">Wind models</span><span>{p.models.map(labelOf).join(" · ") || "—"} (median)</span></div>
      <div className="row"><span className="k">Last packet</span><span>{ago(now - p.t)}</span></div>
    </div>
  );
}

function Soundings({ d, units }: { d: BalloonDetail; units: Units }) {
  const list = [...d.soundings].reverse();
  const [idx, setIdx] = useState(0);
  const cur = list[idx];
  if (!cur) return <div className="k" style={{ textTransform: "none" }}>No soundings yet. One is recorded during every ascent or descent.</div>;
  return (
    <div>
      <div style={{ display: "flex", gap: 6, marginBottom: 8, flexWrap: "wrap" }}>
        {list.map((s, i) => (
          <button key={s.start} className={`btn${i === idx ? " primary" : ""}`} onClick={() => setIdx(i)}>
            {s.kind} {new Date(s.start).toISOString().slice(11, 16)}Z
          </button>
        ))}
      </div>
      <SoundingChart samples={cur.samples} units={units} />
      <div className="sep" />
      <table className="wind">
        <thead>
          <tr><th>Alt</th><th>T</th><th>Wind</th><th>P</th></tr>
        </thead>
        <tbody>
          {cur.samples
            .filter((_, i, a) => i % Math.max(1, Math.floor(a.length / 25)) === 0)
            .map((s) => (
              <tr key={s[0] + "-" + s[4]}>
                <td>{fmtAlt(s[0], units)}</td>
                <td>{fmtTemp(s[1])}</td>
                <td>{String(windDir(s[2], s[3])).padStart(3, "0")}° {fmtSpeed(Math.hypot(s[2], s[3]), units)}</td>
                <td>{Math.round(s[4] / 100)}</td>
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}

function CommandDesk({
  d,
  units,
  now,
  token,
  setToken,
  onChanged,
}: {
  d: BalloonDetail;
  units: Units;
  now: number;
  token: string;
  setToken: (t: string) => void;
  onChanged: () => Promise<void>;
}) {
  const [vent, setVent] = useState("30");
  const [drop, setDrop] = useState("50");
  const [holdAlt, setHoldAlt] = useState(String(Math.round(toUserAlt(d.state.hold?.target ?? d.state.alt, units) / 100) * 100));
  const [band, setBand] = useState(String(Math.round(toUserAlt(d.state.hold?.band ?? 300, units))));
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
    const n = Number(s);
    if (!Number.isFinite(n) || n < lo || n > hi) {
      setMsg({ ok: false, text: `${what} must be ${lo}–${hi}` });
      return null;
    }
    return n;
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
      <div className="k" style={{ margin: "8px 0 2px" }}>Altitude · flown / GFS forecast with plan</div>
      <AltitudeChart d={d} units={units} now={now} />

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
          <button className="btn" disabled={busy || landed} onClick={() => { const n = num(drop, 1, 5000, "Ballast grams"); if (n) send({ type: "ballast", grams: n }, `Drop ${n}g`); }}>
            DROP g
          </button>
        </div>
      </div>
      <div className="grid3" style={{ marginBottom: 6 }}>
        <div className="field">
          <span className="k">Hold {altUnit(units)}</span>
          <input className="in" value={holdAlt} onChange={(e) => setHoldAlt(e.target.value)} />
        </div>
        <div className="field">
          <span className="k">± band</span>
          <input className="in" value={band} onChange={(e) => setBand(e.target.value)} />
        </div>
        <div className="field">
          <span className="k">&nbsp;</span>
          <button
            className="btn primary"
            disabled={busy || landed}
            onClick={() => {
              const a = num(holdAlt, 1, 100000, "Hold altitude");
              const b = num(band, 1, 10000, "Band");
              if (a && b) send({ type: "hold", altitude: Math.round(fromUserAlt(a, units)), band: Math.round(fromUserAlt(b, units)) }, "Hold");
            }}
          >
            HOLD
          </button>
        </div>
      </div>
      <div style={{ display: "flex", gap: 6 }}>
        <button className="btn" style={{ flex: 1 }} disabled={busy || landed || !d.state.hold} onClick={() => send({ type: "release_hold" }, "Release hold")}>
          RELEASE HOLD
        </button>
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

      <div className="sep" />
      <div className="field">
        <span className="k">Ops token</span>
        <input className="in" type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="Required in production" />
      </div>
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
      return `HOLD ${fmtAlt(c.altitude, units)}`;
    case "release_hold":
      return "RELEASE HOLD";
    case "terminate":
      return "TERMINATE";
  }
}
