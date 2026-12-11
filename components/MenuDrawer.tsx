"use client";

import { useCallback, useEffect, useState } from "react";
import type { FleetResponse } from "@/lib/ui/types";
import { fmtAlt, fmtRate, isSilent, STATUS_COLOR, type Units } from "@/lib/ui/format";

export type MapStyle = "dark" | "hybrid";
export interface Site {
  id: string;
  name: string;
  lat: number;
  lon: number;
}

type Section = "fleet" | "map" | "sites" | "data" | "settings";

interface Props {
  open: boolean;
  onClose: () => void;
  fleet: FleetResponse | null;
  onSelect: (id: string) => void;
  /** Operators: delete a balloon for good; resolves to an error message, or null when done. */
  onDeleteBalloon: (id: string) => Promise<string | null>;
  onNewLaunch: () => void;
  units: Units;
  setUnits: (u: Units) => void;
  token: string;
  setToken: (t: string) => void;
  tokenStatus: "none" | "checking" | "ok" | "bad";
  forgetToken: () => void;
  mapStyle: MapStyle;
  setMapStyle: (s: MapStyle) => void;
  radar: boolean;
  setRadar: (v: boolean) => void;
  clouds: boolean;
  setClouds: (v: boolean) => void;
  sites: Site[];
  reloadSites: () => Promise<void>;
  pickPoint: [number, number] | null;
  showAllTracks: boolean;
  setShowAllTracks: (v: boolean) => void;
  showLanded: boolean;
  setShowLanded: (v: boolean) => void;
}

/** Everything that isn't flight-critical lives here, out of the way of the map. */
export default function MenuDrawer(p: Props) {
  const [picked, setSection] = useState<Section>("fleet");
  if (!p.open) return null;
  const unlocked = p.tokenStatus === "ok"; // launches and launch sites need a verified command code
  const section = picked === "sites" && !unlocked ? "fleet" : picked;
  const items: [Section, string][] = [
    ["fleet", "Fleet"],
    ["map", "Map layers"],
    ...(unlocked ? ([["sites", "Launch sites"]] as [Section, string][]) : []),
    ["data", "Data & KML"],
    ["settings", "Settings"],
  ];
  return (
    <div className="drawer" onClick={(e) => e.stopPropagation()}>
      <div className="drawer-nav">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
          <span className="callsign" style={{ fontSize: 18 }}>HAB OPS</span>
          <button className="btn ghost" onClick={p.onClose} aria-label="Close menu">x</button>
        </div>
        {items.map(([k, label]) => (
          <button key={k} className={`nav-item${section === k ? " on" : ""}`} onClick={() => setSection(k)}>
            {label}
          </button>
        ))}
        {unlocked && (
          <>
            <div className="sep" />
            <button className="btn primary" style={{ width: "100%" }} onClick={p.onNewLaunch}>+ NEW LAUNCH</button>
          </>
        )}
      </div>
      <div className="drawer-body">
        {section === "fleet" && <Fleet {...p} />}
        {section === "map" && <MapLayers {...p} />}
        {section === "sites" && unlocked && <Sites {...p} />}
        {section === "data" && <Data />}
        {section === "settings" && <Settings {...p} />}
      </div>
    </div>
  );
}

