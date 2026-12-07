import { standardAtmosphere, envAt } from "./atmosphere";
import {
  applyCommand,
  DEFAULT_PARAMS,
  derived,
  initialState,
  step,
  type BalloonParams,
  type BalloonState,
  type Command,
} from "./balloon";
import { R_EARTH } from "./constants";
import { solarElevation } from "./solar";
import {
  getStore,
  type BalloonRecord,
  type CommandRecord,
  type Packet,
  type PathPoint,
  type Prediction,
  type TrackPoint,
} from "../store";
import { WindField, sharedField } from "../wind/field";
import { ALL_MODELS, GLOBAL_MODELS, PREDICTION_MODEL } from "../wind/models";
import { fetchElevation, fetchModelRuns, fetchNodes } from "../wind/openmeteo";

const MIN = 60_000;
const DT = 1; // s, truth integration step
const MAX_CATCHUP_MS = 6 * 3600_000;
const PRED_HORIZON_MS = 24 * 3600_000;
const LANDED_RETENTION_MS = 10 * 86400_000;
const SPAGHETTI_ALTS = [8000, 10000, 12000, 14000, 16000, 18000, 20000, 22000];

const SOLAR_PEAK_W = 15;
const LOAD_W = 2.2;

// ---------------------------------------------------------------- terrain

const elevCache = new Map<string, number>();
async function terrain(lat: number, lon: number) {
  const k = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  if (!elevCache.has(k)) elevCache.set(k, await fetchElevation(lat, lon));
  return elevCache.get(k)!;
}

// ---------------------------------------------------------------- packets, power, soundings

function makePacket(rec: BalloonRecord, field: WindField, col: ReturnType<WindField["column"]>): Packet {
  const s = rec.state;
  const d = derived(s, rec.params, col);
  return {
    t: s.t,
    lat: s.lat,
    lon: s.lon,
    alt: s.alt,
    vz: s.vz,
    status: s.status,
    P: d.P,
    T: d.T,
    windU: d.u,
    windV: d.v,
    volume: d.volume,
    fill: d.fill,
    freeLift: d.freeLift,
    ballast: s.ballast,
    ballastDropped: s.ballastDropped,
    ballastPct: s.ballast + s.ballastDropped > 0 ? (100 * s.ballast) / (s.ballast + s.ballastDropped) : 0,
    ballastQueue: s.ballastQueue,
    gasMass: s.gasMass,
    gasT: s.gasT,
    batteryPct: (100 * rec.power.batteryWh) / rec.power.capacityWh,
    solarW: solarPower(s),
    sunElev: d.sunElev,
    models: field.modelsAt(s.lat, s.lon),
    hold: s.hold,
    ventRemaining: s.ventRemaining,
  };
}

function solarPower(s: BalloonState) {
  if (s.status === "landed") return 0;
  const sin = Math.sin(solarElevation(s.lat, s.lon, s.t));
  const clear = Math.min(1, Math.max(0.3, s.alt / 10000)); // clouds below ~10 km
  return Math.max(0, SOLAR_PEAK_W * sin * clear);
}

function updatePower(rec: BalloonRecord, seconds: number) {
  const net = solarPower(rec.state) - (rec.state.status === "landed" ? 0.3 : LOAD_W);
  rec.power.batteryWh = Math.min(rec.power.capacityWh, Math.max(0, rec.power.batteryWh + (net * seconds) / 3600));
}

function recordSounding(rec: BalloonRecord, col: ReturnType<WindField["column"]>) {
  const s = rec.state;
  const kind = s.vz > 1 ? "ascent" : s.vz < -1 ? "descent" : null;
  if (!kind) return;
  let cur = rec.soundings[rec.soundings.length - 1];
  if (!cur || cur.kind !== kind || s.t - (cur.samples.length ? cur.start : 0) > 12 * 3600_000) {
    cur = { kind, start: s.t, samples: [] };
    rec.soundings.push(cur);
    if (rec.soundings.length > 4) rec.soundings.shift();
  }
  const e = envAt(col, s.alt);
  if (cur.samples.length < 3000) {
    cur.samples.push([Math.round(s.alt), +e.T.toFixed(2), +e.u.toFixed(2), +e.v.toFixed(2), Math.round(e.P)]);
  }
}

