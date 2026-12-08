"use client";

import type { BalloonDetail } from "@/lib/ui/types";
import { toUserAlt, type Units } from "@/lib/ui/format";

const W = 300;
const H = 150;
const PAD = { l: 34, r: 6, t: 8, b: 18 };

/** Altitude vs time: flown (white), GFS forecast (yellow dashed), hold target. */
export function AltitudeChart({ d, units, now }: { d: BalloonDetail; units: Units; now: number }) {
  const flown = d.track.filter((p) => p[0] >= now - 12 * 3600_000).map((p) => [p[0], p[3]] as [number, number]);
  const fc = (d.prediction?.path ?? []).map((p) => [p[0], p[3]] as [number, number]);
  const all = [...flown, ...fc];
  if (all.length < 2) return <div className="k">No altitude history yet.</div>;
  const t0 = Math.min(...all.map((p) => p[0]));
  const t1 = Math.max(...all.map((p) => p[0]), now + 3600_000);
  const zMax = Math.max(22000, ...all.map((p) => p[1])) * 1.05;
  const x = (t: number) => PAD.l + ((t - t0) / (t1 - t0)) * (W - PAD.l - PAD.r);
  const y = (z: number) => H - PAD.b - (z / zMax) * (H - PAD.t - PAD.b);
  const line = (pts: [number, number][]) => pts.map((p, i) => `${i ? "L" : "M"}${x(p[0]).toFixed(1)} ${y(p[1]).toFixed(1)}`).join(" ");
  const ticks = [0, 5000, 10000, 15000, 20000, 25000].filter((z) => z < zMax);
  const tNow = d.state.t;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label="Altitude history and forecast">
      {ticks.map((z) => (
        <g key={z}>
          <line x1={PAD.l} x2={W - PAD.r} y1={y(z)} y2={y(z)} stroke="#18232f" />
          <text x={2} y={y(z) + 3} fill="#7d8fa1" fontSize={8}>
            {units === "imperial" ? `${Math.round(toUserAlt(z, units) / 1000)}k` : `${z / 1000}km`}
          </text>
        </g>
      ))}
      <line x1={x(tNow)} x2={x(tNow)} y1={PAD.t} y2={H - PAD.b} stroke="#2c4058" strokeDasharray="2 2" />
      <text x={x(tNow) - 8} y={H - 5} fill="#7d8fa1" fontSize={8}>now</text>
      <text x={W - 30} y={H - 5} fill="#7d8fa1" fontSize={8}>+{Math.round((t1 - tNow) / 3600_000)}h</text>
      {d.state.hold && (
        <line x1={PAD.l} x2={W - PAD.r} y1={y(d.state.hold.target)} y2={y(d.state.hold.target)} stroke="#5fd37a" strokeDasharray="4 3" opacity={0.6} />
      )}
      {fc.length > 1 && <path d={line(fc)} fill="none" stroke="#e9d23b" strokeWidth={1.4} strokeDasharray="4 3" />}
      {flown.length > 1 && <path d={line(flown)} fill="none" stroke="#e8eef3" strokeWidth={1.5} />}
    </svg>
  );
}

/** Temperature (red) and wind speed (cyan) vs altitude from a balloon sounding. */
export function SoundingChart({ samples, units }: { samples: [number, number, number, number, number][]; units: Units }) {
  if (samples.length < 3) return <div className="k">Not enough samples.</div>;
  const zMax = Math.max(...samples.map((s) => s[0])) * 1.05;
  const zMin = Math.min(...samples.map((s) => s[0]));
  const tMin = Math.min(...samples.map((s) => s[1])) - 5;
  const tMax = Math.max(...samples.map((s) => s[1])) + 5;
  const wMax = Math.max(10, ...samples.map((s) => Math.hypot(s[2], s[3]))) * 1.1;
  const Hh = 220;
  const y = (z: number) => Hh - PAD.b - ((z - zMin) / (zMax - zMin)) * (Hh - PAD.t - PAD.b);
  const xT = (t: number) => PAD.l + ((t - tMin) / (tMax - tMin)) * (W - PAD.l - PAD.r);
  const xW = (w: number) => PAD.l + (w / wMax) * (W - PAD.l - PAD.r);
  const sorted = [...samples].sort((a, b) => a[0] - b[0]);
  const pT = sorted.map((s, i) => `${i ? "L" : "M"}${xT(s[1]).toFixed(1)} ${y(s[0]).toFixed(1)}`).join(" ");
  const pW = sorted.map((s, i) => `${i ? "L" : "M"}${xW(Math.hypot(s[2], s[3])).toFixed(1)} ${y(s[0]).toFixed(1)}`).join(" ");
  const step = zMax > 15000 ? 5000 : 2000;
  const ticks: number[] = [];
  for (let z = Math.ceil(zMin / step) * step; z < zMax; z += step) ticks.push(z);
  return (
    <svg viewBox={`0 0 ${W} ${Hh}`} width="100%" role="img" aria-label="Sounding profile">
      {ticks.map((z) => (
        <g key={z}>
          <line x1={PAD.l} x2={W - PAD.r} y1={y(z)} y2={y(z)} stroke="#18232f" />
          <text x={2} y={y(z) + 3} fill="#7d8fa1" fontSize={8}>
            {units === "imperial" ? `${Math.round(toUserAlt(z, units) / 1000)}k` : `${z / 1000}km`}
          </text>
        </g>
      ))}
      <path d={pT} fill="none" stroke="#e05d5d" strokeWidth={1.4} />
      <path d={pW} fill="none" stroke="#7fc8ff" strokeWidth={1.4} />
      <text x={PAD.l} y={Hh - 4} fill="#e05d5d" fontSize={8}>T {Math.round(tMin - 273.15)}…{Math.round(tMax - 273.15)}°C</text>
      <text x={W - 110} y={Hh - 4} fill="#7fc8ff" fontSize={8}>wind 0…{Math.round(units === "imperial" ? wMax * 1.944 : wMax)} {units === "imperial" ? "kt" : "m/s"}</text>
    </svg>
  );
}

