"use client";

import { useMemo } from "react";
import type { SoundingSample } from "@/lib/store/types";

/**
 * Skew-T log-P diagram in the style of an NWS/SPC sounding plot (graphics only): isotherms, dry and
 * moist adiabats, mixing-ratio lines, temperature and dewpoint, surface-based parcel with CAPE/CIN
 * shading, LCL/LFC/EL and freezing level, wind barbs, and a hodograph.
 * Measured levels are solid; GFS levels used to complete the profile below the balloon are dashed.
 */

const P_BOT = 1050;
const P_TOP = 50;
const T_LEFT = -40; // °C at the bottom-left
const T_RIGHT = 50; // °C at the bottom-right
const RD = 287.05;
const CP = 1004;
const LV = 2.5e6;
const EPS = 0.622;

const C = (k: number) => k - 273.15;
const K = (c: number) => c + 273.15;

/** Saturation vapour pressure (hPa) over water, Bolton. */
const es = (tc: number) => 6.112 * Math.exp((17.67 * tc) / (tc + 243.5));
/** Saturation mixing ratio (kg/kg). */
const ws = (tc: number, p: number) => (EPS * es(tc)) / Math.max(1e-3, p - es(tc));
/** Dewpoint (°C) from T (°C) and RH (%). */
const dewpoint = (tc: number, rh: number) => {
  const g = Math.log(Math.max(1, rh) / 100) + (17.67 * tc) / (tc + 243.5);
  return (243.5 * g) / (17.67 - g);
};
/** Temperature (°C) at which the saturation mixing ratio is w (kg/kg) at pressure p. */
const tAtW = (w: number, p: number) => {
  const e = (w * p) / (EPS + w);
  const l = Math.log(e / 6.112);
  return (243.5 * l) / (17.67 - l);
};

/** Pseudo-adiabatic lapse dT/dlnP (K) for saturated ascent. */
function moistLapse(tk: number, p: number) {
  const w = ws(C(tk), p);
  const num = (RD * tk + LV * w) / CP;
  const den = 1 + (LV * LV * w * EPS) / (CP * RD * tk * tk);
  return num / den;
}

/** Integrate a moist adiabat from (t0 K, p0) to p (hPa). */
function moistT(t0: number, p0: number, p: number) {
  let t = t0;
  const n = Math.max(4, Math.ceil(Math.abs(Math.log(p / p0)) / 0.02));
  const dl = Math.log(p / p0) / n;
  let lp = Math.log(p0);
  for (let i = 0; i < n; i++) {
    const pm = Math.exp(lp + dl / 2);
    const k1 = moistLapse(t, Math.exp(lp));
    const k2 = moistLapse(t + (k1 * dl) / 2, pm);
    t += k2 * dl;
    lp += dl;
  }
  return t;
}

interface Level {
  p: number; // hPa
  z: number; // m
  t: number; // °C
  td: number | null; // °C
  u: number; // m/s
  v: number;
  measured: boolean;
}

function buildProfile(samples: SoundingSample[], fill: SoundingSample[] = []): Level[] {
  const lv: Level[] = [];
  const add = (s: SoundingSample, measured: boolean) => {
    const tc = C(s[1]);
    lv.push({ p: s[4] / 100, z: s[0], t: tc, td: s[5] != null ? Math.min(tc, dewpoint(tc, s[5])) : null, u: s[2], v: s[3], measured });
  };
  fill.forEach((s) => add(s, false));
  samples.forEach((s) => add(s, true));
  lv.sort((a, b) => b.p - a.p);
  // Drop near-duplicate pressures (ascents and descents can overlap).
  return lv.filter((l, i, a) => i === 0 || a[i - 1].p - l.p > 0.05);
}

/** Linear-in-lnP interpolation of a field on the profile. */
function interp(prof: Level[], p: number, f: (l: Level) => number | null): number | null {
  for (let i = 0; i < prof.length - 1; i++) {
    const a = prof[i];
    const b = prof[i + 1];
    if (p <= a.p && p >= b.p) {
      const fa = f(a);
      const fb = f(b);
      if (fa == null || fb == null) return fa ?? fb;
      const x = Math.log(a.p / p) / Math.log(a.p / b.p);
      return fa + x * (fb - fa);
    }
  }
  return null;
}

interface Parcel {
  path: { p: number; t: number }[];
  lcl: { p: number; t: number } | null;
  lfc: number | null;
  el: number | null;
  cape: number;
  cin: number;
}

