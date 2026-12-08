"use client";

import { useEffect, useState } from "react";
import type { BalloonDetail } from "@/lib/ui/types";
import type { PathPoint } from "@/lib/store/types";
import { fmtAlt, type Units } from "@/lib/ui/format";
import { trackAt } from "@/lib/ui/live";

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

/**
 * Where a picked balloon is at time t on the multiselect clock: from its flown track before now (null
 * before launch), from its forecast after (null past the forecast, or once landed).
 */
export function multiAt(d: BalloonDetail, t: number, now: number): PathPoint | null {
  if (t < now) {
    if (!d.track.length || t < d.track[0][0] - 60_000) return null; // (the range starts on the minute before launch)
    const q = trackAt(d.track, t);
    return q ? [t, q[1], q[2], q[3]] : null;
  }
  if (d.state.status === "landed") return null;
  return pathAt(d.prediction?.path ?? [], t);
}

/** Colours for the balloons picked in multiselect (the map uses the same ones). */
export const MULTI_COLORS = ["#7fc8ff", "#ff9f43", "#c38bff", "#5fe0c8", "#ff7a7a", "#e9d23b", "#9fe06a", "#ff7ad9"];
export const multiColor = (i: number) => MULTI_COLORS[i % MULTI_COLORS.length];

type Span = "history" | "forecast";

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
  modelPrecip: boolean;
  setModelPrecip: (v: boolean) => void;
  modelCloud: boolean;
  setModelCloud: (v: boolean) => void;
  precipInfo: string | null;
  globe: boolean;
}

const stamp = (t: number) => `${new Date(t).toISOString().slice(5, 16).replace("T", " ")}Z`;
const rel = (t: number, now: number) => {
  const h = (t - now) / H;
  const s = h >= 0 ? "+" : "−";
  return Math.abs(h) < 48 ? `T${s}${Math.abs(h).toFixed(1)}h` : `T${s}${Math.abs(h / 24).toFixed(1)}d`;
};

/**
 * Multiselect: several balloons at once on one clock. HISTORY replays their flown tracks together (from the
 * earliest launch to now); FORECAST moves them along their predicted paths, with model precip / cloud for
 * the scrubbed time as in the planner.
 */