// ---------------------------------------------------------------- truth simulation

function deliverDue(rec: BalloonRecord, cmds: CommandRecord[], at: number) {
  for (const c of cmds) {
    if (c.balloonId === rec.id && c.status === "queued" && c.deliverAt <= at) {
      if (rec.state.status !== "landed") applyCommand(rec.state, c.command);
      c.status = rec.state.status === "landed" ? "cancelled" : "executed";
      c.executedAt = at;
    }
  }
}

/** Advance one balloon to `target` (ms) on the multi-model median wind field. */
async function advanceBalloon(rec: BalloonRecord, target: number, field: WindField, cmds: CommandRecord[], deadline: number) {
  const track: TrackPoint[] = [];
  const s = rec.state;
  if (target - s.t > MAX_CATCHUP_MS) {
    // Too far behind (e.g. scheduler was off): fly the most recent 6 h only.
    s.t = target - MAX_CATCHUP_MS;
  }
  let col = null as ReturnType<WindField["column"]>;
  while (s.t < target && Date.now() < deadline) {
    const chunkEnd = Math.min(target, Math.floor(s.t / MIN) * MIN + MIN);
    try {
      await field.ensure(field.keysFor("truth", s.lat, s.lon), s.t);
    } catch (e) {
      console.error(`wind fetch failed for ${rec.id}:`, (e as Error).message);
    }
    col = field.column("truth", s.lat, s.lon, (s.t + chunkEnd) / 2, "median");

    deliverDue(rec, cmds, s.t);

    if ((s.status === "descending" || s.status === "terminated") && s.alt < s.ground + 4000) {
      s.ground = await terrain(s.lat, s.lon);
    }

    const seconds = (chunkEnd - s.t) / 1000;
    const n = Math.max(1, Math.round(seconds / DT));
    for (let i = 0; i < n; i++) step(s, rec.params, col, seconds / n);
    s.t = chunkEnd;
    updatePower(rec, seconds);

    if (s.t % MIN === 0) {
      recordSounding(rec, col);
      track.push({
        balloonId: rec.id,
        t: s.t,
        lat: s.lat,
        lon: s.lon,
        alt: s.alt,
        vz: s.vz,
        coarse: (s.t / MIN) % 10 === 0,
      });
    }
  }
  rec.lastPacket = makePacket(rec, field, col);
  rec.updatedAt = Date.now();
  return track;
}

/** Called every minute by the scheduler (and lazily by page requests). */
export async function tick(now = Date.now()) {
  const store = getStore();
  if (!(await store.tryLock("tick", 55_000))) return { skipped: true };
  try {
    const deadline = Date.now() + 40_000;
    const target = Math.floor(now / MIN) * MIN;
    const balloons = (await store.getBalloons({ active: true })).filter((b) => b.state.t < target);
    const cmds = await store.getQueuedCommands(balloons.map((b) => b.id));
    const field = sharedField();
    const track: TrackPoint[] = [];
    for (const b of balloons) track.push(...(await advanceBalloon(b, target, field, cmds, deadline)));
    // Fresh GFS forecast from every new packet, so the predicted track moves with the balloon.
    const predicted = await repredict(balloons, field, cmds, deadline + 10_000);
    await store.saveBalloons(balloons);
    await store.addTrack(track);
    await store.updateCommands(cmds.filter((c) => c.status !== "queued"));
    await store.setMeta("last_tick", Date.now());
    return { skipped: false, advanced: balloons.length, predicted, points: track.length, nodesFetched: field.fetchedCount };
  } finally {
    await store.unlock("tick");
  }
}

// ---------------------------------------------------------------- GFS prediction

function advect(lat: number, lon: number, u: number, v: number, dt: number): [number, number] {
  const la = Math.max(-89.9, Math.min(89.9, lat + ((v * dt) / R_EARTH) * (180 / Math.PI)));
  let lo = lon + ((u * dt) / (R_EARTH * Math.cos((lat * Math.PI) / 180))) * (180 / Math.PI);
  lo = ((((lo + 180) % 360) + 360) % 360) - 180;
  return [la, lo];
}

