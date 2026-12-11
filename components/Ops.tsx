"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BalloonDetail, FleetResponse } from "@/lib/ui/types";
import type { BalloonRecord, PathPoint } from "@/lib/store/types";
import { indexAreas, type Area, type Indexed } from "@/lib/ui/airspace";
import { liveDetail, liveFleet } from "@/lib/ui/live";
import { ago, isSilent, type Units } from "@/lib/ui/format";
import MissionPanel from "./MissionPanel";
import LaunchPanel from "./LaunchPanel";
import MenuDrawer, { type MapStyle, type Site } from "./MenuDrawer";
import PathPlanner from "./PathPlanner";
import MultiPlanner from "./MultiPlanner";
import WindControl from "./WindControl";

const FleetMap = dynamic(() => import("./FleetMap"), { ssr: false });
const Globe3D = dynamic(() => import("./Globe3D"), { ssr: false });

/**
 * Packets are made by the sim tick each minute, which takes up to ~45 s to finish. Refresh just after the
 * next tick should be done: a minute after the last one finished (lastTick from /api/fleet, on the server's
 * clock). Refreshing at a fixed second could land mid-tick, so the fleet (marker) and the selected balloon
 * (track, telemetry) fetched a moment apart showed different packets: the marker one behind its track.
 */
let tickPhase: { lastTick: number; skew: number } | null = null;
const noteTick = (j: { now?: number; lastTick?: number | null }) => {
  if (j.lastTick && j.now) tickPhase = { lastTick: j.lastTick, skew: j.now - Date.now() };
};
const msToNextPacket = () => {
  if (!tickPhase) return 60_000 - ((Date.now() - 6_000) % 60_000);
  const serverNow = Date.now() + tickPhase.skew;
  let next = tickPhase.lastTick + 60_000 + 8_000;
  while (next <= serverNow + 2_000) next += 60_000;
  return Math.min(70_000, next - serverNow);
};

