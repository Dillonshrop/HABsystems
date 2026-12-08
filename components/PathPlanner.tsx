"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { BalloonDetail } from "@/lib/ui/types";
import type { AltPoint } from "@/lib/store/types";
import { altUnit, fmtAlt, toUserAlt, type Units } from "@/lib/ui/format";

/**
 * Altitude-vs-time flight planner (wide sheet over the map).
 * - Flown altitude (yellow), GFS forecast with the active plan (white), the active plan (cyan).
 * - Suggested flights (green) when spaghetti is on: click one to highlight it on the map, then
 *   "Use path" to load it into the editor.
 * - Editor: drag points, click empty space to add, double-click a point to delete. Accept uplinks it
 *   as the balloon's flight plan (optionally as an aggressive manoeuvre).
 * - Safe floor (red): automatic from forecast weather and terrain; edit and save to override.
 */

type Mode = "view" | "plan" | "floor";
const H = 3600_000;
const Z_MAX = 25000;

interface Props {
  d: BalloonDetail;
  units: Units;
  now: number;
  token: string;
  showSpaghetti: boolean;
  setShowSpaghetti: (v: boolean) => void;
  selectedSuggestion: string | null;
  setSelectedSuggestion: (id: string | null) => void;
  onChanged: () => Promise<void>;
  onClose: () => void;
}

