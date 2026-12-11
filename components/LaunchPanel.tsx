"use client";

import { useEffect, useRef, useState } from "react";
import { altUnit, fmtAlt, fromUserAlt, type Units } from "@/lib/ui/format";
import type { BalloonRecord } from "@/lib/store/types";
import type { Site } from "./MenuDrawer";

type Profile = "standard" | "strat" | "radiosonde" | "radiosonde100";

/** The radiosonde kits: balloon and payload masses (g), default and allowed neck lift (g), and the vehicle text. */
const SONDES = {
  radiosonde: {
    balloon: 600,
    payload: 115,
    payloadText: "sonde 84 g − unwinder 31 g",
    neck: 810,
    neckMin: 300,
    neckMax: 2500,
    about:
      "Vehicle · Kaymont 600 g latex balloon (bursts at 6.02 m diameter, ~114 m³) · RS41-SGP sonde 84 g on a 31 g unwinder with 50 m of line. No ballast, no valve, no parachute: it climbs until the balloon bursts, then falls fast with the shredded latex. Telemetry every second.",
  },
  radiosonde100: {
    balloon: 100,
    payload: 83,
    payloadText: "payload 83 g",
    neck: 353,
    neckMin: 150,
    neckMax: 1000,
    about:
      "Vehicle · Kaymont 100 g latex balloon (bursts at 1.96 m diameter, ~3.9 m³) · 83 g payload. No ballast, no valve, no parachute: it climbs until the balloon bursts (much lower than the 600 g), then falls fast with the shredded latex. Telemetry every second.",
  },
} as const;

interface Props {
  point: [number, number] | null;
  setPoint: (p: [number, number]) => void;
  token: string;
  setToken: (t: string) => void;
  units: Units;
  sites: Site[];
  reloadSites: () => Promise<void>;
  onClose: () => void;
  onLaunched: (id: string) => void;
  preview: BalloonRecord | null;
  onPreview: (rec: BalloonRecord | null, keepView?: boolean) => void; // keepView: same prediction, more detail (suggestions)
  plannerOpen: boolean;
  setPlannerOpen: (v: boolean) => void;
  soundings: "auto" | "0" | "1" | "2"; // shared with the planner, which can change it on the prediction
  setSoundings: (v: "auto" | "0" | "1" | "2") => void;
  canCommand: boolean;
}