export default function Ops() {
  const [fleetRaw, setFleet] = useState<FleetResponse | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detailRaw, setDetail] = useState<BalloonDetail | null>(null);
  const [launching, setLaunching] = useState(false);
  // The planner draft's landing zone, and whether map clicks are adding its corners.
  const [zoneDraft, setZoneDraft] = useState<[number, number][] | null>(null);
  const [zoneDrawing, setZoneDrawing] = useState(false);
  /** Landing zones loaded from a KML file (or the active plan's several zones), offered alongside a drawn one. */
  const [zoneFile, setZoneFile] = useState<{ name: string; zones: [number, number][][]; names: string[] } | null>(null);
  // The planner draft's overfly points (null: not editing), and whether map clicks are adding them.
  const [poiDraft, setPoiDraft] = useState<[number, number][] | null>(null);
  const [poiPlacing, setPoiPlacing] = useState(false);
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
  // Planner wind map: forecast winds at one altitude (1,000 ft steps).
  const [windOn, setWindOn] = useState(false);
  const [windAltFt, setWindAltFt] = useState(40_000);
  const [windInfo, setWindInfo] = useState<{ model: string; t: number; missing: number; nodes: number } | null>(null);
  const [tokenStatus, setTokenStatus] = useState<"none" | "checking" | "ok" | "bad">("none");
  const opsHeaders = useRef<Record<string, string>>({});
  opsHeaders.current = tokenStatus === "ok" && token ? { "x-ops-token": token } : {};
  const [launchSoundings, setLaunchSoundings] = useState<"auto" | "0" | "1" | "2">("auto");
  const [precipInfo, setPrecipInfo] = useState<string | null>(null);
  const [preview, setPreview] = useState<BalloonRecord | null>(null);
  const [sites, setSites] = useState<Site[]>([]);
  const [showAllTracks, setShowAllTracks] = useState(false);
  const [showLanded, setShowLanded] = useState(false);
  const [showAirspace, setShowAirspace] = useState(false);
  const [airspace, setAirspace] = useState<Indexed[] | null>(null);
  const [previewPath, setPreviewPath] = useState<PathPoint[] | null>(null);
  // Multiselect: several balloons on one forecast clock (map clicks add/remove instead of selecting one).
  const [multiMode, setMultiMode] = useState(false);
  const [multiSel, setMultiSel] = useState<string[]>([]);
  const [multiDetails, setMultiDetails] = useState<Record<string, BalloonDetail>>({});
  const [multiT, setMultiT] = useState<number | null>(null);
  const multiRef = useRef<string[]>([]);
  multiRef.current = multiMode ? multiSel : [];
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

  // first: the page's first load may take the CDN's copy (a few seconds old) so the map fills at once;
  // every later load (packet-aligned polls, after a command) asks the function so it sees the newest tick.
  const loadFleet = useCallback(async (first = false) => {
    try {
      const r = await fetch(first ? "/api/fleet?cached=1" : "/api/fleet", { cache: "no-store" });
      if (!r.ok) throw new Error(`fleet ${r.status}`);
      const j = await r.json();
      noteTick(j);
      setFleet(j);
      setErr(null);
      return j.now as number;
    } catch (e) {
      setErr((e as Error).message);
      return null;
    }
  }, []);

  const loadDetail = useCallback(async (id: string) => {
    // With the ops token the detail also carries the overfly points (shown only in the planner).
    const r = await fetch(`/api/balloon/${id}`, { cache: "no-store", headers: opsHeaders.current });
    if (r.ok) setDetail(await r.json());
  }, []);

  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selected;

  const loadMulti = useCallback(async (ids: string[]) => {
    const got = await Promise.all(
      ids.map(async (id) => {
        try {
          const r = await fetch(`/api/balloon/${id}`, { cache: "no-store" });
          return r.ok ? ((await r.json()) as BalloonDetail) : null;
        } catch {
          return null;
        }
      }),
    );
    setMultiDetails((prev) => {
      const next: Record<string, BalloonDetail> = {};
      for (const id of multiRef.current) if (prev[id]) next[id] = prev[id];
      for (const d of got) if (d && multiRef.current.includes(d.id)) next[d.id] = d;
      return next;
    });
  }, []);

  // One loop, aligned to packet arrival: fleet first (it runs any overdue tick), then the selected balloon.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let alive = true;
    let first = true;
    const run = async () => {
      const at = await loadFleet(first);
      // The cached first copy was older than a few seconds: get the live one straight away.
      if (first && at != null && Date.now() - at > 8000) await loadFleet();
      first = false;
      if (selectedRef.current) await loadDetail(selectedRef.current);
      if (multiRef.current.length) await loadMulti(multiRef.current);
      if (alive) timer = setTimeout(run, msToNextPacket());
    };
    run();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [loadFleet, loadDetail, loadMulti]);

  // Newly picked balloons: fetch their forecasts straight away.
  useEffect(() => {
    if (!multiMode) return;
    const missing = multiSel.filter((id) => !multiDetails[id]);
    if (missing.length) loadMulti(missing);
  }, [multiMode, multiSel, multiDetails, loadMulti]);
  const toggleMulti = (id: string) => setMultiSel((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  const setMulti = (on: boolean) => {
    setMultiMode(on);
    setMultiSel([]);
    setMultiDetails({});
    setMultiT(null);
    if (on) {
      setSelected(null);
      setLaunching(false);
      setPlannerOpen(false);
    }
  };
  const multi = multiMode ? { ids: multiSel, details: multiDetails, t: multiT } : null;
  const mapScrubT = plannerOpen ? scrubT : multiMode ? multiT : null;
  const pick = (id: string) => {
    if (multiMode) return toggleMulti(id);
    setLaunching(false);
    setSelected(id);
  };

  useEffect(() => {
    setDetail(null);
    setZoneDraft(null);
    setZoneFile(null);
    setZoneDrawing(false);
    setPoiDraft(null);
    setPoiPlacing(false);
    setSelectedSuggestion(null);
    setScrubT(null);
    setReplayT(null);
    if (selected) loadDetail(selected);
    else setPlannerOpen(false);
  }, [selected, loadDetail]);

  const deleteBalloon = async (id: string) => {
    try {
      const r = await fetch(`/api/balloon/${id}`, { method: "DELETE", headers: opsHeaders.current });
      if (!r.ok) return ((await r.json().catch(() => ({}))) as { error?: string }).error ?? `failed (${r.status})`;
    } catch (e) {
      return (e as Error).message;
    }
    if (selectedRef.current === id) setSelected(null);
    setMultiSel((ids) => ids.filter((x) => x !== id));
    await loadFleet();
    return null;
  };

  const refreshAll = useCallback(async () => {
    await loadFleet();
    if (selected) await loadDetail(selected);
  }, [loadFleet, loadDetail, selected]);

  const active = fleet?.balloons.filter((b) => b.status !== "landed" && !isSilent(b, fleet.now)) ?? [];
  const landed = fleet?.balloons.filter((b) => b.status === "landed") ?? [];
  const silent = fleet?.balloons.filter((b) => isSilent(b, fleet.now)) ?? [];
  const startLaunch = () => {
    if (multiMode) setMulti(false);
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
  const activeOverfly = detail?.state.overfly && detail.state.overfly.phase !== "done" ? detail.state.overfly : null;
  const windShown = plannerOpen && windOn && !globe && !!mapDetail;
  // The balloon's altitude at the planner's time (its forecast), for the wind map's BALLOON ALT button.
  const balloonAltFt = (() => {
    if (!mapDetail) return null;
    const t = mapScrubT ?? now;
    const path = mapDetail.prediction?.path;
    let alt = mapDetail.lastPacket?.alt ?? mapDetail.state.alt;
    if (path?.length && t > path[0][0]) alt = (path.find((q) => q[0] >= t) ?? path[path.length - 1])[3];
    return Math.round(alt / 0.3048 / 1000) * 1000;
  })();
  const toggleWind = (v: boolean) => {
    if (v && !windOn && balloonAltFt != null) setWindAltFt(Math.min(100_000, balloonAltFt));
    setWindOn(v);
  };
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
          onSelect={pick}
          onDeselect={() => {
            if (multiMode) return;
            setSelected(null);
            setMenuOpen(false);
          }}
          multi={multi}
          launchMode={launching}
          launchPoint={launchPoint}
          onPickLaunch={setLaunchPoint}
          mapStyle={mapStyle}
          units={units}
          showLanded={showLanded}
          scrubT={mapScrubT}
          previewPath={plannerOpen ? previewPath : null}
          replayT={replayT}
          sites={sites}
        />
      ) : (
      <FleetMap
        fleet={fleet}
        selected={mapSelected}
        detail={mapDetail}
        onSelect={pick}
        onDeselect={() => {
          if (multiMode) return;
          setSelected(null);
          setMenuOpen(false);
        }}
        multi={multi}
        launchMode={launching}
        launchPoint={launchPoint}
        onPickLaunch={setLaunchPoint}
        zoneDraft={plannerOpen ? zoneDraft : null}
        zoneDrawing={plannerOpen && zoneDrawing}
        zoneSet={plannerOpen ? (zoneFile?.zones ?? null) : null}
        onZonePoint={(p) => setZoneDraft((z) => (z && z.length < 40 ? [...z, p] : z))}
        pois={plannerOpen ? (poiDraft ? { points: poiDraft } : activeOverfly ? { points: activeOverfly.points, passed: activeOverfly.next } : null) : null}
        poiPlacing={plannerOpen && poiPlacing}
        onPoiPoint={(p) => setPoiDraft((z) => (z && z.length < 20 ? [...z, p] : z))}
        landing={mapDetail?.state.landing ?? null}
        showSpaghetti={showSpaghetti}
        selectedSuggestion={selectedSuggestion}
        onPickSuggestion={setSelectedSuggestion}
        mapStyle={mapStyle}
        radar={radar}
        clouds={clouds}
        bottomInset={multiMode ? (phone ? phone * 0.35 : 170) : phone ? (plannerOpen && mapDetail ? phone * 0.62 : panelOpen ? phone * 0.5 : 0) : plannerOpen && mapDetail ? 370 : 0}
        leftInset={phone ? 0 : panelOpen ? 340 : 0}
        suggestKind={suggestKind}
        scrubT={mapScrubT}
        units={units}
        modelPrecip={(plannerOpen || multiMode) && modelPrecip}
        modelCloud={(plannerOpen || multiMode) && modelCloud}
        onPrecipInfo={setPrecipInfo}
        sites={sites}
        showAllTracks={showAllTracks}
        showLanded={showLanded}
        airspace={plannerOpen && showAirspace ? airspace : null}
        previewPath={plannerOpen ? previewPath : null}
        replayT={replayT}
        wind={windShown ? { altFt: windAltFt, t: mapScrubT ?? Date.now() } : null}
        onWindInfo={setWindInfo}
      />
      )}
      {windShown && (
        <WindControl
          altFt={windAltFt}
          setAltFt={setWindAltFt}
          units={units}
          info={windInfo}
          balloonAltFt={balloonAltFt}
          bottom={phone ? phone * 0.62 : 370}
          t={mapScrubT ?? now}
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
        <span className="sep-v" />
        <button className={multiMode ? "on" : ""} onClick={() => setMulti(!multiMode)} title="Multiselect: pick several balloons and move them forward in time together">MULTI</button>
      </div>

      {!panelOpen && (
        <div className="mini">
          <button className="btn menu-btn" onClick={() => setMenuOpen(true)} aria-label="Menu">☰</button>
          <span className="callsign" style={{ fontSize: 16 }}>HAB OPS</span>
          <span className="k" title={silent.length ? `Not heard from for 6 h or more (hidden from the map until they talk again): ${silent.map((b) => b.id).join(", ")}` : undefined}>
            {active.length} aloft · {landed.length} landed{silent.length ? ` · ${silent.length} silent` : ""}
          </span>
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
              onPreview={(r, keepView) => {
                if (!keepView) setScrubT(null);
                setPreview(r);
                if (r && !keepView) setShowSpaghetti(true); // show the alternative trajectories with the prediction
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
          zone={zoneDraft}
          setZone={setZoneDraft}
          zoneFile={zoneFile}
          setZoneFile={setZoneFile}
          zoneDrawing={zoneDrawing}
          setZoneDrawing={setZoneDrawing}
          pois={poiDraft}
          setPois={setPoiDraft}
          poiPlacing={poiPlacing}
          setPoiPlacing={setPoiPlacing}
          windOn={windOn && !globe}
          setWindOn={globe ? undefined : toggleWind}
        />
      )}

      {multiMode && (
        <MultiPlanner
          ids={multiSel}
          details={multiDetails}
          now={now}
          t={multiT}
          setT={setMultiT}
          units={units}
          onRemove={toggleMulti}
          onClear={() => {
            setMultiSel([]);
            setMultiT(null);
          }}
          onClose={() => setMulti(false)}
          modelPrecip={modelPrecip}
          setModelPrecip={setModelPrecip}
          modelCloud={modelCloud}
          setModelCloud={setModelCloud}
          precipInfo={precipInfo}
          globe={globe}
        />
      )}

      {menuOpen && <div className="scrim" onClick={() => setMenuOpen(false)} />}
      <MenuDrawer
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        fleet={fleet}
        onSelect={(id) => {
          setMenuOpen(false);
          pick(id);
        }}
        onDeleteBalloon={deleteBalloon}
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
