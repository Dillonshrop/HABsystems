"use client";

import { FT, KT, WIND_MAX_FT, windGradient } from "@/lib/ui/wind";
import type { Units } from "@/lib/ui/format";

interface Props {
  altFt: number;
  setAltFt: (ft: number) => void;
  units: Units;
  info: { model: string; t: number; missing: number; nodes: number } | null;
  balloonAltFt?: number | null; // the balloon's altitude at the planner's time: one click to match it
  bottom: number; // px kept clear at the bottom (the planner)
  t: number; // the planner's (scrubbed) time the map shows
}

const LEGEND_MAX = 60; // m/s at the top of the legend (~117 kt)
const TICKS_KT = [0, 20, 40, 60, 80, 100];

/** Wind map altitude slider (1,000 ft steps, top = high) with the speed legend, on the right of the map. */
export default function WindControl({ altFt, setAltFt, units, info, balloonAltFt, bottom, t }: Props) {
  const set = (ft: number) => setAltFt(Math.max(0, Math.min(WIND_MAX_FT, Math.round(ft / 1000) * 1000)));
  const label = units === "imperial" ? `${altFt.toLocaleString()} ft` : `${Math.round(altFt * FT).toLocaleString()} m`;
  const sub = units === "imperial" ? `${Math.round(altFt * FT).toLocaleString()} m` : `${altFt.toLocaleString()} ft`;
  const valid = `${new Date(t).toISOString().slice(5, 16).replace("T", " ")}Z`;
  return (
    <div
      className="wind-ctl"
      style={{ bottom: bottom + 16 }}
      onWheel={(e) => set(altFt + (e.deltaY < 0 ? 1000 : -1000))}
      title="Forecast winds at this altitude (the planner's model, at the planner's time). Scroll, drag or use the arrows; 1,000 ft steps."
    >
      <div className="wind-alt">
        <b>{label}</b>
        <span className="k">{sub}</span>
        {altFt >= 18_000 && <span className="k">FL{Math.round(altFt / 100)}</span>}
      </div>
      <div className="wind-body">
        <div className="wind-slider">
          <button className="btn ghost" onClick={() => set(altFt + 1000)} aria-label="Up 1,000 ft">▲</button>
          <input
            type="range"
            min={0}
            max={WIND_MAX_FT}
            step={1000}
            value={altFt}
            onChange={(e) => set(Number(e.target.value))}
            aria-label="Wind map altitude"
          />
          <button className="btn ghost" onClick={() => set(altFt - 1000)} aria-label="Down 1,000 ft">▼</button>
        </div>
        <div className="wind-legend">
          <div className="wind-bar" style={{ background: windGradient(LEGEND_MAX) }} />
          {TICKS_KT.map((kt) => (
            <span key={kt} style={{ bottom: `${((kt / KT) / LEGEND_MAX) * 100}%` }}>{kt}</span>
          ))}
          <span className="wind-unit">kt</span>
        </div>
      </div>
      {balloonAltFt != null && (
        <button className="btn ghost" style={{ width: "100%", marginTop: 4 }} onClick={() => set(balloonAltFt)} title="Go to the balloon's altitude at the planner's time">
          BALLOON ALT
        </button>
      )}
      <div className="k" style={{ textTransform: "none", marginTop: 4, lineHeight: 1.4 }}>
        {info ? `${info.model} · ${valid}` : "loading winds…"}
        {info && info.missing > 0 ? ` · filling in ${info.missing} more` : ""}
      </div>
    </div>
  );
}
