"use client";

import { useCallback, useSyncExternalStore } from "react";
import type { Units } from "./format";

/** Per-quantity display units the operator picks by clicking a readout; remembered on this device. */
export type TempU = "C" | "F";
export type WindU = "kt" | "mph" | "m/s";
export type PresU = "hPa" | "inHg";

const OPTIONS = { temp: ["C", "F"], wind: ["kt", "mph", "m/s"], pres: ["hPa", "inHg"] } as const;
type Key = keyof typeof OPTIONS;

const listeners = new Set<() => void>();
const subscribe = (f: () => void) => {
  listeners.add(f);
  return () => listeners.delete(f);
};
const read = (k: Key) => (typeof window === "undefined" ? null : window.localStorage.getItem(`hab.u.${k}`));

function useUnit<K extends Key>(k: K, def: (typeof OPTIONS)[K][number]) {
  const stored = useSyncExternalStore(subscribe, () => read(k), () => null);
  const value = ((OPTIONS[k] as readonly string[]).includes(stored ?? "") ? stored : def) as (typeof OPTIONS)[K][number];
  const next = useCallback(() => {
    const opts = OPTIONS[k] as readonly string[];
    window.localStorage.setItem(`hab.u.${k}`, opts[(opts.indexOf(value) + 1) % opts.length]);
    listeners.forEach((f) => f());
  }, [k, value]);
  return [value, next] as const;
}

/** Defaults follow the main units setting until the operator clicks a readout. */
export function useUnitPrefs(units: Units) {
  const imp = units === "imperial";
  const [temp, nextTemp] = useUnit("temp", imp ? "F" : "C");
  const [wind, nextWind] = useUnit("wind", imp ? "kt" : "m/s");
  const [pres, nextPres] = useUnit("pres", imp ? "inHg" : "hPa");
  return { temp, wind, pres, nextTemp, nextWind, nextPres };
}

export const fmtT = (k: number, u: TempU) => (u === "F" ? `${Math.round(((k - 273.15) * 9) / 5 + 32)}°F` : `${Math.round(k - 273.15)}°C`);
export const fmtDT = (dk: number, u: TempU) => {
  const v = u === "F" ? (dk * 9) / 5 : dk;
  return `${v >= 0 ? "+" : ""}${v.toFixed(1)}°${u}`;
};
export const fmtW = (ms: number, u: WindU) =>
  u === "kt" ? `${Math.round(ms * 1.94384)} kt` : u === "mph" ? `${Math.round(ms * 2.23694)} mph` : `${ms.toFixed(1)} m/s`;
export const fmtP = (pa: number, u: PresU) => (u === "inHg" ? `${(pa / 3386.39).toFixed(pa < 33864 ? 2 : 1)} inHg` : `${pa < 10000 ? (pa / 100).toFixed(1) : Math.round(pa / 100)} hPa`);