/** A balloon is "in transit" when it is climbing or sinking, or about to (valve open, ballast pending). */
function inTransit(s: BalloonState) {
  return s.status === "ascending" || s.status === "descending" || s.status === "terminated" || Math.abs(s.vz) > 0.8 || s.ventRemaining > 0 || s.ballastQueue > 0;
}

/** Typical vertical speed (m/s, positive) to reach a spaghetti altitude from where the balloon is now. */
function transitRate(s: BalloonState, up: boolean) {
  if (up) return s.vz > 1 ? s.vz : 1.5; // free-lift ascent if already climbing, else a ballast-driven climb
  return s.vz < -1 ? -s.vz : 1.5; // current sink rate, else a vented descent
}

async function predict(rec: BalloonRecord, field: WindField, cmds: CommandRecord[], gfsRun: number | null): Promise<Prediction> {
  const model = PREDICTION_MODEL.id;
  const opts = gfsRun ? { minFetchedAt: gfsRun } : {};
  const start = rec.state.t;
  const end = start + PRED_HORIZON_MS;

  // 1) Full-physics forecast on GFS: the balloon as commanded (queued commands + hold).
  //    During ascent/descent: 2 s steps, wind column refreshed every minute (it crosses shear layers and
  //    jet levels quickly), a path point every 30 s. At float: 5 s steps, 5-minute column, 10-minute points.
  const s: BalloonState = structuredClone(rec.state);
  const queued = cmds.filter((c) => c.balloonId === rec.id && c.status === "queued").sort((a, b) => a.deliverAt - b.deliverAt);
  const path: PathPoint[] = [[s.t, +s.lat.toFixed(4), +s.lon.toFixed(4), Math.round(s.alt)]];
  let col: ReturnType<WindField["column"]> = null;
  let colAt = -Infinity;
  let lastOut = s.t;
  while (s.t < end && s.status !== "landed") {
    while (queued.length && queued[0].deliverAt <= s.t) applyCommand(s, queued.shift()!.command);
    const vertical = inTransit(s);
    const refresh = vertical ? MIN : 5 * MIN;
    if (s.t - colAt >= refresh || !col) {
      await field.ensure(field.keysFor("pred", s.lat, s.lon), s.t, opts);
      col = field.column("pred", s.lat, s.lon, s.t + refresh / 2, model);
      colAt = s.t;
    }
    step(s, rec.params, col, vertical ? 2 : 5);
    if (s.t - lastOut >= (vertical ? 30_000 : 10 * MIN) || (s.status as string) === "landed") {
      path.push([s.t, +s.lat.toFixed(4), +s.lon.toFixed(4), Math.round(s.alt)]);
      lastOut = s.t;
    }
  }

  // 2) Spaghetti on GFS: climb or sink from the current altitude to each level (advected by the wind at
  //    every altitude passed through), then hold there. 30 s steps while any track is in transit, 10 min after.
  const alts = [...new Set([...SPAGHETTI_ALTS, Math.round(rec.state.alt / 500) * 500])].filter((a) => a > 3000);
  const tr = alts.map((target) => ({
    target,
    z: rec.state.alt,
    rate: transitRate(rec.state, target > rec.state.alt),
    lat: rec.state.lat,
    lon: rec.state.lon,
    lastOut: start,
    path: [[start, +rec.state.lat.toFixed(4), +rec.state.lon.toFixed(4), Math.round(rec.state.alt)]] as PathPoint[],
  }));
  if (rec.state.status !== "landed") {
    for (let t = start; t < end; ) {
      const anyTransit = tr.some((x) => Math.abs(x.z - x.target) > 1);
      const dt = anyTransit ? 30 : 600;
      await field.ensure(tr.flatMap((x) => field.keysFor("pred", x.lat, x.lon)), t, opts);
      for (const x of tr) {
        const moving = Math.abs(x.z - x.target) > 1;
        const zNext = moving ? x.z + Math.sign(x.target - x.z) * Math.min(x.rate * dt, Math.abs(x.target - x.z)) : x.z;
        const zMid = 0.5 * (x.z + zNext);
        const c1 = field.column("pred", x.lat, x.lon, t, model);
        const e1 = envAt(c1, zMid);
        const [mlat, mlon] = advect(x.lat, x.lon, e1.u, e1.v, dt / 2);
        const c2 = field.column("pred", mlat, mlon, t + (dt / 2) * 1000, model) ?? c1;
        const e2 = envAt(c2, zMid);
        [x.lat, x.lon] = advect(x.lat, x.lon, e2.u, e2.v, dt);
        x.z = zNext;
        const tNext = t + dt * 1000;
        if (tNext - x.lastOut >= (moving ? 60_000 : 30 * MIN)) {
          x.path.push([tNext, +x.lat.toFixed(4), +x.lon.toFixed(4), Math.round(x.z)]);
          x.lastOut = tNext;
        }
      }
      t += dt * 1000;
    }
  }

  return { computedAt: Date.now(), model, modelRun: gfsRun, path, spaghetti: tr.map((x) => ({ alt: x.target, path: x.path })) };
}