function Fleet({ fleet, onSelect, units, tokenStatus, onDeleteBalloon }: Props) {
  const now = fleet?.now ?? Date.now();
  const canDelete = tokenStatus === "ok";
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const del = async (id: string) => {
    setBusy(true);
    setMsg(null);
    const e = await onDeleteBalloon(id);
    setBusy(false);
    setConfirm(null);
    setMsg(e ? { ok: false, text: `${id}: ${e}` } : { ok: true, text: `Deleted ${id}` });
  };
  const active = fleet?.balloons.filter((b) => b.status !== "landed" && !isSilent(b, now)) ?? [];
  const silent = fleet?.balloons.filter((b) => isSilent(b, now)) ?? [];
  const landed = fleet?.balloons.filter((b) => b.status === "landed") ?? [];
  return (
    <div>
      <div className="k" style={{ marginBottom: 8 }}>
        {active.length} aloft · {landed.length} landed (shown 10 days){silent.length ? ` · ${silent.length} silent 6 h+ (off the map until heard from)` : ""}
      </div>
      {!fleet && <div className="k">Loading…</div>}
      {fleet && fleet.balloons.length === 0 && <div style={{ color: "var(--dim)" }}>No balloons yet.</div>}
      {msg && <div className={msg.ok ? "ok" : "err"} style={{ marginBottom: 6 }}>{msg.text}</div>}
      {[...active, ...silent, ...landed].map((b) => (
        <div key={b.id}>
        <div style={{ display: "flex", alignItems: "stretch", gap: 4 }}>
        <button className="list-item" style={{ flex: 1, borderLeftColor: STATUS_COLOR[b.status] ?? "var(--line2)" }} onClick={() => onSelect(b.id)}>
          <div style={{ display: "flex", justifyContent: "space-between" }}>
            <span style={{ color: "var(--hi)" }}>{b.id}</span>
            <span className="k">{isSilent(b, now) ? `silent ${Math.floor((now - b.packetAt!) / 3600_000)} h` : b.presumed ? "landed (presumed)" : b.status}</span>
          </div>
          <div className="k" style={{ textTransform: "none" }}>
            {fmtAlt(b.alt, units)} · {fmtRate(b.vz, units)} · ballast {(b.ballast * 1000).toFixed(0)} g
          </div>
        </button>
        {canDelete && (
          <button className="btn ghost" title={`Delete ${b.id}`} aria-label={`Delete ${b.id}`} style={{ alignSelf: "center" }} onClick={() => setConfirm(confirm === b.id ? null : b.id)}>✕</button>
        )}
        </div>
        {canDelete && confirm === b.id && (
          <div style={{ border: "1px solid var(--red)", padding: 8, margin: "2px 0 8px" }}>
            <div className="k" style={{ textTransform: "none", marginBottom: 6 }}>
              Delete {b.id} for good? Its track, forecast and commands are removed and can&apos;t be recovered.
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <button className="btn" style={{ color: "var(--red)", borderColor: "var(--red)" }} disabled={busy} onClick={() => del(b.id)}>{busy ? "DELETING…" : `DELETE ${b.id}`}</button>
              <button className="btn ghost" disabled={busy} onClick={() => setConfirm(null)}>CANCEL</button>
            </div>
          </div>
        )}
        </div>
      ))}
    </div>
  );
}

function MapLayers({ mapStyle, setMapStyle, radar, setRadar, clouds, setClouds }: Props) {
  return (
    <div>
      <div className="k" style={{ marginBottom: 6 }}>Basemap</div>
      <label className="opt"><input type="radio" checked={mapStyle === "dark"} onChange={() => setMapStyle("dark")} /> Dark gray (Esri)</label>
      <label className="opt"><input type="radio" checked={mapStyle === "hybrid"} onChange={() => setMapStyle("hybrid")} /> Satellite (Esri World Imagery + subtle labels)</label>
      <div className="sep" />
      <div className="k" style={{ marginBottom: 6 }}>Weather overlays</div>
      <label className="opt"><input type="checkbox" checked={radar} onChange={(e) => setRadar(e.target.checked)} /> Radar · RainViewer (latest frame, refreshes every 5 min)</label>
      <label className="opt"><input type="checkbox" checked={clouds} onChange={(e) => setClouds(e.target.checked)} /> Satellite clouds · infrared (GOES-East/West, Himawari, Meteosat)</label>
      <div className="k" style={{ marginTop: 10, textTransform: "none", lineHeight: 1.5 }}>
        Balloons react to precipitation and icing from GFS forecasts and RainViewer&apos;s live radar whether or not these layers are shown.
      </div>
    </div>
  );
}

function Sites({ sites, reloadSites, token, pickPoint }: Props) {
  const [name, setName] = useState("");
  const [lat, setLat] = useState("");
  const [lon, setLon] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    if (pickPoint) {
      setLat(String(pickPoint[0]));
      setLon(String(pickPoint[1]));
    }
  }, [pickPoint]);
  const save = async () => {
    setMsg(null);
    const r = await fetch("/api/sites", {
      method: "POST",
      headers: { "content-type": "application/json", "x-ops-token": token },
      body: JSON.stringify({ name, lat: Number(lat), lon: Number(lon) }),
    });
    const j = await r.json();
    if (!r.ok) return setMsg({ ok: false, text: j.error ?? "failed" });
    setMsg({ ok: true, text: `Saved ${j.name}` });
    setName("");
    await reloadSites();
  };
  const del = async (id: string) => {
    const r = await fetch(`/api/sites?id=${encodeURIComponent(id)}`, { method: "DELETE", headers: { "x-ops-token": token } });
    if (!r.ok) setMsg({ ok: false, text: (await r.json()).error ?? "failed" });
    await reloadSites();
  };
  return (
    <div>
      <div className="k" style={{ marginBottom: 6 }}>Saved sites · {sites.length}</div>
      {sites.length === 0 && <div className="k" style={{ textTransform: "none", marginBottom: 8 }}>None saved yet.</div>}
      {sites.map((s) => (
        <div className="row" key={s.id}>
          <span>{s.name} <span className="k">{s.lat.toFixed(3)}, {s.lon.toFixed(3)}</span></span>
          <button className="btn ghost" onClick={() => del(s.id)}>delete</button>
        </div>
      ))}
      <div className="sep" />
      <div className="k" style={{ marginBottom: 6, textTransform: "none" }}>Add a site (or click the map in launch mode to fill lat/lon)</div>
      <div className="field" style={{ marginBottom: 6 }}>
        <span className="k">Name</span>
        <input className="in" value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="grid2" style={{ marginBottom: 8 }}>
        <div className="field"><span className="k">Lat</span><input className="in" value={lat} onChange={(e) => setLat(e.target.value)} /></div>
        <div className="field"><span className="k">Lon</span><input className="in" value={lon} onChange={(e) => setLon(e.target.value)} /></div>
      </div>
      <button className="btn primary" onClick={save}>SAVE SITE</button>
      {msg && <div className={msg.ok ? "ok" : "err"}>{msg.text}</div>}
    </div>
  );
}

