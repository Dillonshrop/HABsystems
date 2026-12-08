"use client";

import { useEffect, useState } from "react";
import type { BalloonDetail } from "@/lib/ui/types";
import type { PathPoint } from "@/lib/store/types";
import { fmtAlt, type Units } from "@/lib/ui/format";

const H = 3600_000;

/** Position on a forecast path at time t (null outside it). */
export function pathAt(path: PathPoint[], t: number): PathPoint | null {
  if (!path.length || t < path[0][0] || t > path[path.length - 1][0]) return null;
  let i = 1;
  while (i < path.length - 1 && path[i][0] < t) i++;
  const a = path[i - 1];
  const b = path[i];
  const f = (t - a[0]) / Math.max(1, b[0] - a[0]);
  let dl = b[2] - a[2];
  if (dl > 180) dl -= 360;
  if (dl < -180) dl += 360;
  return [t, a[1] + f * (b[1] - a[1]), a[2] + f * dl, a[3] + f * (b[3] - a[3])];
}

/** Colours for the balloons picked in multiselect (the map uses the same ones). */
export const MULTI_COLORS = ["#7fc8ff", "#ff9f43", "#c38bff", "#5fe0c8", "#ff7a7a", "#e9d23b", "#9fe06a", "#ff7ad9"];
export const multiColor = (i: number) => MULTI_COLORS[i % MULTI_COLORS.length];

interface Props {
  ids: string[];
  details: Record<string, BalloonDetail>;
  now: number;
  t: number | null;
  setT: (t: number | null) => void;
  units: Units;
  onRemove: (id: string) => void;
  onClear: () => void;
  onClose: () => void;
}

/**
 * Multiselect planner: several balloons at once on one forecast clock. Pick balloons on the map; scrub or
 * play time forward and every picked balloon moves along its own forecast together.
 */
export default function MultiPlanner({ ids, details, now, t, setT, units, onRemove, onClear, onClose }: Props) {
  const [playing, setPlaying] = useState(false);
  const ends = ids.map((id) => details[id]?.prediction?.path.at(-1)?.[0] ?? now);
  const t1 = Math.max(now + H, ...ends);
  // Whole-minute grid that only moves once a minute, so the thumb doesn't re-snap every second.
  const sMin = Math.floor(now / 60_000) * 60_000;
  const sMax = Math.ceil(t1 / 60_000) * 60_000;

  // Playback: one forecast hour per 250 ms, stopping at the end of the longest forecast.
  useEffect(() => {
    if (!playing) return;
    const id = setInterval(() => {
      const next = (t ?? now) + H;
      if (next > t1) return setPlaying(false);
      setT(next);
    }, 250);
    return () => clearInterval(id);
  }, [playing, t, now, t1, setT]);

  const at = t ?? now;
  return (
    <div className="planner multi-planner">
      <div className="planner-bar">
        <span className="callsign" style={{ fontSize: 15 }}>MULTISELECT · {ids.length} balloon{ids.length === 1 ? "" : "s"}</span>
        <span className="k" style={{ textTransform: "none" }}>click balloons on the map to add or remove them</span>
        <span style={{ flex: 1 }} />
        {ids.length > 0 && <button className="btn ghost" onClick={onClear}>clear selection</button>}
        <button className="btn ghost" onClick={onClose} aria-label="Leave multiselect">x</button>
      </div>

      <div className="multi-list">
        {ids.length === 0 && <span className="k" style={{ textTransform: "none" }}>No balloons picked yet.</span>}
        {ids.map((id, i) => {
          const d = details[id];
          const path = d?.prediction?.path ?? [];
          const q = t != null ? pathAt(path, at) : null;
          const landed = d?.state.status === "landed";
          const live = d?.lastPacket;
          const where = q ?? (live ? [live.t, live.lat, live.lon, live.alt] : null);
          return (
            <div key={id} className="multi-item" style={{ borderColor: multiColor(i) }}>
              <b style={{ color: multiColor(i) }}>{id}</b>
              <span className="k" style={{ textTransform: "none" }}>
                {!d
                  ? "loading…"
                  : landed
                    ? "landed"
                    : t != null && !q
                      ? "beyond its forecast"
                      : where
                        ? `${fmtAlt(where[3], units)} · ${where[1].toFixed(2)}°, ${where[2].toFixed(2)}°`
                        : "—"}
              </span>
              <button className="btn ghost" onClick={() => onRemove(id)} aria-label={`Remove ${id}`}>✕</button>
            </div>
          );
        })}
      </div>

      <div className="scrub">
        <button
          className="btn"
          disabled={!ids.length}
          onClick={() => {
            if (!playing && (t == null || t >= t1 - H)) setT(now);
            setPlaying(!playing);
          }}
        >
          {playing ? "❚❚" : "▶"}
        </button>
        <input
          type="range"
          min={sMin}
          max={sMax}
          step={60_000}
          disabled={!ids.length}
          value={Math.max(sMin, Math.min(sMax, at))}
          onChange={(e) => {
            setPlaying(false);
            setT(Math.max(now, Number(e.target.value)));
          }}
          aria-label="Forecast time for the picked balloons"
        />
        <span className="k scrub-time" style={{ textTransform: "none" }}>
          {t != null ? `T+${((t - now) / H).toFixed(1)}h · ${new Date(t).toISOString().slice(5, 16).replace("T", " ")}Z` : "scrub or play to move them forward"}
        </span>
        <button className="btn ghost" style={{ visibility: t != null ? "visible" : "hidden" }} onClick={() => { setPlaying(false); setT(null); }}>now</button>
      </div>
    </div>
  );
}
