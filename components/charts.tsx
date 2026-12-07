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

/** Envelope outline whose width follows the fill fraction (zero-pressure balloons are slack below ceiling). */
export function BalloonGlyph({ fill }: { fill: number }) {
  const f = Math.max(0.15, Math.min(1, fill));
  const w = 18 + 26 * Math.sqrt(f);
  const top = 8;
  const bulge = 40 + 20 * f;
  return (
    <svg viewBox="0 0 100 200" style={{ width: 86 }} aria-hidden="true">
      <path
        d={`M${50 - w} ${top} L${50 + w} ${top} L${50 + w * 1.12} ${bulge} L54 168 L46 168 L${50 - w * 1.12} ${bulge} Z`}
        fill="#b9c6d8"
        fillOpacity={0.22 + 0.2 * f}
        stroke="#d8e2ee"
        strokeWidth={0.8}
      />
      <path d={`M50 ${top} L50 168 M${50 - w / 2} ${top} L48 168 M${50 + w / 2} ${top} L52 168`} stroke="#d8e2ee" strokeWidth={0.4} fill="none" />
      <line x1={50} y1={168} x2={50} y2={182} stroke="#d8e2ee" strokeWidth={0.8} />
      <rect x={44} y={182} width={12} height={12} fill="#8c9aab" />
    </svg>
  );
}