export default function MultiPlanner(p: Props) {
  const { ids, details, now, t, setT, units } = p;
  const [playing, setPlaying] = useState(false);
  const [span, setSpan] = useState<Span>("forecast");
  const picked = ids.map((id) => details[id]).filter(Boolean) as BalloonDetail[];

  // Ranges on a whole-minute grid that moves once a minute, so the thumb doesn't re-snap every second.
  const nowM = Math.floor(now / 60_000) * 60_000;
  const start = Math.floor(Math.min(nowM - H, ...picked.map((d) => d.track[0]?.[0] ?? d.launchedAt)) / 60_000) * 60_000;
  const end = Math.ceil(Math.max(nowM + H, ...picked.map((d) => d.prediction?.path.at(-1)?.[0] ?? now)) / 60_000) * 60_000;
  const sMin = span === "history" ? start : nowM;
  const sMax = span === "history" ? nowM : end;
  // Playback: ~200 steps across the range (at least a minute, at most an hour), one per 250 ms.
  const step = Math.min(H, Math.max(60_000, Math.round((sMax - sMin) / 200 / 60_000) * 60_000));

  const pickSpan = (s: Span) => {
    setPlaying(false);
    setSpan(s);
    setT(s === "history" ? start : null);
  };

  useEffect(() => {
    if (!playing) return;
    const id = setInterval(() => {
      const next = (t ?? sMin) + step;
      if (next > sMax) return setPlaying(false);
      setT(next);
    }, 250);
    return () => clearInterval(id);
  }, [playing, t, sMin, sMax, step, setT]);

  const at = t ?? (span === "history" ? sMax : nowM);
  return (
    <div className="planner multi-planner">
      <div className="planner-bar">
        <span className="callsign" style={{ fontSize: 15 }}>MULTISELECT · {ids.length} balloon{ids.length === 1 ? "" : "s"}</span>
        <span className="seg">
          <button className={span === "history" ? "on" : ""} onClick={() => pickSpan("history")} title="Replay the picked balloons' flights together, from the earliest launch to now">
            HISTORY
          </button>
          <button className={span === "forecast" ? "on" : ""} onClick={() => pickSpan("forecast")} title="Move the picked balloons forward along their forecasts">
            FORECAST
          </button>
        </span>
        <button
          className={`btn${p.modelPrecip ? " primary" : ""}`}
          disabled={p.globe}
          onClick={() => p.setModelPrecip(!p.modelPrecip)}
          title={p.globe ? "Model overlays are on the 2D map" : "Model precipitation at the scrubbed time: HRRR over the US for as long as its run goes, ECMWF beyond and elsewhere"}
        >
          MODEL PRECIP {p.modelPrecip ? "ON" : "OFF"}
        </button>
        <button
          className={`btn${p.modelCloud ? " primary" : ""}`}
          disabled={p.globe}
          onClick={() => p.setModelCloud(!p.modelCloud)}
          title={p.globe ? "Model overlays are on the 2D map" : "Model total cloud cover at the scrubbed time (faint): HRRR over the US, ECMWF elsewhere"}
        >
          MODEL CLOUD {p.modelCloud ? "ON" : "OFF"}
        </button>
        <span className="k" style={{ textTransform: "none" }}>click balloons on the map to add or remove them</span>
        <span style={{ flex: 1 }} />
        {ids.length > 0 && <button className="btn ghost" onClick={p.onClear}>clear selection</button>}
        <button className="btn ghost" onClick={p.onClose} aria-label="Leave multiselect">x</button>
      </div>

      <div className="multi-list">
        {ids.length === 0 && <span className="k" style={{ textTransform: "none" }}>No balloons picked yet.</span>}
        {ids.map((id, i) => {
          const d = details[id];
          const q = d ? multiAt(d, at, now) : null;
          const why = !d
            ? "loading…"
            : at < now
              ? at < (d.track[0]?.[0] ?? d.launchedAt) - 60_000 ? "not launched yet" : "—"
              : d.state.status === "landed"
                ? "landed"
                : "beyond its forecast";
          return (
            <div key={id} className="multi-item" style={{ borderColor: multiColor(i) }}>
              <b style={{ color: multiColor(i) }}>{id}</b>
              <span className="k" style={{ textTransform: "none" }}>{q ? `${fmtAlt(q[3], units)} · ${q[1].toFixed(2)}°, ${q[2].toFixed(2)}°` : why}</span>
              <button className="btn ghost" onClick={() => p.onRemove(id)} aria-label={`Remove ${id}`}>✕</button>
            </div>
          );
        })}
      </div>

      <div className="scrub">
        <button
          className="btn"
          disabled={!ids.length}
          onClick={() => {
            if (!playing && (t == null || t >= sMax - step || t < sMin)) setT(sMin);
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
            setT(Number(e.target.value));
          }}
          aria-label={span === "history" ? "Flight history time for the picked balloons" : "Forecast time for the picked balloons"}
        />
        <span className="k scrub-time" style={{ textTransform: "none" }}>
          {t != null ? `${rel(t, now)} · ${stamp(t)}` : span === "history" ? "scrub or play to replay their flights" : "scrub or play to move them forward"}
        </span>
        <button className="btn ghost" style={{ visibility: t != null ? "visible" : "hidden" }} onClick={() => { setPlaying(false); setT(null); }}>now</button>
        {(p.modelPrecip || p.modelCloud) && !p.globe && (
          <span className="k scrub-info" style={{ textTransform: "none", color: "#9fd3a9" }} title={p.precipInfo ?? undefined}>{p.precipInfo ?? ""}</span>
        )}
      </div>
    </div>
  );
}