/**
 * Envelope as it looks now, drawn to scale by gas volume (fill = V / Vmax). A zero-pressure balloon's lift
 * gas sits in a bubble at the crown with the rest of the film hanging slack beneath it. A part-filled
 * bubble is near-spherical, so its width grows as fill^(1/3) (≈ half the full width at launch, ~10%) and
 * it stretches into the natural teardrop as it fills (height ∝ fill^0.6). Superpressure bulges it
 * slightly; ice/water tints the film.
 */
/**
 * Traditional radiosonde: latex balloon (diameter grows as the cube root of its volume until it bursts),
 * the unwinder line, and an RS41-style sonde (white body, angled sensor boom, wire antenna). After burst:
 * shreds of latex above the sonde, falling.
 */
export function RadiosondeGlyph({ fill, burst, caption }: { fill: number; burst: boolean; caption?: string }) {
  const f = Math.max(0.002, Math.min(1, fill));
  // Burst size spans most of the width; at launch it's ~1/5 of that (as it really is).
  const D = 86 * Math.cbrt(f);
  const cy = 8 + D / 2;
  const neck = cy + D / 2;
  const top = burst ? 18 : neck + 4;
  const sondeY = 150;
  const shreds = [
    "M44 10 l4 6 l-2 5 l5 4",
    "M56 8 l-3 7 l4 4 l-2 6",
    "M50 12 l1 9",
    "M40 16 l6 3",
    "M60 15 l-5 4",
  ];
  return (
    <svg viewBox="0 0 100 202" style={{ width: 86 }} aria-hidden="true">
      {!burst && (
        <>
          <ellipse cx={50} cy={cy} rx={D / 2} ry={(D / 2) * 1.04} fill="#e9eef3" fillOpacity={0.18 + 0.2 * f} stroke="#dfe7ef" strokeWidth={0.8} />
          <ellipse cx={50 - D * 0.18} cy={cy - D * 0.2} rx={D * 0.1} ry={D * 0.14} fill="#ffffff" opacity={0.18} />
          <path d={`M48.5 ${neck - 0.5} L51.5 ${neck - 0.5} L50.8 ${neck + 4} L49.2 ${neck + 4} Z`} fill="#cfd8e2" />
        </>
      )}
      {burst && shreds.map((d, i) => <path key={i} d={d} stroke="#dfe7ef" strokeWidth={1.2} fill="none" strokeLinecap="round" />)}
      {/* unwinder line (~50 m) */}
      <line x1={50} y1={top} x2={50} y2={sondeY - 18} stroke="#c9d3de" strokeWidth={0.5} />
      {/* RS41: white body, angled sensor boom up-left, wire antenna hanging below */}
      <g>
        <path d={`M47.6 ${sondeY - 18} L40 ${sondeY - 34} L42 ${sondeY - 35} L49.4 ${sondeY - 18} Z`} fill="#eef2f6" stroke="#aab6c3" strokeWidth={0.3} />
        <line x1={50} y1={sondeY - 18} x2={50} y2={sondeY - 24} stroke="#eef2f6" strokeWidth={1.4} />
        <rect x={44} y={sondeY - 18} width={12} height={22} rx={2.5} fill="#f4f6f8" stroke="#aab6c3" strokeWidth={0.4} />
        <rect x={46} y={sondeY - 15} width={8} height={3} rx={0.6} fill="#c7cfd8" />
        <circle cx={50} cy={sondeY - 3} r={1.6} fill="#d5dce3" />
        <rect x={44.5} y={sondeY + 1} width={11} height={2.4} fill="#c7cfd8" />
        <line x1={50} y1={sondeY + 4} x2={50.6} y2={sondeY + 38} stroke="#c9d3de" strokeWidth={0.45} />
      </g>
      {caption && (
        <text x={50} y={199} textAnchor="middle" fontSize={7.5} fill="#8c9aab" fontFamily="var(--mono, monospace)">{caption}</text>
      )}
    </svg>
  );
}