/** Surface-based parcel: dry adiabat to the LCL, moist adiabat above. */
function liftParcel(prof: Level[]): Parcel | null {
  const sfc = prof[0];
  if (!sfc || sfc.td == null) return null;
  const T0 = K(sfc.t);
  const Td0 = K(sfc.td);
  const Tlcl = 1 / (1 / (Td0 - 56) + Math.log(T0 / Td0) / 800) + 56;
  const Plcl = sfc.p * Math.pow(Tlcl / T0, CP / RD);
  const top = prof[prof.length - 1].p;
  const path: { p: number; t: number }[] = [];
  for (let p = sfc.p; p >= Math.max(top, P_TOP); p -= 5) {
    const tk = p >= Plcl ? T0 * Math.pow(p / sfc.p, RD / CP) : moistT(Tlcl, Plcl, p);
    path.push({ p, t: C(tk) });
  }
  // CAPE/CIN, LFC, EL against the environment.
  let cape = 0;
  let cin = 0;
  let lfc: number | null = null;
  let el: number | null = null;
  for (let i = 1; i < path.length; i++) {
    const te = interp(prof, path[i].p, (l) => l.t);
    if (te == null) continue;
    const buoy = path[i].t - te;
    const dl = Math.log(path[i - 1].p / path[i].p);
    if (buoy > 0) {
      if (lfc == null && path[i].p <= Plcl + 1) lfc = path[i].p;
      if (lfc != null) {
        cape += RD * buoy * dl;
        el = path[i].p;
      }
    } else if (lfc == null) {
      cin += RD * buoy * dl;
    }
  }
  if (lfc == null) cin = 0;
  return { path, lcl: { p: Plcl, t: C(Tlcl) }, lfc, el, cape: Math.round(cape), cin: Math.round(cin) };
}

function barb(x: number, y: number, u: number, v: number, len = 22) {
  const kt = Math.hypot(u, v) * 1.94384;
  if (kt < 2.5) return <circle key={`${x},${y}`} cx={x} cy={y} r={2.5} fill="none" stroke="#c8d3dc" strokeWidth={1} />;
  // Staff points toward where the wind comes from.
  const ang = Math.atan2(-u, -v); // radians, 0 = from north
  const dx = Math.sin(ang);
  const dy = -Math.cos(ang);
  const x2 = x + dx * len;
  const y2 = y + dy * len;
  const parts: React.ReactNode[] = [<line key="s" x1={x} y1={y} x2={x2} y2={y2} stroke="#c8d3dc" strokeWidth={1} />];
  let rem = Math.round(kt / 5) * 5;
  let pos = 0;
  const px = -dy; // perpendicular (feathers on the left of the staff, NH convention)
  const py = dx;
  const at = (d: number) => [x2 - dx * d, y2 - dy * d];
  let k = 0;
  while (rem >= 50) {
    const [ax, ay] = at(pos);
    const [bx, by] = at(pos + 6);
    parts.push(<polygon key={`f${k++}`} points={`${ax},${ay} ${ax + px * 9},${ay + py * 9} ${bx},${by}`} fill="#c8d3dc" />);
    pos += 7;
    rem -= 50;
  }
  while (rem >= 10) {
    const [ax, ay] = at(pos);
    parts.push(<line key={`b${k++}`} x1={ax} y1={ay} x2={ax + px * 9 + dx * 3} y2={ay + py * 9 + dy * 3} stroke="#c8d3dc" strokeWidth={1} />);
    pos += 3.5;
    rem -= 10;
  }
  if (rem >= 5) {
    if (pos === 0) pos = 3.5;
    const [ax, ay] = at(pos);
    parts.push(<line key={`h${k++}`} x1={ax} y1={ay} x2={ax + px * 5 + dx * 1.5} y2={ay + py * 5 + dy * 1.5} stroke="#c8d3dc" strokeWidth={1} />);
  }
  return <g key={`${x},${y}`}>{parts}</g>;
}