export default function PathPlanner(p: Props) {
  const { d, units, now, token } = p;
  const pred = d.prediction;
  const horizonH = pred?.horizonH ?? d.horizonH ?? 72;
  const [mode, setMode] = useState<Mode>("view");
  const [draft, setDraft] = useState<AltPoint[]>([]);
  const [floorDraft, setFloorDraft] = useState<AltPoint[]>([]);
  const [aggressive, setAggressive] = useState(false);
  const [horizon, setHorizon] = useState(String(horizonH));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  const [W, setW] = useState(900);

  useEffect(() => setHorizon(String(horizonH)), [horizonH]);
  useEffect(() => {
    const el = svg.current?.parentElement;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(Math.max(500, el.clientWidth)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const HGT = 250;
  const ML = 46;
  const MR = 10;
  const MT = 10;
  const MB = 22;
  const t0 = now - 24 * H;
  const t1 = now + horizonH * H;
  const x = (t: number) => ML + ((t - t0) / (t1 - t0)) * (W - ML - MR);
  const y = (z: number) => MT + (1 - Math.max(0, Math.min(Z_MAX, z)) / Z_MAX) * (HGT - MT - MB);
  const tOf = (px: number) => t0 + ((px - ML) / (W - ML - MR)) * (t1 - t0);
  const zOf = (py: number) => Math.max(0, Math.min(Z_MAX, (1 - (py - MT) / (HGT - MT - MB)) * Z_MAX));
  const poly = (pts: AltPoint[]) => pts.map(([t, z]) => `${x(t).toFixed(1)},${y(z).toFixed(1)}`).join(" ");

  const flown: AltPoint[] = useMemo(() => d.track.filter((q) => q[0] >= t0).map((q) => [q[0], q[3]]), [d.track, t0]);
  const forecast: AltPoint[] = useMemo(() => (pred?.path ?? []).map((q) => [q[0], q[3]]), [pred]);
  const activePlan = d.state.plan?.points ?? [];
  const autoFloor = pred?.floor ?? [];
  const floor = d.floorOverride?.length ? d.floorOverride : autoFloor;
  const suggestions = pred?.suggestions ?? [];

  const synoptic: number[] = [];
  for (let t = Math.ceil(t0 / (12 * H)) * 12 * H; t <= t1; t += 12 * H) synoptic.push(t);
  const days: number[] = [];
  for (let t = Math.ceil(t0 / (6 * H)) * 6 * H; t <= t1; t += 6 * H) days.push(t);

  // ------------------------------------------------------------------ editing

  function startPlan(from?: AltPoint[]) {
    const base = from ?? (activePlan.length ? activePlan : [[now, d.state.alt] as AltPoint]);
    let pts = base.filter(([t]) => t >= now - 5 * 60_000 && t <= t1);
    if (!pts.length || pts[0][0] > now + 60_000) pts = [[now, Math.round(d.state.alt)], ...pts];
    setDraft(pts.map(([t, z]) => [t, Math.round(z / 50) * 50]));
    setMode("plan");
    setMsg(null);
  }

  function startFloor() {
    const src = floor.length ? floor : [[now, d.state.ground + 1500] as AltPoint];
    // Thin to ~6-hourly handles.
    const pts: AltPoint[] = [];
    for (let t = now; t <= t1; t += 6 * H) {
      const z = interpAt(src, t);
      pts.push([t, Math.round(z / 100) * 100]);
    }
    setFloorDraft(pts);
    setMode("floor");
    setMsg(null);
  }

  const active = mode === "plan" ? draft : mode === "floor" ? floorDraft : null;
  const setActive = mode === "plan" ? setDraft : setFloorDraft;

  function svgPoint(e: React.PointerEvent | React.MouseEvent) {
    const r = svg.current!.getBoundingClientRect();
    return { px: ((e.clientX - r.left) / r.width) * W, py: ((e.clientY - r.top) / r.height) * HGT };
  }

  function onBgClick(e: React.MouseEvent) {
    if (!active || drag !== null) return;
    const { px, py } = svgPoint(e);
    const t = Math.round(tOf(px) / 60_000) * 60_000;
    if (t < now || t > t1) return;
    const z = Math.round(zOf(py) / 50) * 50;
    setActive([...active, [t, z] as AltPoint].sort((a, b) => a[0] - b[0]));
  }

  function onMove(e: React.PointerEvent) {
    if (drag === null || !active) return;
    const { px, py } = svgPoint(e);
    const next = [...active];
    const lo = drag > 0 ? next[drag - 1][0] + 60_000 : now;
    const hi = drag < next.length - 1 ? next[drag + 1][0] - 60_000 : t1;
    const t = drag === 0 && mode === "plan" ? next[0][0] : Math.max(lo, Math.min(hi, Math.round(tOf(px) / 60_000) * 60_000));
    next[drag] = [t, Math.round(zOf(py) / 50) * 50];
    setActive(next);
  }

  async function post(url: string, body: unknown, ok: string) {
    setBusy(true);
    setMsg(null);
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-ops-token": token }, body: JSON.stringify(body) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? `failed (${r.status})`);
      setMsg({ ok: true, text: ok });
      await p.onChanged();
      return true;
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
      return false;
    } finally {
      setBusy(false);
    }
  }

  const acceptPlan = async () => {
    if (draft.length < 1) return;
    if (await post(`/api/balloon/${d.id}/command`, { type: "plan", points: draft, aggressive }, "Flight plan queued for the next pass")) setMode("view");
  };
  const saveFloor = async () => {
    if (await post(`/api/balloon/${d.id}/settings`, { floorOverride: floorDraft }, "Safe floor saved")) setMode("view");
  };
  const autoFloorReset = () => post(`/api/balloon/${d.id}/settings`, { floorOverride: null }, "Safe floor back to automatic");
  const resumeAuto = () => post(`/api/balloon/${d.id}/command`, { type: "auto" }, "Autonomous flight queued for the next pass");
  const saveHorizon = () => {
    const h = Math.round(Number(horizon));
    if (!(h >= 6 && h <= 120)) return setMsg({ ok: false, text: "Horizon must be 6–120 h" });
    if (h !== horizonH) post(`/api/balloon/${d.id}/settings`, { horizonH: h }, `Predicting ${h} h ahead`);
  };

  const yTicks = [0, 5000, 10000, 15000, 20000, 25000];
  const sel = suggestions.find((s) => s.id === p.selectedSuggestion);
  const landed = d.state.status === "landed";

  return (
    <div className="planner">
      <div className="planner-bar">
        <span className="callsign" style={{ fontSize: 15 }}>PATH PLANNER · {d.id}</span>
        <span className="k" style={{ textTransform: "none" }}>
          mode <b style={{ color: "var(--hi)" }}>{d.lastPacket?.mode ?? "—"}</b>
        </span>
        <label className="k" style={{ display: "flex", gap: 4, alignItems: "center", textTransform: "none" }}>
          Sim for
          <input className="in" style={{ width: 52 }} value={horizon} onChange={(e) => setHorizon(e.target.value)} onBlur={saveHorizon} onKeyDown={(e) => e.key === "Enter" && saveHorizon()} />h
        </label>
        <button className={`btn${p.showSpaghetti ? " primary" : ""}`} onClick={() => p.setShowSpaghetti(!p.showSpaghetti)}>
          SUGGESTIONS {p.showSpaghetti ? "ON" : "OFF"}
        </button>
        <span style={{ flex: 1 }} />
        {mode === "view" && (
          <>
            <button className="btn" disabled={landed} onClick={() => startPlan()}>EDIT PLAN</button>
            <button className="btn" disabled={landed} onClick={() => startPlan([[now, Math.round(d.state.alt)]])}>NEW PATH</button>
            {sel && <button className="btn primary" disabled={landed} onClick={() => startPlan(sel.profile)}>USE {sel.cruise / 1000} KM PATH</button>}
            <button className="btn" disabled={landed} onClick={startFloor}>EDIT FLOOR</button>
            {d.floorOverride?.length ? <button className="btn" disabled={busy} onClick={autoFloorReset}>AUTO FLOOR</button> : null}
            <button className="btn" disabled={busy || landed || d.lastPacket?.mode === "auto"} onClick={resumeAuto}>RESUME AUTONOMY</button>
          </>
        )}
        {mode === "plan" && (
          <>
            <label className="k" style={{ display: "flex", gap: 4, alignItems: "center", textTransform: "none" }}>
              <input type="checkbox" checked={aggressive} onChange={(e) => setAggressive(e.target.checked)} /> manoeuvre (aggressive)
            </label>
            <button className="btn primary" disabled={busy} onClick={acceptPlan}>ACCEPT &amp; UPLINK</button>
            <button className="btn ghost" onClick={() => setMode("view")}>cancel</button>
          </>
        )}
        {mode === "floor" && (
          <>
            <button className="btn primary" disabled={busy} onClick={saveFloor}>SAVE FLOOR</button>
            <button className="btn ghost" onClick={() => setMode("view")}>cancel</button>
          </>
        )}
        <button className="btn ghost" onClick={p.onClose} aria-label="Close planner">x</button>
      </div>

      <div style={{ position: "relative" }}>
        <svg
          ref={svg}
          viewBox={`0 0 ${W} ${HGT}`}
          width="100%"
          height={HGT}
          style={{ display: "block", cursor: active ? "crosshair" : "default", touchAction: "none" }}
          onPointerMove={onMove}
          onPointerUp={() => setTimeout(() => setDrag(null), 0)}
          onPointerLeave={() => setDrag(null)}
        >
          <rect x={ML} y={MT} width={W - ML - MR} height={HGT - MT - MB} fill="#0a131c" onClick={onBgClick} />
          {yTicks.map((z) => (
            <g key={z}>
              <line x1={ML} x2={W - MR} y1={y(z)} y2={y(z)} stroke="#1c2b3b" />
              <text x={ML - 4} y={y(z) + 3} fill="#7d8fa1" fontSize={9} textAnchor="end">
                {units === "imperial" ? `${Math.round(toUserAlt(z, units) / 1000)}k` : `${z / 1000}k`}
              </text>
            </g>
          ))}
          {days.map((t) => (
            <g key={`d${t}`}>
              <line x1={x(t)} x2={x(t)} y1={MT} y2={HGT - MB} stroke={t % (12 * H) === 0 ? "#2d4157" : "#16222f"} strokeDasharray={t % (12 * H) === 0 ? "3 3" : undefined} />
              <text x={x(t)} y={HGT - 8} fill={t % (12 * H) === 0 ? "#9fb0bf" : "#5d6f80"} fontSize={9} textAnchor="middle">
                {new Date(t).toISOString().slice(11, 13)}Z{new Date(t).getUTCHours() === 0 ? ` ${new Date(t).toISOString().slice(5, 10)}` : ""}
              </text>
            </g>
          ))}
          <line x1={x(now)} x2={x(now)} y1={MT} y2={HGT - MB} stroke="#e8eef3" strokeWidth={1} />
          <text x={x(now) + 3} y={MT + 9} fill="#e8eef3" fontSize={9}>NOW</text>

          {/* safe floor */}
          {floor.length > 0 && mode !== "floor" && (
            <polyline points={poly(floor.filter(([t]) => t >= now))} fill="none" stroke="#e05d5d" strokeWidth={1.4} strokeDasharray={d.floorOverride?.length ? undefined : "5 3"} />
          )}
          {floor.length > 0 && mode !== "floor" && (
            <polygon points={`${poly(floor.filter(([t]) => t >= now))} ${x(Math.min(t1, floor[floor.length - 1][0]))},${y(0)} ${x(Math.max(now, floor[0][0]))},${y(0)}`} fill="rgba(224,93,93,0.07)" />
          )}

          {/* suggestions */}
          {p.showSpaghetti &&
            suggestions.map((s) => (
              <polyline
                key={s.id}
                points={poly(s.profile.filter(([t]) => t <= t1 + 12 * H))}
                fill="none"
                stroke={s.id === p.selectedSuggestion ? "#7dff9a" : "rgba(95,211,122,0.35)"}
                strokeWidth={s.id === p.selectedSuggestion ? 2.4 : 1}
                style={{ cursor: "pointer" }}
                onClick={(e) => {
                  e.stopPropagation();
                  p.setSelectedSuggestion(s.id === p.selectedSuggestion ? null : s.id);
                }}
              />
            ))}

          {/* forecast + active plan + flown */}
          {forecast.length > 1 && <polyline points={poly(forecast)} fill="none" stroke="#e8eef3" strokeWidth={1.2} strokeDasharray="4 3" opacity={0.85} />}
          {activePlan.length > 0 && mode !== "plan" && (
            <polyline points={poly(activePlan.length === 1 ? [activePlan[0], [t1, activePlan[0][1]]] : activePlan)} fill="none" stroke="#7fc8ff" strokeWidth={1} opacity={0.7} />
          )}
          {flown.length > 1 && <polyline points={poly(flown)} fill="none" stroke="#e9d23b" strokeWidth={2} />}

          {/* editor */}
          {active && active.length > 0 && (
            <>
              <polyline
                points={poly(active.length === 1 ? [active[0], [t1, active[0][1]]] : [...active, [t1, active[active.length - 1][1]]])}
                fill="none"
                stroke={mode === "floor" ? "#e05d5d" : "#5fd37a"}
                strokeWidth={2}
              />
              {active.map(([t, z], i) => (
                <circle
                  key={`${i}-${t}`}
                  cx={x(t)}
                  cy={y(z)}
                  r={drag === i ? 7 : 5}
                  fill={mode === "floor" ? "#e05d5d" : "#5fd37a"}
                  stroke="#0a131c"
                  strokeWidth={1.5}
                  style={{ cursor: "grab" }}
                  onPointerDown={(e) => {
                    (e.target as Element).setPointerCapture?.(e.pointerId);
                    setDrag(i);
                  }}
                  onDoubleClick={() => active.length > 1 && i > 0 && setActive(active.filter((_, k) => k !== i))}
                >
                  <title>
                    {new Date(t).toISOString().slice(5, 16).replace("T", " ")}Z · {fmtAlt(z, units)}
                  </title>
                </circle>
              ))}
            </>
          )}
        </svg>
      </div>

      <div className="planner-foot">
        <span><i style={{ background: "#e9d23b" }} /> flown</span>
        <span><i style={{ background: "#e8eef3" }} /> GFS forecast</span>
        <span><i style={{ background: "#7fc8ff" }} /> active plan</span>
        <span><i style={{ background: "#e05d5d" }} /> safe floor {d.floorOverride?.length ? "(operator)" : "(auto)"}</span>
        {p.showSpaghetti && <span><i style={{ background: "#5fd37a" }} /> suggestions · click one</span>}
        {mode !== "view" && <span className="k" style={{ textTransform: "none" }}>drag points · click to add · double-click to delete · {altUnit(units)} shown on axis</span>}
        {sel && mode === "view" && (
          <span style={{ color: "#7dff9a" }}>
            cruise {fmtAlt(sel.cruise, units)} · {sel.soundings} sounding{sel.soundings === 1 ? "" : "s"} in {horizonH} h
          </span>
        )}
        {msg && <span className={msg.ok ? "ok" : "err"} style={{ margin: 0 }}>{msg.text}</span>}
      </div>
    </div>
  );
}

function interpAt(s: AltPoint[], t: number) {
  if (!s.length) return 0;
  if (t <= s[0][0]) return s[0][1];
  for (let i = 1; i < s.length; i++) {
    if (t <= s[i][0]) {
      const [a, za] = s[i - 1];
      const [b, zb] = s[i];
      return za + ((t - a) / Math.max(1, b - a)) * (zb - za);
    }
  }
  return s[s.length - 1][1];
}