function Data() {
  const [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(window.location.origin), []);
  const link = `${origin}/api/kml/live`;
  const copy = useCallback(() => navigator.clipboard?.writeText(link), [link]);
  return (
    <div>
      <div className="k" style={{ marginBottom: 6 }}>Live KML network link</div>
      <div style={{ color: "var(--dim)", lineHeight: 1.5, marginBottom: 8 }}>
        Open in Google Earth: every balloon&apos;s position, flown path and forecast (HRRR→ECMWF·GFS·ICON), refreshed each minute.
      </div>
      <div style={{ display: "flex", gap: 6, marginBottom: 6 }}>
        <a className="btn primary" href="/api/kml/live" download="hab-fleet-live.kml" style={{ textDecoration: "none" }}>DOWNLOAD NETWORK LINK</a>
        <button className="btn" onClick={copy}>COPY URL</button>
      </div>
      <code style={{ color: "var(--dim)", fontSize: 10, wordBreak: "break-all" }}>{link}</code>
      <div className="sep" />
      <div className="k" style={{ marginBottom: 6 }}>Snapshot</div>
      <a className="btn" href="/api/kml/fleet" download="hab-fleet.kml" style={{ textDecoration: "none" }}>DOWNLOAD FLEET KML (NOW)</a>
      <div className="k" style={{ marginTop: 10, textTransform: "none" }}>Per-flight KML: open a balloon → Mission control (after landing) or the Soundings tab.</div>
    </div>
  );
}

function Settings({ units, setUnits, token, setToken, tokenStatus, forgetToken, showAllTracks, setShowAllTracks, showLanded, setShowLanded }: Props) {
  return (
    <div>
      <div className="k" style={{ marginBottom: 6 }}>Units</div>
      <label className="opt"><input type="radio" checked={units === "imperial"} onChange={() => setUnits("imperial")} /> Feet / knots</label>
      <label className="opt"><input type="radio" checked={units === "metric"} onChange={() => setUnits("metric")} /> Metres / m·s⁻¹</label>
      <div className="k" style={{ margin: "4px 0 0", textTransform: "none" }}>Temperature, wind and pressure readouts also switch units when you click them.</div>
      <div className="sep" />
      <div className="k" style={{ marginBottom: 6 }}>Map</div>
      <label className="opt"><input type="checkbox" checked={showAllTracks} onChange={(e) => setShowAllTracks(e.target.checked)} /> Show every balloon&apos;s track at once</label>
      <label className="opt"><input type="checkbox" checked={showLanded} onChange={(e) => setShowLanded(e.target.checked)} /> Show landed balloons (track only when selected)</label>
      <div className="sep" />
      <div className="field">
        <span className="k">Command code (ops token)</span>
        <input className="in" type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="Unlocks the Command tab, launches, plan edits and sites" autoComplete="off" />
      </div>
      <div className="k" style={{ marginTop: 6, textTransform: "none", color: tokenStatus === "ok" ? "var(--green)" : tokenStatus === "bad" ? "var(--red)" : undefined }}>
        {tokenStatus === "ok" && "Verified · command access unlocked. Saved on this device for future sessions."}
        {tokenStatus === "bad" && "Not recognised. Command controls stay hidden."}
        {tokenStatus === "checking" && "Checking…"}
        {tokenStatus === "none" && "Without the code the fleet is view-only."}
      </div>
      {tokenStatus === "ok" && (
        <button className="btn ghost" style={{ marginTop: 6 }} onClick={forgetToken}>
          Forget code on this device
        </button>
      )}
    </div>
  );
}