export default function SkewT({ samples, fill, width = 320 }: { samples: SoundingSample[]; fill?: SoundingSample[]; width?: number }) {
  const W = width;
  const PW = W - 26 - 52; // plot width (left axis labels, wind barbs in the right margin)
  const PH = Math.round(W * 1.15);
  const ML = 26;
  const MT = 6;
  const prof = useMemo(() => buildProfile(samples, fill), [samples, fill]);
  const parcel = useMemo(() => liftParcel(prof), [prof]);

  const yOf = (p: number) => MT + PH - (Math.log(P_BOT / p) / Math.log(P_BOT / P_TOP)) * PH; // 1050 hPa at the bottom
  const xOf = (tc: number, p: number) => ML + ((tc - T_LEFT) / (T_RIGHT - T_LEFT)) * PW + (MT + PH - yOf(p)) * 0.9;
  const line = (pts: [number, number][]) => pts.map(([tc, p]) => `${xOf(tc, p).toFixed(1)},${yOf(p).toFixed(1)}`).join(" ");
  const pSteps = (from: number, to: number, step = 10) => {
    const out: number[] = [];
    for (let p = from; p >= to; p -= step) out.push(p);
    return out;
  };

  const isobars = [1000, 850, 700, 500, 400, 300, 250, 200, 150, 100, 70, 50];
  const isotherms: number[] = [];
  for (let t = -130; t <= 50; t += 10) isotherms.push(t);
  const dry: number[] = [];
  for (let th = 240; th <= 470; th += 10) dry.push(th);
  const moist: number[] = [];
  for (let t = -20; t <= 36; t += 4) moist.push(t);
  const mix = [0.4, 1, 2, 4, 7, 10, 16, 24];

  const segs = (key: "t" | "td") => {
    // Split into measured / model runs so they can be styled differently.
    const runs: { measured: boolean; pts: [number, number][] }[] = [];
    for (const l of prof) {
      const v = key === "t" ? l.t : l.td;
      if (v == null) continue;
      const last = runs[runs.length - 1];
      if (!last || last.measured !== l.measured) {
        const pts: [number, number][] = last ? [last.pts[last.pts.length - 1]] : [];
        runs.push({ measured: l.measured, pts });
      }
      runs[runs.length - 1].pts.push([v, l.p]);
    }
    return runs;
  };

  // CAPE (red) and CIN (blue) polygons between parcel and environment.
  const areas: { pos: boolean; pts: [number, number][] }[] = [];
  if (parcel) {
    let cur: { pos: boolean; pts: [number, number][]; env: [number, number][] } | null = null;
    for (const pt of parcel.path) {
      const te = interp(prof, pt.p, (l) => l.t);
      if (te == null) continue;
      const above = parcel.lcl ? pt.p <= parcel.lcl.p : false;
      const pos = pt.t > te;
      const inCin = !pos && above && (parcel.lfc == null || pt.p > parcel.lfc);
      const want = pos && parcel.lfc != null && pt.p <= parcel.lfc ? true : inCin ? false : null;
      if (want === null) {
        if (cur) areas.push({ pos: cur.pos, pts: [...cur.pts, ...cur.env.reverse()] });
        cur = null;
        continue;
      }
      if (!cur || cur.pos !== want) {
        if (cur) areas.push({ pos: cur.pos, pts: [...cur.pts, ...cur.env.reverse()] });
        cur = { pos: want, pts: [], env: [] };
      }
      cur.pts.push([pt.t, pt.p]);
      cur.env.push([te, pt.p]);
    }
    if (cur) areas.push({ pos: cur.pos, pts: [...cur.pts, ...cur.env.reverse()] });
  }

  const fzl = (() => {
    for (let i = 0; i < prof.length - 1; i++) if (prof[i].t >= 0 && prof[i + 1].t < 0) return prof[i].p + ((prof[i].t) / (prof[i].t - prof[i + 1].t)) * (prof[i + 1].p - prof[i].p);
    return null;
  })();

  const marker = (p: number | null | undefined, label: string, color: string) => {
    if (p == null || p < P_TOP || p > P_BOT) return null;
    const te = interp(prof, p, (l) => l.t) ?? 0;
    const x = xOf(te, p);
    return (
      <g key={label}>
        <line x1={x + 4} y1={yOf(p)} x2={x + 18} y2={yOf(p)} stroke={color} strokeWidth={1.5} />
        <text x={x + 20} y={yOf(p) + 3} fill={color} fontSize={9}>{label}</text>
      </g>
    );
  };

  // Wind barbs every ~25 hPa.
  const barbs: React.ReactNode[] = [];
  let lastP = Infinity;
  for (const l of prof) {
    if (lastP - l.p < 25 * (l.p / 600)) continue;
    lastP = l.p;
    barbs.push(barb(ML + PW + 26, yOf(l.p), l.u, l.v, 18));
  }

  // Hodograph (kt), coloured by height above the lowest level.
  const HR = Math.round(W * 0.2);
  const hx = ML + PW - HR - 6;
  const hy = MT + HR + 6;
  const z0 = prof[0]?.z ?? 0;
  const maxKt = Math.max(40, ...prof.map((l) => Math.hypot(l.u, l.v) * 1.944));
  const ring = Math.ceil(maxKt / 20) * 20;
  const hs = HR / ring;
  const hodoColor = (z: number) => (z - z0 < 3000 ? "#e05d5d" : z - z0 < 6000 ? "#5fd37a" : z - z0 < 9000 ? "#e9d23b" : z - z0 < 12000 ? "#7fc8ff" : "#c08cff");

  return (
    <svg viewBox={`0 0 ${W} ${PH + MT + 18}`} width="100%" style={{ display: "block", background: "#0a131c", border: "1px solid var(--line)" }}>
      <defs>
        <clipPath id={`clip${W}`}>
          <rect x={ML} y={MT} width={PW} height={PH} />
        </clipPath>
      </defs>
      <g clipPath={`url(#clip${W})`}>
        {isotherms.map((t) => (
          <polyline key={`it${t}`} points={line([[t, P_BOT], [t, P_TOP]])} stroke={t === 0 ? "#4f7aa0" : "#24384c"} strokeWidth={t === 0 ? 1.2 : 0.8} fill="none" />
        ))}
        {dry.map((th) => (
          <polyline key={`d${th}`} points={line(pSteps(P_BOT, P_TOP, 25).map((p) => [C(th * Math.pow(p / 1000, RD / CP)), p]))} stroke="#3a2f26" strokeWidth={0.8} fill="none" />
        ))}
        {moist.map((t) => (
          <polyline key={`m${t}`} points={line(pSteps(P_BOT, 200, 25).map((p) => [C(moistT(K(t), 1000, p)), p]))} stroke="#22402c" strokeWidth={0.8} fill="none" strokeDasharray="4 3" />
        ))}
        {mix.map((w) => (
          <polyline key={`w${w}`} points={line(pSteps(P_BOT, 600, 25).map((p) => [tAtW(w / 1000, p), p]))} stroke="#2b4a3a" strokeWidth={0.8} fill="none" strokeDasharray="1 3" />
        ))}
        {areas.map((a, i) => (
          <polygon key={`a${i}`} points={line(a.pts)} fill={a.pos ? "rgba(224,93,93,0.30)" : "rgba(80,140,230,0.28)"} stroke="none" />
        ))}
        {segs("td").map((r, i) => (
          <polyline key={`td${i}`} points={line(r.pts)} stroke="#5fd37a" strokeWidth={r.measured ? 1.6 : 1.2} strokeLinejoin="round" strokeDasharray={r.measured ? undefined : "5 3"} fill="none" />
        ))}
        {segs("t").map((r, i) => (
          <polyline key={`t${i}`} points={line(r.pts)} stroke="#e05d5d" strokeWidth={r.measured ? 1.6 : 1.2} strokeLinejoin="round" strokeDasharray={r.measured ? undefined : "5 3"} fill="none" />
        ))}
        {parcel && <polyline points={line(parcel.path.map((x) => [x.t, x.p]))} stroke="#e8eef3" strokeWidth={1.1} strokeDasharray="3 2" fill="none" />}
        {parcel && marker(parcel.lcl?.p, "LCL", "#5fd37a")}
        {parcel && marker(parcel.lfc, "LFC", "#e9d23b")}
        {parcel && marker(parcel.el, "EL", "#c08cff")}
        {marker(fzl, "0°C", "#7fc8ff")}
      </g>

      {/* frame + axes */}
      <rect x={ML} y={MT} width={PW} height={PH} fill="none" stroke="#2c4058" />
      {isobars.map((p) => (
        <g key={`ib${p}`}>
          <line x1={ML} x2={ML + PW} y1={yOf(p)} y2={yOf(p)} stroke="#2c4058" strokeWidth={0.6} />
          <text x={ML - 3} y={yOf(p) + 3} fill="#7d8fa1" fontSize={8.5} textAnchor="end">{p}</text>
        </g>
      ))}
      {[-30, -20, -10, 0, 10, 20, 30, 40].map((t) => (
        <text key={`tl${t}`} x={xOf(t, P_BOT)} y={MT + PH + 11} fill="#7d8fa1" fontSize={8.5} textAnchor="middle">{t}</text>
      ))}

      {/* hodograph */}
      <g>
        <rect x={hx - HR - 2} y={hy - HR - 2} width={HR * 2 + 4} height={HR * 2 + 4} fill="#0a131c" stroke="#2c4058" />
        {Array.from({ length: ring / 20 }, (_, i) => (
          <circle key={`hr${i}`} cx={hx} cy={hy} r={(i + 1) * 20 * hs} fill="none" stroke="#22344a" strokeWidth={0.7} />
        ))}
        <line x1={hx - HR} x2={hx + HR} y1={hy} y2={hy} stroke="#22344a" />
        <line x1={hx} x2={hx} y1={hy - HR} y2={hy + HR} stroke="#22344a" />
        {prof.slice(1).map((l, i) => {
          const a = prof[i];
          return (
            <line
              key={`h${i}`}
              x1={hx + a.u * 1.944 * hs}
              y1={hy - a.v * 1.944 * hs}
              x2={hx + l.u * 1.944 * hs}
              y2={hy - l.v * 1.944 * hs}
              stroke={hodoColor(l.z)}
              strokeWidth={1.6}
              strokeDasharray={l.measured ? undefined : "3 2"}
            />
          );
        })}
        <text x={hx - HR + 2} y={hy - HR + 9} fill="#7d8fa1" fontSize={8}>{ring} kt</text>
      </g>

      {barbs}
    </svg>
  );
}

export { liftParcel, buildProfile };