/** Recompute GFS predictions in place; stops early (leaving older predictions) if the deadline passes. */
async function repredict(recs: BalloonRecord[], field = sharedField(), cmds?: CommandRecord[], deadline = Infinity) {
  const store = getStore();
  const runs = (await store.getMeta<Record<string, number>>("model_runs")) ?? {};
  cmds ??= await store.getQueuedCommands(recs.map((r) => r.id));
  const queued = cmds.filter((c) => c.status === "queued");
  let n = 0;
  for (const r of recs) {
    if (r.state.status === "landed") continue;
    if (Date.now() > deadline) break;
    try {
      r.prediction = await predict(r, field, queued, runs[PREDICTION_MODEL.id] ?? null);
      n++;
    } catch (e) {
      console.error(`prediction failed for ${r.id}:`, (e as Error).message);
    }
  }
  return n;
}

// ---------------------------------------------------------------- 15-minute weather poll

/**
 * Poll Open-Meteo model metadata; refetch any wind node near an active balloon that predates the
 * newest run of one of its models.
 */
export async function refreshWeather() {
  const store = getStore();
  if (!(await store.tryLock("weather", 5 * MIN))) return { skipped: true };
  try {
    const prev = (await store.getMeta<Record<string, number>>("model_runs")) ?? {};
    const runs = { ...prev, ...(await fetchModelRuns(ALL_MODELS)) };
    await store.setMeta("model_runs", runs);

    const balloons = await store.getBalloons({ active: true });
    const field = sharedField();
    const keys = [...new Set(balloons.flatMap((b) => field.keysFor("truth", b.state.lat, b.state.lon)))];
    const nodes = await store.getNodes(keys);
    const have = new Map(nodes.map((n) => [n.key, n]));
    const globalNewest = Math.max(0, ...GLOBAL_MODELS.map((m) => runs[m.id] ?? 0));
    const stale = keys.filter((k) => {
      const n = have.get(k);
      if (!n) return true;
      const newest = Math.max(globalNewest, ...Object.keys(n.models).map((m) => runs[m] ?? 0));
      return n.fetchedAt < newest || Date.now() - n.fetchedAt > 6 * 3600_000;
    });
    let refetched = 0;
    if (stale.length) {
      const fresh = await fetchNodes(stale);
      await store.saveNodes(fresh);
      refetched = fresh.length;
      for (const n of fresh) field.nodes.set(n.key, n);
    }
    // Predictions pick up the new run on the next minute tick (predict() refetches GFS nodes older than it).
    await store.setMeta("last_weather", Date.now());
    return { skipped: false, runs, truthNodesRefetched: refetched, predNodesFetched: field.fetchedCount };
  } finally {
    await store.unlock("weather");
  }
}

/** Run overdue scheduled work inline (local dev, or if the platform scheduler is late). */
export async function catchUp() {
  const store = getStore();
  const now = Date.now();
  const lastTick = (await store.getMeta<number>("last_tick")) ?? 0;
  const lastWx = (await store.getMeta<number>("last_weather")) ?? 0;
  if (Math.floor(now / MIN) > Math.floor(lastTick / MIN)) await tick(now); // a minute boundary has passed
  if (now - lastWx > 16 * MIN) await refreshWeather();
}

// ---------------------------------------------------------------- launch + commands

export interface LaunchInput {
  site?: string;
  lat: number;
  lon: number;
  freeLift?: number; // fraction, e.g. 0.25
  ballast?: number; // kg
  payloadMass?: number; // kg
  envelopeMass?: number; // kg
  vMax?: number; // m³
  gas?: "He" | "H2";
  holdAltitude?: number; // m, optional hold engaged at launch
}

