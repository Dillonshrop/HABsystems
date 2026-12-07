"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useRef, useState } from "react";
import type { BalloonDetail, FleetResponse } from "@/lib/ui/types";
import { ago, fmtAlt, fmtRate, STATUS_COLOR, type Units } from "@/lib/ui/format";
import MissionPanel from "./MissionPanel";
import LaunchPanel from "./LaunchPanel";

const FleetMap = dynamic(() => import("./FleetMap"), { ssr: false });

/**
 * Packets are generated on each whole minute by the sim tick. Refresh a few seconds after every minute
 * boundary (time for the tick to finish) so the map and telemetry show each packet as soon as it exists.
 */
const PACKET_LAG_MS = 6_000;
const msToNextPacket = () => 60_000 - ((Date.now() - PACKET_LAG_MS) % 60_000);

export default function Ops() {
  const [fleet, setFleet] = useState<FleetResponse | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<BalloonDetail | null>(null);
  const [launching, setLaunching] = useState(false);
  const [launchPoint, setLaunchPoint] = useState<[number, number] | null>(null);
  const [units, setUnits] = useState<Units>("imperial");
  const [token, setToken] = useState("");
  const [showSpaghetti, setShowSpaghetti] = useState(true);
  const [now, setNow] = useState(0); // set after mount to avoid a hydration mismatch
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    setUnits((localStorage.getItem("hab.units") as Units) || "imperial");
    setToken(localStorage.getItem("hab.token") || "");
    setShowSpaghetti(localStorage.getItem("hab.spaghetti") !== "off");
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const saveUnits = (u: Units) => {
    setUnits(u);
    localStorage.setItem("hab.units", u);
  };
  const toggleSpaghetti = () => {
    setShowSpaghetti((v) => {
      localStorage.setItem("hab.spaghetti", v ? "off" : "on");
      return !v;
    });
  };
  const saveToken = (t: string) => {
    setToken(t);
    localStorage.setItem("hab.token", t);
  };

  const loadFleet = useCallback(async () => {
    try {
      const r = await fetch("/api/fleet", { cache: "no-store" });
      if (!r.ok) throw new Error(`fleet ${r.status}`);
      setFleet(await r.json());
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  }, []);

  const loadDetail = useCallback(async (id: string) => {
    const r = await fetch(`/api/balloon/${id}`, { cache: "no-store" });
    if (r.ok) setDetail(await r.json());
  }, []);

  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selected;

  // One loop, aligned to packet arrival: fleet first (it runs any overdue tick), then the selected balloon.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let alive = true;
    const run = async () => {
      await loadFleet();
      if (selectedRef.current) await loadDetail(selectedRef.current);
      if (alive) timer = setTimeout(run, msToNextPacket());
    };
    run();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [loadFleet, loadDetail]);

  useEffect(() => {
    setDetail(null);
    if (selected) loadDetail(selected);
  }, [selected, loadDetail]);

  const refreshAll = useCallback(async () => {
    await loadFleet();
    if (selected) await loadDetail(selected);
  }, [loadFleet, loadDetail, selected]);

  const active = fleet?.balloons.filter((b) => b.status !== "landed") ?? [];
  const landed = fleet?.balloons.filter((b) => b.status === "landed") ?? [];

  return (
    <div className="app">
      <FleetMap
        fleet={fleet}
        selected={selected}
        detail={detail}
        onSelect={(id) => {
          setLaunching(false);
          setSelected(id);
        }}
        onDeselect={() => setSelected(null)}
        launchMode={launching}
        launchPoint={launchPoint}
        onPickLaunch={setLaunchPoint}
        showSpaghetti={showSpaghetti}
      />

      <div className="topbar">
        <span className="chip">
          <b>{now ? `${new Date(now).toISOString().slice(0, 19).replace("T", " ")}Z` : "—"}</b>
        </span>
        <span className="chip" title="Last simulation tick / last weather poll">
          tick {fleet?.lastTick ? ago(now - fleet.lastTick) : "—"} · wx {fleet?.lastWeather ? ago(now - fleet.lastWeather) : "—"}
        </span>
        <button className="btn" onClick={() => saveUnits(units === "imperial" ? "metric" : "imperial")}>
          {units === "imperial" ? "FT / KT" : "M / MS"}
        </button>
        <button className={`btn${showSpaghetti ? "" : " off"}`} onClick={toggleSpaghetti} title="Show or hide GFS spaghetti trajectories">
          SPAGHETTI {showSpaghetti ? "ON" : "OFF"}
        </button>
        <button
          className="btn primary"
          onClick={() => {
            setSelected(null);
            setLaunching(true);
          }}
        >
          + LAUNCH
        </button>
      </div>

      <div className="side">
        {launching ? (
          <LaunchPanel
            point={launchPoint}
            setPoint={setLaunchPoint}
            token={token}
            setToken={saveToken}
            units={units}
            onClose={() => setLaunching(false)}
            onLaunched={async (id) => {
              setLaunching(false);
              setLaunchPoint(null);
              await loadFleet();
              setSelected(id);
            }}
          />
        ) : selected && detail ? (
          <MissionPanel
            d={detail}
            units={units}
            now={now}
            token={token}
            setToken={saveToken}
            onClose={() => setSelected(null)}
            onChanged={refreshAll}
          />
        ) : (
          <div className="side-scroll">
            <div className="callsign" style={{ fontSize: 20 }}>HAB OPS</div>
            <div className="k" style={{ marginBottom: 12 }}>Fleet · {active.length} aloft · {landed.length} landed</div>
            {err && <div className="err">{err}</div>}
            {!fleet && <div className="k">Loading fleet…</div>}
            {fleet && fleet.balloons.length === 0 && (
              <div style={{ color: "var(--dim)", lineHeight: 1.6 }}>
                No balloons yet. Use + LAUNCH to release one from a ground site; it ascends on live model winds.
              </div>
            )}
            {[...active, ...landed].map((b) => (
              <button
                key={b.id}
                className="list-item"
                style={{ borderLeftColor: STATUS_COLOR[b.status] ?? "var(--line2)" }}
                onClick={() => setSelected(b.id)}
              >
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span style={{ color: "var(--hi)" }}>{b.id}</span>
                  <span className="k">{b.status}</span>
                </div>
                <div className="k" style={{ textTransform: "none" }}>
                  {fmtAlt(b.alt, units)} · {fmtRate(b.vz, units)} · ballast {(b.ballast * 1000).toFixed(0)} g
                </div>
              </button>
            ))}
            {selected && !detail && <div className="k">Loading {selected}…</div>}
          </div>
        )}
      </div>
    </div>
  );
}