export function BalloonGlyph({ fill, superpressure = 0, loading = 0, caption }: { fill: number; superpressure?: number; loading?: number; caption?: string }) {
  const f = Math.max(0.005, Math.min(1, fill));
  const TOP = 8;
  const H = 150; // crown to the film's bottom fitting
  const R = 38 * (1 + Math.min(0.05, Math.max(0, superpressure)) * 0.8);
  // Drawn a little fuller than strict geometry so the expansion with altitude reads at a glance.
  const hb = H * Math.pow(f, 0.45);
  const rb = R * Math.pow(f, 0.25);
  // Round bubble when part-filled (exponent ~1), natural teardrop when full (0.7).
  const a = 0.95 - 0.25 * f;
  const shape = (x: number) => Math.sin(Math.PI * Math.pow(Math.max(0, Math.min(1, x)), a));
  const n = 28;
  const right: string[] = [];
  const left: string[] = [];
  for (let i = 0; i <= n; i++) {
    const x = i / n;
    const yy = TOP + x * hb;
    const r = Math.max(f < 0.98 && x > 0.96 ? 2.5 : 0, rb * shape(x));
    right.push(`${(50 + r).toFixed(1)} ${yy.toFixed(1)}`);
    left.unshift(`${(50 - r).toFixed(1)} ${yy.toFixed(1)}`);
  }
  const bubble = `M${right.join(" L")} L${left.join(" L")} Z`;
  // Slack film below the bubble: gathered, slightly rippled.
  const tailTop = TOP + hb;
  const bottom = TOP + H;
  const tail: string[] = [];
  if (bottom - tailTop > 2) {
    const m = 8;
    for (let i = 0; i <= m; i++) {
      const yy = tailTop + ((bottom - tailTop) * i) / m;
      const w = 2.6 + (i % 2 ? 0.9 : 0) - (1.2 * i) / m;
      tail.push(`${(50 + w).toFixed(1)} ${yy.toFixed(1)}`);
    }
    for (let i = m; i >= 0; i--) {
      const yy = tailTop + ((bottom - tailTop) * i) / m;
      const w = 2.6 + (i % 2 ? 0 : 0.9) - (1.2 * i) / m;
      tail.push(`${(50 - w).toFixed(1)} ${yy.toFixed(1)}`);
    }
  }
  const iced = loading >= 0.05;
  const film = iced ? "#cfe8ff" : "#b9c6d8";
  const gores = [-0.6, -0.25, 0.25, 0.6].map((g) => {
    const pts: string[] = [];
    for (let i = 0; i <= n; i++) {
      const x = i / n;
      pts.push(`${(50 + g * rb * shape(x)).toFixed(1)} ${(TOP + x * hb).toFixed(1)}`);
    }
    return `M${pts.join(" L")}`;
  });
  return (
    <svg viewBox="0 0 100 202" style={{ width: 86 }} aria-hidden="true">
      {tail.length > 0 && <path d={`M${tail.join(" L")} Z`} fill={film} fillOpacity={0.35} stroke="#d8e2ee" strokeWidth={0.5} />}
      <path d={bubble} fill={film} fillOpacity={0.22 + 0.25 * f} stroke={iced ? "#e6f4ff" : "#d8e2ee"} strokeWidth={iced ? 1.2 : 0.8} />
      {gores.map((d, i) => (
        <path key={i} d={d} stroke="#d8e2ee" strokeWidth={0.35} fill="none" opacity={0.7} />
      ))}
      <line x1={50} y1={bottom} x2={50} y2={182} stroke="#d8e2ee" strokeWidth={0.8} />
      <rect x={44} y={182} width={12} height={12} fill="#8c9aab" />
      {caption && (
        <text x={50} y={199} textAnchor="middle" fontSize={7.5} fill="#8c9aab" fontFamily="var(--mono, monospace)">{caption}</text>
      )}
    </svg>
  );
}