function num(x: unknown, lo: number, hi: number, def: number) {
  const n = typeof x === "number" && Number.isFinite(x) ? x : def;
  if (!Number.isFinite(n)) throw new Error("missing or invalid number");
  if (n < lo || n > hi) throw new Error(`value ${n} out of range [${lo}, ${hi}]`);
  return n;
}

export async function launch(input: LaunchInput) {
  const store = getStore();
  const lat = num(input.lat, -85, 85, NaN);
  const lon = num(input.lon, -180, 180, NaN);
  const params: BalloonParams = {
    ...DEFAULT_PARAMS,
    gas: input.gas === "H2" ? "H2" : "He",
    payloadMass: num(input.payloadMass, 0.2, 10, DEFAULT_PARAMS.payloadMass),
    envelopeMass: num(input.envelopeMass, 0.5, 20, DEFAULT_PARAMS.envelopeMass),
    vMax: num(input.vMax, 5, 500, DEFAULT_PARAMS.vMax),
  };
  const ballast = num(input.ballast, 0, 20, 3);
  const freeLift = num(input.freeLift, 0.05, 1, 0.25);

  const now = Date.now();
  const ground = await terrain(lat, lon);
  const field = sharedField();
  try {
    await field.ensure(field.keysFor("truth", lat, lon), now);
  } catch (e) {
    console.error("launch wind fetch failed:", (e as Error).message);
  }
  const col = field.column("truth", lat, lon, now, "median");
  const groundT = col ? envAt(col, ground).T : standardAtmosphere(ground).T;

  const nextId = ((await store.getMeta<number>("next_id")) ?? 1000) + 1;
  await store.setMeta("next_id", nextId);
  const id = `H-${nextId}`;

  const state = initialState({ t: now, lat, lon, ground, params, ballast, freeLift, groundT });
  if (input.holdAltitude) applyCommand(state, { type: "hold", altitude: num(input.holdAltitude, 1000, 30000, 15000) });

  const rec: BalloonRecord = {
    id,
    launchedAt: now,
    launchSite: { name: (input.site ?? "").slice(0, 60) || `${lat.toFixed(2)}, ${lon.toFixed(2)}`, lat, lon, elevation: ground },
    params,
    state,
    power: { batteryWh: 45, capacityWh: 50 },
    lastPacket: null,
    prediction: null,
    soundings: [],
    updatedAt: now,
  };
  rec.lastPacket = makePacket(rec, field, col);
  await store.saveBalloons([rec]);
  await store.addTrack([{ balloonId: id, t: now, lat, lon, alt: ground, vz: 0, coarse: true }]);
  await repredict([rec], field);
  await store.saveBalloons([rec]);
  return rec;
}

export function parseCommand(body: unknown): Command {
  const b = body as Record<string, unknown>;
  switch (b?.type) {
    case "vent":
      return { type: "vent", seconds: num(b.seconds, 1, 600, NaN) };
    case "ballast":
      return { type: "ballast", grams: num(b.grams, 1, 5000, NaN) };
    case "hold":
      return { type: "hold", altitude: num(b.altitude, 1000, 30000, NaN), band: num(b.band, 50, 3000, 300) };
    case "release_hold":
      return { type: "release_hold" };
    case "terminate":
      return { type: "terminate" };
    default:
      throw new Error("unknown command type");
  }
}

/** Queue a command for the next satellite pass (the next whole minute) and refresh the forecast. */
export async function queueCommand(id: string, command: Command) {
  const store = getStore();
  const rec = await store.getBalloon(id);
  if (!rec) throw new Error("no such balloon");
  if (rec.state.status === "landed") throw new Error("balloon has landed");
  const now = Date.now();
  const cmd = await store.addCommand({
    balloonId: id,
    command,
    createdAt: now,
    deliverAt: Math.floor(now / MIN) * MIN + MIN,
    status: "queued",
    executedAt: null,
  });
  await repredict([rec]);
  await store.saveBalloons([rec]);
  return cmd;
}

