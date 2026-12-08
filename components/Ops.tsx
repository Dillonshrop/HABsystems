"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BalloonDetail, FleetResponse } from "@/lib/ui/types";
import type { BalloonRecord, PathPoint } from "@/lib/store/types";
import { indexAreas, type Area, type Indexed } from "@/lib/ui/airspace";
import { liveDetail, liveFleet } from "@/lib/ui/live";
import { ago, type Units } from "@/lib/ui/format";
import MissionPanel from "./MissionPanel";
import LaunchPanel from "./LaunchPanel";
import MenuDrawer, { type MapStyle, type Site } from "./MenuDrawer";
import PathPlanner from "./PathPlanner";

const FleetMap = dynamic(() => import("./FleetMap"), { ssr: false });
const Globe3D = dynamic(() => import("./Globe3D"), { ssr: false });

/**
 * Packets are generated on each whole minute by the sim tick. Refresh a few seconds after every minute
 * boundary (time for the tick to finish) so the map and telemetry show each packet as soon as it exists.
 */
const PACKET_LAG_MS = 6_000;
const msToNextPacket = () => 60_000 - ((Date.now() - PACKET_LAG_MS) % 60_000);

export default function Ops() {
  const [fleetRaw, setFleet] = useState<FleetResponse | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detailRaw, setDetail] = useState<BalloonDetail | null>(null);
  const [launching, setLaunching] = useState(false);
  const [launchPoint, setLaunchPoint] = useState<[number, number] | null>(null);
  const [units, setUnits] = useState<Units>("imperial");
  const [token, setToken] = useState("");
  const [showSpaghetti, setShowSpaghetti] = useState(false);
  const [mapStyle, setMapStyle] = useState<MapStyle>("dark");
  const [radar, setRadar] = useState(false);
  const [clouds, setClouds] = useState(false);
  const [globe, setGlobe] = useState(false); // 3D mode (Cesium globe) instead of the 2D map
  const [menuOpen, setMenuOpen] = useState(false);
  const [plannerOpen, setPlannerOpen] = useState(false);
  const [selectedSuggestion, setSelectedSuggestion] = useState<string | null>(null);
  const [suggestKind, setSuggestKind] = useState<"dips" | "fixed">("dips");
  const [scrubT, setScrubT] = useState<number | null>(null);
  const [replayT, setReplayT] = useState<number | null>(null);
  const [modelPrecip, setModelPrecip] = useState(false);
  const [modelCloud, setModelCloud] = useState(false);
  const [tokenStatus, setTokenStatus] = useState<"none" | "checking" | "ok" | "bad">("none");
  const [launchSoundings, setLaunchSoundings] = useState<"auto" | "0" | "1" | "2">("auto");
  const [precipInfo, setPrecipInfo] = useState<string | null>(null);
  const [preview, setPreview] = useState<BalloonRecord | null>(null);
  const [sites, setSites] = useState<Site[]>([]);
  const [showAllTracks, setShowAllTracks] = useState(false);
  const [showLanded, setShowLanded] = useState(false);
  const [showAirspace, setShowAirspace] = useState(false);
  const [airspace, setAirspace] = useState<Indexed[] | null>(null);
  const [previewPath, setPreviewPath] = useState<PathPoint[] | null>(null);
  const [now, setNow] = useState(0); // set after mount to avoid a hydration mismatch
  // Radiosondes: show the 1 s frame for the current second (identity kept for everything else).
  const fleet = useMemo(() => liveFleet(fleetRaw, now), [fleetRaw, now]);
  const detail = useMemo(() => liveDetail(detailRaw, now), [detailRaw, now]);
  const [err, setErr] = useState<string | null>(null);

  // The command code is checked with the server; a correct one is kept on this device for future
  // sessions and unlocks the command controls (the API still checks it on every command).
  const verifySeq = useRef(0);
  const verifyToken = useCallback(async (t: string) => {
    const seq = ++verifySeq.current;
    setTokenStatus("checking");
    try {
      const r = await fetch("/api/auth", { method: "POST", headers: { "x-ops-token": t }, cache: "no-store" });
      if (!r.ok) throw new Error(`auth ${r.status}`);
      const ok = (await r.json()).ok === true;
      if (seq !== verifySeq.current) return;
      if (ok) localStorage.setItem("hab.token", t);
      else if (localStorage.getItem("hab.token") === t) localStorage.removeItem("hab.token");
      setTokenStatus(ok ? "ok" : t ? "bad" : "none");
    } catch {
      // Offline: keep a stored code usable rather than locking the operator out.
      if (seq === verifySeq.current) setTokenStatus(t && localStorage.getItem("hab.token") === t ? "ok" : t ? "bad" : "none");
    }
  }, []);

  useEffect(() => {
    setUnits((localStorage.getItem("hab.units") as Units) || "imperial");
    const stored = localStorage.getItem("hab.token") || "";
    setToken(stored);
    verifyToken(stored);
    setShowSpaghetti(localStorage.getItem("hab.suggestions") === "on");
    setMapStyle((localStorage.getItem("hab.map") as MapStyle) || "dark");
    setRadar(localStorage.getItem("hab.radar") === "on");
    setClouds(localStorage.getItem("hab.clouds") === "on");
    setGlobe(localStorage.getItem("hab.3d") === "on");
    setSuggestKind(localStorage.getItem("hab.suggestKind") === "fixed" ? "fixed" : "dips");
    setShowAllTracks(localStorage.getItem("hab.allTracks") === "on");
    setShowLanded(localStorage.getItem("hab.landed") === "on");
    setShowAirspace(localStorage.getItem("hab.airspace") === "on");
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const persist = <T,>(set: (v: T) => void, key: string, enc: (v: T) => string) => (v: T) => {
    set(v);
    localStorage.setItem(key, enc(v));
  };
  const saveUnits = persist<Units>(setUnits, "hab.units", (u) => u);
  const saveSpaghetti = persist<boolean>(setShowSpaghetti, "hab.suggestions", (v) => (v ? "on" : "off"));
  const saveMapStyle = persist<MapStyle>(setMapStyle, "hab.map", (v) => v);
  const saveRadar = persist<boolean>(setRadar, "hab.radar", (v) => (v ? "on" : "off"));
  const saveClouds = persist<boolean>(setClouds, "hab.clouds", (v) => (v ? "on" : "off"));
  const saveGlobe = persist<boolean>(setGlobe, "hab.3d", (v) => (v ? "on" : "off"));
  const saveSuggestKind = persist<"dips" | "fixed">(setSuggestKind, "hab.suggestKind", (v) => v);
  const saveAllTracks = persist<boolean>(setShowAllTracks, "hab.allTracks", (v) => (v ? "on" : "off"));
  const saveLanded = persist<boolean>(setShowLanded, "hab.landed", (v) => (v ? "on" : "off"));
  const saveAirspace = persist<boolean>(setShowAirspace, "hab.airspace", (v) => (v ? "on" : "off"));

  // Airspace for the planner: loaded when first switched on, refreshed every 15 minutes while on.
  useEffect(() => {
    if (!showAirspace) return;
    let alive = true;
    const load = async () => {
      try {
        const r = await fetch("/api/airspace");
        if (r.ok && alive) setAirspace(indexAreas(((await r.json()) as { areas: Area[] }).areas));
      } catch {
        /* optional layer */
      }
    };
    load();
    const id = setInterval(load, 15 * 60_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [showAirspace]);

  // Launch sites are part of launching: only fetched (and shown) once the command code is verified.
  const reloadSites = useCallback(async () => {
    if (tokenStatus !== "ok") return setSites([]);
    const r = await fetch("/api/sites", { cache: "no-store", headers: { "x-ops-token": token } });
    if (r.ok) setSites(await r.json());
  }, [tokenStatus, token]);
  useEffect(() => {
    reloadSites();
  }, [reloadSites]);
  const verifyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveToken = (t: string) => {
    setToken(t);
    if (verifyTimer.current) clearTimeout(verifyTimer.current);
    verifyTimer.current = setTimeout(() => verifyToken(t), 400);
  };
  const forgetToken = () => {
    localStorage.removeItem("hab.token");
    setToken("");
    verifyToken("");
  };
  const canCommand = tokenStatus === "ok";
  const phone = usePhoneHeight();
  useEffect(() => {
    if (!canCommand) setLaunching(false);
  }, [canCommand]);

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
    setSelectedSuggestion(null);
    setScrubT(null);
    setReplayT(null);
    if (selected) loadDetail(selected);
    else setPlannerOpen(false);
  }, [selected, loadDetail]);

  const refreshAll = useCallback(async () => {
    await loadFleet();
    if (selected) await loadDetail(selected);
  }, [loadFleet, loadDetail, selected]);

  const active = fleet?.balloons.filter((b) => b.status !== "landed") ?? [];
  const landed = fleet?.balloons.filter((b) => b.status === "landed") ?? [];
  const startLaunch = () => {
    setMenuOpen(false);
    setSelected(null);
    if (canCommand) setLaunching(true);
  };
  const panelOpen = (launching && canCommand) || (selected && detail);
  // Pre-launch prediction shown like a selected balloon (map, planner, scrubber) while in launch mode.
  const previewDetail: BalloonDetail | null =
    launching && preview
      ? { ...preview, track: [[preview.state.t, preview.state.lat, preview.state.lon, preview.state.alt, 0]], commands: [], windColumn: [] }
      : null;
  const mapDetail = previewDetail ?? detail;
  const mapSelected = previewDetail ? previewDetail.id : selected;
  useEffect(() => {
    if (!launching) setPreview(null);
  }, [launching]);
  useEffect(() => {
    setPreview(null);
  }, [launchPoint]);
  useEffect(() => {
    if (launching && !preview) setPlannerOpen(false);
  }, [launching, preview]);

  return (
    <div className="app">
      {globe ? (
        <Globe3D
          fleet={fleet}
          selected={mapSelected}
          detail={mapDetail}
          onSelect={(id) => {
            setLaunching(false);
            setSelected(id);
          }}
          onDeselect={() => {
            setSelected(null);
            setMenuOpen(false);
          }}
          launchMode={launching}
          launchPoint={launchPoint}
          onPickLaunch={setLaunchPoint}
          mapStyle={mapStyle}
          units={units}
          showLanded={showLanded}
          scrubT={plannerOpen ? scrubT : null}
          previewPath={plannerOpen ? previewPath : null}
          replayT={detail?.state.status === "landed" ? replayT : null}
          sites={sites}
        />
      ) : (
      <FleetMap
        fleet={fleet}
        selected={mapSelected}
        detail={mapDetail}
        onSelect={(id) => {
          setLaunching(false);
          setSelected(id);
        }}
        onDeselect={() => {
          setSelected(null);
          setMenuOpen(false);
        }}
        launchMode={launching}
        launchPoint={launchPoint}
        onPickLaunch={setLaunchPoint}
        showSpaghetti={showSpaghetti}
        selectedSuggestion={selectedSuggestion}
        onPickSuggestion={setSelectedSuggestion}
        mapStyle={mapStyle}
        radar={radar}
        clouds={clouds}
        bottomInset={phone ? (plannerOpen && mapDetail ? phone * 0.62 : panelOpen ? phone * 0.5 : 0) : plannerOpen && mapDetail ? 370 : 0}
        leftInset={phone ? 0 : panelOpen ? 340 : 0}
        suggestKind={suggestKind}
        scrubT={plannerOpen ? scrubT : null}
        units={units}
        modelPrecip={plannerOpen && modelPrecip}
        modelCloud={plannerOpen && modelCloud}
        onPrecipInfo={setPrecipInfo}
        sites={sites}
        showAllTracks={showAllTracks}
        showLanded={showLanded}
        airspace={plannerOpen && showAirspace ? airspace : null}
        previewPath={plannerOpen ? previewPath : null}
        replayT={detail?.state.status === "landed" ? replayT : null}
      />
      )}

      <div className="topbar">
        <span className="chip" title={`Last simulation tick ${fleet?.lastTick ? ago(now - fleet.lastTick) : "—"} · last weather poll ${fleet?.lastWeather ? ago(now - fleet.lastWeather) : "—"}`}>
          <b>{now ? `${new Date(now).toISOString().slice(0, 19).replace("T", " ")}Z` : "—"}</b>
        </span>
      </div>

      <div className="layerbar" aria-label="Map layers">
        <button className={mapStyle === "dark" ? "on" : ""} onClick={() => saveMapStyle("dark")} title="Dark gray basemap">DARK</button>
        <button className={mapStyle === "hybrid" ? "on" : ""} onClick={() => saveMapStyle("hybrid")} title="Satellite imagery with labels">SAT</button>
        <span className="sep-v" />
        {!globe && <button className={radar ? "on" : ""} onClick={() => saveRadar(!radar)} title="RainViewer radar (latest)">RADAR</button>}
        {!globe && <button className={clouds ? "on" : ""} onClick={() => saveClouds(!clouds)} title="Infrared satellite clouds">CLOUDS</button>}
        <span className="sep-v" />
        <button className={globe ? "on" : ""} onClick={() => saveGlobe(!globe)} title="3D globe (Esri imagery and elevation)">3D</button>
      </div>

      {!panelOpen && (
        <div className="mini">
          <button className="btn menu-btn" onClick={() => setMenuOpen(true)} aria-label="Menu">☰</button>
          <span className="callsign" style={{ fontSize: 16 }}>HAB OPS</span>
          <span className="k">{active.length} aloft · {landed.length} landed</span>
          {err && <span className="err" style={{ margin: 0 }}>{err}</span>}
          {selected && !detail && <span className="k">loading {selected}…</span>}
        </div>
      )}

      {panelOpen && (
        <div className="side">
          <div className="side-head">
            <button className="btn menu-btn" onClick={() => setMenuOpen(true)} aria-label="Menu">☰</button>
          </div>
          {launching && canCommand ? (
            <LaunchPanel
              point={launchPoint}
              setPoint={setLaunchPoint}
              token={token}
              setToken={saveToken}
              units={units}
              sites={sites}
              reloadSites={reloadSites}
              onClose={() => setLaunching(false)}
              preview={preview}
              onPreview={(r) => {
                setScrubT(null);
                setPreview(r);
                if (r) setShowSpaghetti(true); // show the alternative trajectories with the prediction
              }}
              plannerOpen={plannerOpen}
              setPlannerOpen={setPlannerOpen}
              soundings={launchSoundings}
              setSoundings={setLaunchSoundings}
              canCommand={canCommand}
              onLaunched={async (id) => {
                setLaunching(false);
                setLaunchPoint(null);
                await loadFleet();
                setSelected(id);
              }}
            />
          ) : (
            selected &&
            detail && (
              <MissionPanel
                d={detail}
                units={units}
                now={now}
                token={token}
                setToken={saveToken}
                onClose={() => setSelected(null)}
                onChanged={refreshAll}
                plannerOpen={plannerOpen}
                setPlannerOpen={setPlannerOpen}
                showSpaghetti={showSpaghetti}
                setShowSpaghetti={saveSpaghetti}
                canCommand={canCommand}
                replayT={replayT}
                setReplayT={setReplayT}
              />
            )
          )}
        </div>
      )}

      {plannerOpen && mapDetail && mapSelected && (
        <PathPlanner
          d={mapDetail}
          preview={!!previewDetail}
          units={units}
          now={now}
          token={token}
          showSpaghetti={showSpaghetti}
          setShowSpaghetti={saveSpaghetti}
          selectedSuggestion={selectedSuggestion}
          setSelectedSuggestion={setSelectedSuggestion}
          onChanged={refreshAll}
          onClose={() => setPlannerOpen(false)}
          suggestKind={suggestKind}
          setSuggestKind={saveSuggestKind}
          scrubT={scrubT}
          setScrubT={setScrubT}
          modelPrecip={modelPrecip}
          setModelPrecip={setModelPrecip}
          modelCloud={modelCloud}
          setModelCloud={setModelCloud}
          precipInfo={precipInfo}
          canCommand={canCommand}
          launchSoundings={launchSoundings}
          setLaunchSoundings={setLaunchSoundings}
          airspace={showAirspace ? airspace : null}
          showAirspace={showAirspace}
          setShowAirspace={saveAirspace}
          onPreviewPath={setPreviewPath}
        />
      )}

      {menuOpen && <div className="scrim" onClick={() => setMenuOpen(false)} />}
      <MenuDrawer
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        fleet={fleet}
        onSelect={(id) => {
          setMenuOpen(false);
          setLaunching(false);
          setSelected(id);
        }}
        onNewLaunch={startLaunch}
        units={units}
        setUnits={saveUnits}
        token={token}
        setToken={saveToken}
        tokenStatus={tokenStatus}
        forgetToken={forgetToken}
        mapStyle={mapStyle}
        setMapStyle={saveMapStyle}
        radar={radar}
        setRadar={saveRadar}
        clouds={clouds}
        setClouds={saveClouds}
        sites={sites}
        reloadSites={reloadSites}
        pickPoint={launchPoint}
        showAllTracks={showAllTracks}
        setShowAllTracks={saveAllTracks}
        showLanded={showLanded}
        setShowLanded={saveLanded}
      />
    </div>
  );
}

/** Viewport height on a handheld-width screen (≤ 700 px wide), else 0: the panel becomes a bottom sheet there. */
function usePhoneHeight() {
  const [h, setH] = useState(0);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 700px)");
    const upd = () => setH(mq.matches ? window.innerHeight : 0);
    upd();
    mq.addEventListener("change", upd);
    window.addEventListener("resize", upd);
    return () => {
      mq.removeEventListener("change", upd);
      window.removeEventListener("resize", upd);
    };
  }, []);
  return h;
}