export default function LaunchPanel(props: Props) {
  const { point, setPoint, token, setToken, units, sites, reloadSites, onClose, onLaunched, preview, onPreview, plannerOpen, setPlannerOpen, soundings, setSoundings, canCommand } = props;
  // Launch time in UTC: a date and a 24 h HH:MM, both blank = now.
  const [launchDate, setLaunchDate] = useState("");
  const [launchTime, setLaunchTime] = useState("");
  const timeOk = /^([01]?\d|2[0-3]):?([0-5]\d)$/.exec(launchTime.trim());
  const launchAt = launchDate && timeOk ? `${launchDate}T${timeOk[1].padStart(2, "0")}:${timeOk[2]}` : "";
  const setLaunchAt = (v: string) => {
    setLaunchDate(v.slice(0, 10));
    setLaunchTime(v.slice(11, 16));
  };
  const atMs = launchAt ? Date.parse(`${launchAt}:00Z`) : null;
  const scheduling = atMs != null && Number.isFinite(atMs) && atMs > Date.now() + 60_000;
  const [schedule, setSchedule] = useState<ScheduleList | null>(null);
  const [okMsg, setOkMsg] = useState<string | null>(null);
  const [utcNow, setUtcNow] = useState(0);
  const loadSchedule = async () => {
    try {
      const r = await fetch("/api/launch/schedule", { cache: "no-store" });
      if (r.ok) setSchedule(await r.json());
    } catch {
      /* shown again on the next refresh */
    }
  };
  useEffect(() => {
    setUtcNow(Date.now());
    loadSchedule();
    const id = setInterval(() => setUtcNow(Date.now()), 15_000);
    const id2 = setInterval(loadSchedule, 60_000);
    return () => {
      clearInterval(id);
      clearInterval(id2);
    };
  }, []);
  const [horizonH, setHorizonH] = useState("72");
  const [predicting, setPredicting] = useState(false);
  // Free-text lat/lon (so "-" or "35." can be typed); synced when the point changes from the map or a site.
  const [latText, setLatText] = useState("");
  const [lonText, setLonText] = useState("");
  useEffect(() => {
    if (point && Number(latText) !== point[0]) setLatText(String(point[0]));
    if (point && Number(lonText) !== point[1]) setLonText(String(point[1]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [point]);
  const editLatLon = (la: string, lo: string) => {
    setLatText(la);
    setLonText(lo);
    const a = Number(la);
    const b = Number(lo);
    if (la.trim() && lo.trim() && Number.isFinite(a) && Number.isFinite(b) && Math.abs(a) <= 85 && Math.abs(b) <= 180) setPoint([a, b]);
  };
  const [site, setSite] = useState("");
  const [freeLift, setFreeLift] = useState("25");
  const [ballast, setBallast] = useState("4.0");
  const [profile, setProfile] = useState<Profile>("standard");
  const sondeKit = profile === "radiosonde" || profile === "radiosonde100" ? SONDES[profile] : null;
  const sonde = !!sondeKit;
  const pickProfile = (v: Profile) => {
    setProfile(v);
    setBallast(v === "strat" ? "5.0" : v === "radiosonde" || v === "radiosonde100" ? "0" : "4.0");
    // Radiosondes: neck lift in grams.
    setFreeLift(v === "radiosonde" || v === "radiosonde100" ? String(SONDES[v].neck) : "25");
  };
  const [saveName, setSaveName] = useState("");
  const [saved, setSaved] = useState<string | null>(null);
  const [payload, setPayload] = useState("1.3");
  const [gas, setGas] = useState<"He" | "H2">("He");
  const [hold, setHold] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const pickSite = (name: string) => {
    const s = sites.find((x) => x.name === name);
    setSite(name);
    if (s) setPoint([s.lat, s.lon]);
  };

  async function saveSite() {
    setErr(null);
    setSaved(null);
    if (!point) return setErr("Pick a point on the map first.");
    if (!saveName.trim()) return setErr("Give the site a name.");
    const r = await fetch("/api/sites", {
      method: "POST",
      headers: { "content-type": "application/json", "x-ops-token": token },
      body: JSON.stringify({ name: saveName.trim(), lat: point[0], lon: point[1] }),
    });
    const j = await r.json();
    if (!r.ok) return setErr(j.error ?? "could not save site");
    await reloadSites();
    setSite(j.name);
    setSaveName("");
    setSaved(`Saved ${j.name}`);
  }

  /** The launch request body from the form, or an error message. */
  function body(): Record<string, unknown> | string {
    if (!point) return "Pick a site or click the map first.";
    const fl = Number(freeLift);
    const bl = Number(ballast);
    const pl = Number(payload);
    if (sondeKit && !(fl >= sondeKit.neckMin && fl <= sondeKit.neckMax)) return `Neck lift must be ${sondeKit.neckMin.toLocaleString()}–${sondeKit.neckMax.toLocaleString()} g.`;
    if (!sonde && !(fl >= 5 && fl <= 100)) return "Free lift must be 5–100%.";
    if (!sonde && !(bl >= 0 && bl <= 20)) return "Ballast must be 0–20 kg.";
    if (!sonde && !(pl >= 0.2 && pl <= 10)) return "Payload must be 0.2–10 kg.";
    const holdM = hold.trim() ? fromUserAlt(Number(hold), units) : undefined;
    return {
      lat: point[0],
      lon: point[1],
      site: site || undefined,
      // Radiosonde: neck lift (g) → free lift as a fraction of balloon + payload.
      freeLift: sondeKit ? (fl - sondeKit.payload) / (sondeKit.balloon + sondeKit.payload) : fl / 100,
      ballast: bl,
      payloadMass: pl,
      gas,
      holdAltitude: sonde ? undefined : holdM,
      soundings: soundings === "auto" ? null : Number(soundings),
      profile,
    };
  }

  /** The preview request body for the form as it stands, or an error message. */
  function previewBody(): Record<string, unknown> | string {
    const b = body();
    if (typeof b === "string") return b;
    if ((launchDate || launchTime) && atMs == null) return "Launch time: a UTC date and a 24 h time like 14:30, or clear both for now.";
    const at = atMs ?? undefined;
    if (at !== undefined && !(at >= Date.now() - 5 * 60_000 && at <= Date.now() + 72 * 3600_000)) return "Forecasts reach 72 h ahead: predictions need a launch time within the next 72 h (UTC). It can still be scheduled.";
    const h = Number(horizonH);
    if (!(h >= 6 && h <= 120)) return "Prediction length must be 6–120 h.";
    return { ...b, launchAt: at, horizonH: h };
  }
  const postPreview = async (b: Record<string, unknown>, suggestions: boolean) => {
    const r = await fetch("/api/launch/preview", {
      method: "POST",
      headers: { "content-type": "application/json", "x-ops-token": token },
      body: JSON.stringify({ ...b, suggestions }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error ?? `prediction failed (${r.status})`);
    if (!j.prediction?.path?.length) throw new Error("No forecast winds yet for this site; try again in a minute.");
    return j as BalloonRecord;
  };
  // The forecast track is worked out ahead, in the background, whenever the form changes (and the server's
  // wind and terrain caches warm up with it), so PREDICT usually shows it at once. Launch "now" re-runs
  // after a few minutes so the track doesn't go stale.
  const ahead = useRef<{ key: string; at: number; p: Promise<BalloonRecord> } | null>(null);
  const latestKey = useRef("");
  const [suggesting, setSuggesting] = useState(false);
  const trackFor = (b: Record<string, unknown>) => {
    const key = JSON.stringify(b);
    const a = ahead.current;
    if (a && a.key === key && Date.now() - a.at < 5 * 60_000) return a.p;
    const p = postPreview(b, false);
    ahead.current = { key, at: Date.now(), p };
    p.catch(() => {
      if (ahead.current?.p === p) ahead.current = null; // failed: not reused
    });
    return p;
  };
  const formKey = JSON.stringify(typeof previewBody() === "string" ? null : previewBody());
  useEffect(() => {
    if (!canCommand || formKey === "null") return;
    const id = setTimeout(() => {
      const b = previewBody();
      if (typeof b !== "string") trackFor(b).catch(() => {});
    }, 900);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formKey, canCommand]);

  async function predict() {
    setErr(null);
    const b = previewBody();
    if (typeof b === "string") return setErr(b);
    const key = JSON.stringify(b);
    latestKey.current = key;
    setPredicting(true);
    try {
      const rec = await trackFor(b);
      if (latestKey.current !== key) return;
      onPreview(rec);
      setPlannerOpen(true);
    } catch (e) {
      setErr((e as Error).message);
      return;
    } finally {
      setPredicting(false);
    }
    // Then the suggested flights (the slow part), added to the same prediction when they're ready.
    setSuggesting(true);
    try {
      const full = await postPreview(b, true);
      if (latestKey.current === key) onPreview(full, true);
    } catch (e) {
      if (latestKey.current === key) setErr(`Suggested flights: ${(e as Error).message}`);
    } finally {
      if (latestKey.current === key) setSuggesting(false);
    }
  }

  // Changing soundings per day (here or in the planner) re-runs an open prediction.
  const lastSoundings = useRef(soundings);
  useEffect(() => {
    if (lastSoundings.current === soundings) return;
    lastSoundings.current = soundings;
    if (preview && !predicting) predict();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [soundings]);

  async function go() {
    setErr(null);
    setOkMsg(null);
    const b = body();
    if (typeof b === "string") return setErr(b);
    if ((launchDate || launchTime) && atMs == null) return setErr("Launch time: a UTC date and a 24 h time like 14:30, or clear both to launch now.");
    if (atMs != null && !scheduling) return setErr("That launch time has passed. Pick a later time (UTC), or clear it to launch now.");
    setBusy(true);
    try {
      if (scheduling) {
        const r = await fetch("/api/launch/schedule", {
          method: "POST",
          headers: { "content-type": "application/json", "x-ops-token": token },
          body: JSON.stringify({ ...b, launchAt: atMs }),
        });
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? `scheduling failed (${r.status})`);
        setOkMsg(`Scheduled ${utc(j.at)} from ${(b.site as string) || "this point"}. It launches on its own at that minute.`);
        await loadSchedule();
        return;
      }
      const r = await fetch("/api/launch", {
        method: "POST",
        headers: { "content-type": "application/json", "x-ops-token": token },
        body: JSON.stringify(b),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? `launch failed (${r.status})`);
      onLaunched(j.id);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="side-scroll">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span className="callsign" style={{ fontSize: 20 }}>NEW LAUNCH</span>
        <button className="btn ghost" onClick={onClose} aria-label="Close">x</button>
      </div>
      <div className="k" style={{ margin: "4px 0 12px", textTransform: "none" }}>
        Pick a saved site or click the map, and a launch time in UTC (blank = now). Predict to see the forecast track for that time (HRRR, then ECMWF) and the trajectories you could take. LAUNCH NOW releases the balloon at once; with a launch time set it is scheduled and releases itself at that minute. It takes over autonomously at float.
      </div>

      <div className="field" style={{ marginBottom: 8 }}>
        <span className="k">Site</span>
        <select className="in" value={site} onChange={(e) => pickSite(e.target.value)}>
          <option value="">{sites.length ? "Custom (click map)" : "No saved sites — click the map"}</option>
          {sites.map((s) => (
            <option key={s.id} value={s.name}>{s.name}</option>
          ))}
        </select>
      </div>
      <div className="grid2" style={{ marginBottom: 8 }}>
        <div className="field">
          <span className="k">Lat</span>
          <input className="in" value={latText} onChange={(e) => editLatLon(e.target.value, lonText)} />
        </div>
        <div className="field">
          <span className="k">Lon</span>
          <input className="in" value={lonText} onChange={(e) => editLatLon(latText, e.target.value)} />
        </div>
      </div>

      {point && !sites.some((x) => x.name === site) && (
        <div style={{ display: "flex", gap: 4, marginBottom: 8 }}>
          <input className="in" placeholder="Save this point as…" value={saveName} onChange={(e) => setSaveName(e.target.value)} />
          <button className="btn" onClick={saveSite}>SAVE SITE</button>
        </div>
      )}
      {saved && <div className="ok" style={{ marginBottom: 6 }}>{saved}</div>}

      <div className="sep" />
      <div className="field" style={{ marginBottom: 8 }}>
        <span className="k">Flight profile</span>
        <select className="in" value={profile} onChange={(e) => pickProfile(e.target.value as typeof profile)}>
          <option value="standard">Standard · 50 m³ envelope, floats ~16 km, soundings down toward the safe floor</option>
          <option value="strat">Stratospheric · 130 m³ envelope, autonomous flight kept within 9–24 km</option>
          <option value="radiosonde">Traditional radiosonde · Kaymont 600 g latex + Vaisala RS41-SGP, no control</option>
          <option value="radiosonde100">Small radiosonde · Kaymont 100 g latex + 83 g payload, no control</option>
        </select>
      </div>
      <div className="k" style={{ marginBottom: 6, textTransform: "none" }}>
        {sondeKit
          ? sondeKit.about
          : profile === "strat"
          ? "Vehicle · 130 m³ envelope (4.0 kg), floats ~20–22 km. Sounding dips stay above 11.5 km; cruise stays below 22.5 km."
          : "Vehicle · 50 m³ envelope with 5% pressure margin (2.2 kg)"}
      </div>
      <div className="grid2" style={{ marginBottom: 8 }}>
        <div className="field">
          <span className="k">{sonde ? "Neck lift g" : "Free lift %"}</span>
          <input className="in" value={freeLift} onChange={(e) => setFreeLift(e.target.value)} />
        </div>
        {!sonde && <div className="field">
          <span className="k">Ballast kg</span>
          <input className="in" value={ballast} onChange={(e) => setBallast(e.target.value)} />
        </div>}
        {!sonde && <div className="field">
          <span className="k">Payload kg</span>
          <input className="in" value={payload} onChange={(e) => setPayload(e.target.value)} />
        </div>}
        <div className="field">
          <span className="k">Lift gas</span>
          <select className="in" value={gas} onChange={(e) => setGas(e.target.value as "He" | "H2")}>
            <option value="He">Helium</option>
            <option value="H2">Hydrogen</option>
          </select>
        </div>
      </div>
      {sonde && (
        <div className="k" style={{ marginBottom: 8, textTransform: "none" }}>
          Neck lift {Math.round(Number(freeLift) || 0)} g − {sondeKit!.payloadText} = free lift {Math.round((Number(freeLift) || 0) - sondeKit!.payload)} g
        </div>
      )}
      {!sonde && <div className="field" style={{ marginBottom: 8 }}>
        <span className="k">Autonomous soundings per day</span>
        <select className="in" value={soundings} onChange={(e) => setSoundings(e.target.value as typeof soundings)}>
          <option value="auto">Automatic (2 while ballast ≥80%, 1 to 35%, then none)</option>
          <option value="2">2 · 00Z and 12Z</option>
          <option value="1">1 · whichever is nearest local dawn</option>
          <option value="0">None</option>
        </select>
      </div>}
      {!sonde && <div className="field" style={{ marginBottom: 12 }}>
        <span className="k">Hold altitude after ascent ({altUnit(units)}, optional — disables autonomy)</span>
        <input className="in" placeholder={units === "imperial" ? "49000" : "15000"} value={hold} onChange={(e) => setHold(e.target.value)} />
      </div>}

      <div className="sep" />
      <div className="k" style={{ marginBottom: 6 }}>Launch time · UTC{utcNow ? ` · now ${utc(utcNow)}` : ""}</div>
      <div className="grid2" style={{ marginBottom: 4 }}>
        <div className="field">
          <span className="k">Date (UTC)</span>
          <input className="in" type="date" value={launchDate} min={utcNow ? isoMin(utcNow).slice(0, 10) : undefined} onChange={(e) => setLaunchDate(e.target.value)} />
        </div>
        <div className="field">
          <span className="k">Time (UTC, 24 h)</span>
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <input className="in" placeholder="14:30" inputMode="numeric" value={launchTime} onChange={(e) => setLaunchTime(e.target.value)} />
            <span>Z</span>
          </div>
        </div>
      </div>
      <div style={{ display: "flex", gap: 4, marginBottom: 8, flexWrap: "wrap" }}>
        <button className={`btn ${launchAt || launchDate || launchTime ? "ghost" : ""}`} onClick={() => setLaunchAt("")}>now</button>
        {[1, 3, 6].map((h) => (
          <button key={h} className="btn ghost" onClick={() => setLaunchAt(isoMin(Math.ceil((Date.now() + h * 3600_000) / 3600_000) * 3600_000))}>+{h} h</button>
        ))}
        <button className="btn ghost" onClick={() => setLaunchAt(isoMin(Math.ceil((Date.now() + 60_000) / 43_200_000) * 43_200_000))}>next {new Date(Math.ceil((Date.now() + 60_000) / 43_200_000) * 43_200_000).getUTCHours() ? "12Z" : "00Z"}</button>
        <span className="k" style={{ alignSelf: "center", textTransform: "none" }}>{atMs ? `${utc(atMs)} · ${until(atMs - Date.now())}` : "launches now"}</span>
      </div>
      <div className="grid2" style={{ marginBottom: 8 }}>
        <div className="field">
          <span className="k">Predict for (h)</span>
          <input className="in" value={horizonH} onChange={(e) => setHorizonH(e.target.value)} />
        </div>
      </div>
      <button className="btn" style={{ width: "100%", marginBottom: 6 }} disabled={predicting} onClick={predict}>
        {predicting ? "PREDICTING…" : preview ? "RE-RUN PREDICTION" : atMs ? `PREDICT FOR ${utc(atMs)}` : "PREDICT FLIGHT"}
      </button>
      {preview?.prediction && <PreviewSummary rec={preview} units={units} plannerOpen={plannerOpen} setPlannerOpen={setPlannerOpen} suggesting={suggesting} onClear={() => { latestKey.current = ""; setSuggesting(false); onPreview(null); }} />}

      {canCommand ? (
        <div className="k" style={{ margin: "12px 0", textTransform: "none", color: "var(--green)" }}>Command code verified on this device.</div>
      ) : (
        <div className="field" style={{ margin: "12px 0" }}>
          <span className="k">Command code (or save it in Menu › Settings)</span>
          <input className="in" type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="Required to predict and launch" autoComplete="off" />
        </div>
      )}

      <button className="btn primary" style={{ width: "100%", padding: 9 }} disabled={busy} onClick={go}>
        {busy ? (scheduling ? "SCHEDULING…" : "LAUNCHING…") : scheduling ? `SCHEDULE LAUNCH · ${utc(atMs!)}` : "LAUNCH NOW"}
      </button>
      {err && <div className="err">{err}</div>}
      {okMsg && <div className="ok">{okMsg}</div>}
      <ScheduledLaunches list={schedule} now={utcNow} token={token} reload={loadSchedule} onError={setErr} />
    </div>
  );
}

/** "12-09 14:30Z": UTC, minute resolution. */
const utc = (t: number) => new Date(t).toISOString().slice(5, 16).replace("T", " ") + "Z";
/** datetime-local value for a UTC time. */
const isoMin = (t: number) => new Date(t).toISOString().slice(0, 16);
const until = (ms: number) => {
  if (ms <= 0) return "due";
  const m = Math.round(ms / 60_000);
  return m < 60 ? `in ${m} min` : m < 48 * 60 ? `in ${Math.floor(m / 60)} h ${m % 60} min` : `in ${Math.round(m / 1440)} d`;
};

interface ScheduleList {
  scheduled: { id: string; at: number; input: { site?: string; lat: number; lon: number; profile?: string }; attempts?: number }[];
  recent: { id: string; at: number; site: string; balloonId?: string; error?: string }[];
}

/** Pending scheduled launches (cancellable) and the latest released ones. */
function ScheduledLaunches({ list, now, token, reload, onError }: { list: ScheduleList | null; now: number; token: string; reload: () => Promise<void>; onError: (e: string | null) => void }) {
  if (!list || (!list.scheduled.length && !list.recent.length)) return null;
  const cancel = async (id: string) => {
    onError(null);
    const r = await fetch(`/api/launch/schedule?id=${encodeURIComponent(id)}`, { method: "DELETE", headers: { "x-ops-token": token } });
    if (!r.ok) onError((await r.json().catch(() => ({}))).error ?? "could not cancel");
    await reload();
  };
  return (
    <>
      <div className="sep" />
      {list.scheduled.length > 0 && <div className="k" style={{ marginBottom: 6 }}>Scheduled launches (UTC)</div>}
      {list.scheduled.map((s) => (
        <div key={s.id} className="box" style={{ marginBottom: 4, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
          <div>
            <div>{utc(s.at)} · {s.input.site || `${s.input.lat.toFixed(2)}, ${s.input.lon.toFixed(2)}`}</div>
            <div className="k" style={{ textTransform: "none" }}>
              {s.input.profile ?? "standard"} · {now ? until(s.at - now) : ""}{s.attempts ? ` · retrying (${s.attempts})` : ""}
            </div>
          </div>
          <button className="btn ghost" onClick={() => cancel(s.id)}>cancel</button>
        </div>
      ))}
      {list.recent.length > 0 && (
        <div className="k" style={{ marginTop: 6, textTransform: "none", lineHeight: 1.6 }}>
          {list.recent.slice(0, 3).map((r) => (
            <div key={r.id}>
              {utc(r.at)} {r.site}: {r.balloonId ? `launched as ${r.balloonId}` : `failed (${r.error})`}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** Key numbers from the pre-launch prediction. */
function PreviewSummary({ rec, units, plannerOpen, setPlannerOpen, suggesting, onClear }: { rec: BalloonRecord; units: Units; plannerOpen: boolean; setPlannerOpen: (v: boolean) => void; suggesting: boolean; onClear: () => void }) {
  const p = rec.prediction!;
  const path = p.path;
  const t0 = rec.state.t;
  // Float: the first point after the climb where the vertical rate drops below 0.3 m/s.
  const floatAt = path.find((q, i) => i > 0 && q[3] > 5000 && Math.abs(q[3] - path[i - 1][3]) / Math.max(1, (q[0] - path[i - 1][0]) / 1000) < 0.3);
  const top = floatAt ? floatAt[3] : path.reduce((m, q) => Math.max(m, q[3]), 0);
  const last = path[path.length - 1];
  const dips = p.suggestions.filter((s) => (s.kind ?? "dips") === "dips").length;
  return (
    <div className="box" style={{ marginBottom: 6, lineHeight: 1.6 }}>
      <div className="k" style={{ textTransform: "none" }}>
        Launch {new Date(t0).toISOString().slice(5, 16).replace("T", " ")}Z · HRRR→ECMWF·GFS·ICON · {p.horizonH} h
      </div>
      <div>Float ≈ {fmtAlt(top, units)}{floatAt ? ` after ${((floatAt[0] - t0) / 3600_000).toFixed(1)} h` : ""}</div>
      <div>End {last[1].toFixed(1)}°, {last[2].toFixed(1)}° at {fmtAlt(last[3], units)}{rec.state.status === "landed" ? " (landed)" : ""}</div>
      <div className="k" style={{ textTransform: "none" }}>{suggesting ? "Working out the suggested flights…" : `${dips} suggested cruise altitudes, with sounding dips or fixed — in the planner and on the map (Suggestions on)`}</div>
      <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
        <button className="btn primary" onClick={() => setPlannerOpen(!plannerOpen)}>{plannerOpen ? "HIDE PLANNER" : "OPEN PLANNER"}</button>
        <button className="btn ghost" onClick={onClear}>clear</button>
      </div>
    </div>
  );
}