export async function cancelCommand(id: string, commandId: number) {
  const store = getStore();
  const c = (await store.getCommands(id)).find((x) => x.id === commandId);
  if (!c || c.status !== "queued") throw new Error("command is not queued");
  c.status = "cancelled";
  await store.updateCommands([c]);
  const rec = await store.getBalloon(id);
  if (rec) {
    await repredict([rec]);
    await store.saveBalloons([rec]);
  }
}

// ---------------------------------------------------------------- views

export async function fleetView() {
  const store = getStore();
  const now = Date.now();
  // Landed balloons stay on the map (greyed) for 10 days after touchdown, then drop off.
  const balloons = (await store.getBalloons()).filter((b) => {
    if (b.state.status !== "landed") return true;
    const landedAt = b.state.landedAt ?? b.lastPacket?.t ?? b.updatedAt;
    return now - landedAt < LANDED_RETENTION_MS;
  });
  // Whole flights (coarse, every 10 min), capped at 30 days back.
  const since = Math.max(now - 30 * 86400_000, Math.min(now, ...balloons.map((b) => b.launchedAt)));
  const tracks = await store.getCoarseTracks(balloons.map((b) => b.id), since);
  const byId = new Map<string, [number, number][]>();
  for (const p of tracks) {
    if (!byId.has(p.balloonId)) byId.set(p.balloonId, []);
    byId.get(p.balloonId)!.push([+p.lat.toFixed(3), +p.lon.toFixed(3)]);
  }
  return {
    now: Date.now(),
    lastTick: await store.getMeta<number>("last_tick"),
    lastWeather: await store.getMeta<number>("last_weather"),
    modelRuns: await store.getMeta<Record<string, number>>("model_runs"),
    balloons: balloons.map((b) => {
      const tr = byId.get(b.id) ?? [];
      tr.push([+b.state.lat.toFixed(3), +b.state.lon.toFixed(3)]);
      return {
        id: b.id,
        status: b.state.status,
        lat: b.state.lat,
        lon: b.state.lon,
        alt: b.state.alt,
        vz: b.state.vz,
        ballast: b.lastPacket?.ballast ?? b.state.ballast,
        launchedAt: b.launchedAt,
        packetAt: b.lastPacket?.t ?? null,
        landedAt: b.state.landedAt ?? (b.state.status === "landed" ? (b.lastPacket?.t ?? b.updatedAt) : null),
        track: tr,
      };
    }),
  };
}

export async function balloonDetail(id: string) {
  const store = getStore();
  const rec = await store.getBalloon(id);
  if (!rec) return null;
  const track = await store.getTrack(id, rec.state.t - 48 * 3600_000);
  const commands = await store.getCommands(id);

  // Wind column by model at the balloon's position, for the flight-control desk.
  const field = sharedField();
  let windColumn: { level: number; z: number; models: Record<string, { spd: number; dir: number }>; median: { spd: number; dir: number } }[] = [];
  try {
    const keys = field.keysFor("truth", rec.state.lat, rec.state.lon);
    await field.ensure(keys, rec.state.t);
    const models = field.modelsAt(rec.state.lat, rec.state.lon);
    const med = field.column("truth", rec.state.lat, rec.state.lon, rec.state.t, "median");
    const per = Object.fromEntries(models.map((m) => [m, field.column("truth", rec.state.lat, rec.state.lon, rec.state.t, m)]));
    const sd = (u: number, v: number) => ({ spd: +Math.hypot(u, v).toFixed(1), dir: Math.round(((Math.atan2(-u, -v) * 180) / Math.PI + 360) % 360) });
    if (med) {
      windColumn = med.z.map((z, i) => {
        const level = Math.round(med.P[i] / 100);
        const m: Record<string, { spd: number; dir: number }> = {};
        for (const [id2, c] of Object.entries(per)) {
          const j = c?.P.findIndex((p) => Math.round(p / 100) === level) ?? -1;
          if (c && j >= 0) m[id2] = sd(c.u[j], c.v[j]);
        }
        return { level, z: Math.round(z), models: m, median: sd(med.u[i], med.v[i]) };
      });
    }
  } catch (e) {
    console.error("wind column failed:", (e as Error).message);
  }

  return {
    ...rec,
    track: track.map((p) => [p.t, +p.lat.toFixed(4), +p.lon.toFixed(4), Math.round(p.alt), +p.vz.toFixed(2)]),
    commands,
    windColumn,
  };
}
