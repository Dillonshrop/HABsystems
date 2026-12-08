/**
 * Minimal GRIB2 decoder for the fields the planner overlays need:
 * - grids: 3.0 (regular lat/lon, ECMWF open data) and 3.30 (Lambert conformal, NOAA HRRR)
 * - packing: 5.0 (simple), 5.3 (complex + spatial differencing, HRRR) and 5.42 (CCSDS/AEC, ECMWF)
 * One message per buffer (as returned by a byte-range request from a .index / .idx file).
 */

export interface LatLonGrid {
  kind: "latlon";
  ni: number;
  nj: number;
  la1: number;
  lo1: number;
  di: number; // degrees, positive
  dj: number; // degrees, signed: negative when rows run north → south
}
export interface LambertGrid {
  kind: "lambert";
  nx: number;
  ny: number;
  la1: number;
  lo1: number;
  lov: number;
  latin1: number;
  latin2: number;
  dx: number; // m
  dy: number; // m
  radius: number; // m
  jPositive: boolean; // rows run south → north
}
export interface GribField {
  grid: LatLonGrid | LambertGrid;
  values: Float32Array; // row-major, as stored (NaN = missing)
}

const u32 = (b: Uint8Array, o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const u16 = (b: Uint8Array, o: number) => (b[o] << 8) | b[o + 1];
/** GRIB2 signed integers are sign-magnitude. */
const s32 = (b: Uint8Array, o: number) => {
  const v = u32(b, o);
  return v & 0x80000000 ? -(v & 0x7fffffff) : v;
};
const s16 = (b: Uint8Array, o: number) => {
  const v = u16(b, o);
  return v & 0x8000 ? -(v & 0x7fff) : v;
};
const sN = (b: Uint8Array, o: number, n: number) => {
  let v = 0;
  for (let i = 0; i < n; i++) v = v * 256 + b[o + i];
  const top = 2 ** (8 * n - 1);
  return v >= top ? -(v - top) : v;
};
const f32 = (b: Uint8Array, o: number) => new DataView(b.buffer, b.byteOffset + o, 4).getFloat32(0, false);

class Bits {
  private pos = 0; // bit position
  constructor(private b: Uint8Array, start = 0) {
    this.pos = start * 8;
  }
  get(n: number): number {
    if (n === 0) return 0;
    let v = 0;
    let need = n;
    while (need > 0) {
      const byte = this.b[this.pos >> 3] ?? 0;
      const off = this.pos & 7;
      const take = Math.min(8 - off, need);
      v = v * (1 << take) + ((byte >> (8 - off - take)) & ((1 << take) - 1));
      this.pos += take;
      need -= take;
    }
    return v;
  }
  /** Fundamental sequence: number of 0 bits before the next 1 bit. */
  fs(): number {
    let n = 0;
    for (;;) {
      const byte = this.b[this.pos >> 3];
      if (byte === undefined) throw new Error("AEC: ran out of data");
      const off = this.pos & 7;
      const rest = (byte << off) & 0xff;
      if (rest === 0) {
        n += 8 - off;
        this.pos += 8 - off;
        continue;
      }
      const lead = Math.clz32(rest) - 24;
      n += lead;
      this.pos += lead + 1;
      return n;
    }
  }
  align() {
    this.pos = (this.pos + 7) & ~7;
  }
  get byte() {
    return this.pos >> 3;
  }
}

// Second-extension table (CCSDS 121.0-B): m → (sum, first index of that sum).
const SE: number[] = [];
for (let i = 0, k = 0; i < 13; i++) {
  const ms = k;
  for (let j = 0; j <= i; j++, k++) SE.push(i, ms);
}

/** CCSDS 121.0 (Rice / AEC) decoder, the libaec stream format GRIB2 template 5.42 uses. */
export function aecDecode(data: Uint8Array, n: number, bits: number, flags: number, blockSize: number, rsi: number): Uint32Array {
  const pp = (flags & 8) !== 0;
  const restricted = (flags & 16) !== 0;
  const padRsi = (flags & 32) !== 0;
  if (flags & 1) throw new Error("AEC: signed samples not supported");
  const idLen = bits > 16 ? 5 : bits > 8 ? 4 : restricted && bits <= 4 ? (bits <= 2 ? 1 : 2) : 3;
  const idMax = (1 << idLen) - 1;
  const xmax = 2 ** bits - 1;
  const rsiLen = rsi * blockSize;
  const out = new Uint32Array(Math.ceil(n / blockSize) * blockSize + rsiLen);
  const br = new Bits(data);
  let o = 0;
  while (o < n) {
    const rsiStart = o;
    let last = 0;
    for (let blk = 0; blk < rsi && o < n; ) {
      const ref = pp && blk === 0 ? 1 : 0;
      const id = br.get(idLen);
      const blockStart = o;
      if (id === 0) {
        const se = br.get(1);
        if (ref) out[o++] = br.get(bits);
        if (se) {
          let i = ref;
          while (i < blockSize) {
            const m = br.fs();
            if (m > 90) throw new Error("AEC: bad second-extension code");
            const d1 = m - SE[2 * m + 1];
            if ((i & 1) === 0) {
              out[o++] = SE[2 * m] - d1;
              i++;
            }
            out[o++] = d1;
            i++;
          }
          blk++;
        } else {
          let zb = br.fs() + 1;
          if (zb === 5) zb = Math.min(rsi - blk, 64 - (blk % 64));
          else if (zb > 5) zb--;
          const z = zb * blockSize - ref;
          for (let i = 0; i < z; i++) out[o++] = 0;
          blk += zb;
        }
      } else if (id === idMax) {
        for (let i = 0; i < blockSize; i++) out[o++] = br.get(bits);
        blk++;
      } else {
        const k = id - 1;
        if (ref) out[o++] = br.get(bits);
        const cnt = blockSize - ref;
        const s = o;
        for (let i = 0; i < cnt; i++) out[o++] = br.fs() * 2 ** k;
        if (k) for (let i = 0; i < cnt; i++) out[s + i] += br.get(k);
        blk++;
      }
      if (pp) {
        // Undo the unit-delay predictor + mapping for this block's samples.
        let i = blockStart;
        if (blockStart === rsiStart) {
          last = out[i];
          i++;
        }
        for (; i < o; i++) {
          const d = out[i];
          const theta = Math.min(last, xmax - last);
          let x: number;
          if (d <= 2 * theta) x = d & 1 ? last - (d + 1) / 2 : last + d / 2;
          else x = theta === last ? d : xmax - d; // beyond the near edge: |Δ| = d - θ
          out[i] = x;
          last = x;
        }
      }
    }
    if (padRsi) br.align();
  }
  return out.subarray(0, n);
}

/** GRIB2 5.3 (complex packing with spatial differencing) → integer samples X (before scaling). */
function complexDecode(s5: Uint8Array, d: Uint8Array, n: number): Float64Array {
  const nbits = s5[19];
  const ng = u32(s5, 31);
  const refW = s5[35];
  const wBits = s5[36];
  const refL = u32(s5, 37);
  const incL = s5[41];
  const lastL = u32(s5, 42);
  const lBits = s5[46];
  const order = s5[47];
  const octs = s5[48];
  const missMgmt = s5[22];
  if (missMgmt !== 0) throw new Error("GRIB 5.3: missing-value management not supported");
  let p = 0;
  const ival1 = sN(d, p, octs);
  p += octs;
  const ival2 = order === 2 ? sN(d, p, octs) : 0;
  if (order === 2) p += octs;
  const minsd = sN(d, p, octs);
  p += octs;
  const br = new Bits(d, p);
  const refs = new Array<number>(ng);
  for (let g = 0; g < ng; g++) refs[g] = br.get(nbits);
  br.align();
  const widths = new Array<number>(ng);
  for (let g = 0; g < ng; g++) widths[g] = br.get(wBits) + refW;
  br.align();
  const lens = new Array<number>(ng);
  for (let g = 0; g < ng; g++) lens[g] = refL + incL * br.get(lBits);
  lens[ng - 1] = lastL;
  br.align();
  const x = new Float64Array(n);
  let o = 0;
  for (let g = 0; g < ng; g++) {
    const w = widths[g];
    const r = refs[g];
    for (let i = 0; i < lens[g] && o < n; i++) x[o++] = r + (w ? br.get(w) : 0);
  }
  if (order === 1) {
    x[0] = ival1;
    for (let i = 1; i < n; i++) x[i] = x[i] + minsd + x[i - 1];
  } else if (order === 2) {
    x[0] = ival1;
    if (n > 1) x[1] = ival2;
    for (let i = 2; i < n; i++) x[i] = x[i] + minsd + 2 * x[i - 1] - x[i - 2];
  }
  return x;
}

export function decodeGrib(buf: Uint8Array): GribField {
  if (String.fromCharCode(buf[0], buf[1], buf[2], buf[3]) !== "GRIB" || buf[7] !== 2) throw new Error("not a GRIB2 message");
  let p = 16;
  let s3: Uint8Array | null = null;
  let s5: Uint8Array | null = null;
  let bitmap: Uint8Array | null = null;
  let s7: Uint8Array | null = null;
  while (p + 4 <= buf.length) {
    if (buf[p] === 0x37 && buf[p + 1] === 0x37 && buf[p + 2] === 0x37 && buf[p + 3] === 0x37) break;
    const len = u32(buf, p);
    const sec = buf[p + 4];
    const s = buf.subarray(p, p + len);
    if (sec === 3) s3 = s;
    else if (sec === 5) s5 = s;
    else if (sec === 6) bitmap = s[5] === 0 ? s.subarray(6) : null;
    else if (sec === 7) s7 = s;
    p += len;
  }
  if (!s3 || !s5 || !s7) throw new Error("GRIB2: missing sections");

  let grid: LatLonGrid | LambertGrid;
  const gt = u16(s3, 12);
  if (gt === 0) {
    const ni = u32(s3, 30);
    const nj = u32(s3, 34);
    const la1 = s32(s3, 46) / 1e6;
    const lo1 = s32(s3, 50) / 1e6;
    const di = u32(s3, 63) / 1e6;
    const djAbs = u32(s3, 67) / 1e6;
    const scan = s3[71];
    if (scan & 0x80) throw new Error("GRIB2: -i scanning not supported");
    grid = { kind: "latlon", ni, nj, la1, lo1, di, dj: scan & 0x40 ? djAbs : -djAbs };
  } else if (gt === 30) {
    const shape = s3[14];
    const radius = shape === 6 ? 6371229 : shape === 0 ? 6367470 : shape === 1 ? u32(s3, 16) / 10 ** s3[15] : 6371229;
    grid = {
      kind: "lambert",
      nx: u32(s3, 30),
      ny: u32(s3, 34),
      la1: s32(s3, 38) / 1e6,
      lo1: s32(s3, 42) / 1e6,
      lov: s32(s3, 51) / 1e6,
      dx: u32(s3, 55) / 1000,
      dy: u32(s3, 59) / 1000,
      jPositive: (s3[64] & 0x40) !== 0,
      latin1: s32(s3, 65) / 1e6,
      latin2: s32(s3, 69) / 1e6,
      radius,
    };
  } else throw new Error(`GRIB2: grid template 3.${gt} not supported`);

  const npts = u32(s5, 5);
  const tmpl = u16(s5, 9);
  const R = f32(s5, 11);
  const E = s16(s5, 15);
  const D = s16(s5, 17);
  const nb = s5[19];
  const scaleE = 2 ** E;
  const scaleD = 10 ** -D;
  const data = s7.subarray(5);
  let ints: ArrayLike<number>;
  if (tmpl === 0) {
    const br = new Bits(data);
    const a = new Uint32Array(npts);
    if (nb) for (let i = 0; i < npts; i++) a[i] = br.get(nb);
    ints = a;
  } else if (tmpl === 3) ints = complexDecode(s5, data, npts);
  else if (tmpl === 42) ints = nb ? aecDecode(data, npts, nb, s5[21], s5[22], u16(s5, 23)) : new Uint32Array(npts);
  else throw new Error(`GRIB2: data template 5.${tmpl} not supported`);

  const total = grid.kind === "latlon" ? grid.ni * grid.nj : grid.nx * grid.ny;
  const values = new Float32Array(total).fill(NaN);
  if (bitmap) {
    for (let i = 0, k = 0; i < total; i++) if (bitmap[i >> 3] & (0x80 >> (i & 7))) values[i] = (R + ints[k++] * scaleE) * scaleD;
  } else for (let i = 0; i < Math.min(total, npts); i++) values[i] = (R + ints[i] * scaleE) * scaleD;
  return { grid, values };
}

/** Lambert conformal forward projection for a grid: lat/lon → fractional (i, j) in storage order. */
export function lambertIndexer(g: LambertGrid) {
  const rad = Math.PI / 180;
  const p1 = g.latin1 * rad;
  const p2 = g.latin2 * rad;
  const n =
    Math.abs(p1 - p2) < 1e-9
      ? Math.sin(p1)
      : Math.log(Math.cos(p1) / Math.cos(p2)) / Math.log(Math.tan(Math.PI / 4 + p2 / 2) / Math.tan(Math.PI / 4 + p1 / 2));
  const F = (Math.cos(p1) * Math.tan(Math.PI / 4 + p1 / 2) ** n) / n;
  const rho = (lat: number) => (g.radius * F) / Math.tan(Math.PI / 4 + (lat * rad) / 2) ** n;
  const xy = (lat: number, lon: number) => {
    let dl = lon - g.lov;
    dl = ((((dl + 180) % 360) + 360) % 360) - 180;
    const r = rho(lat);
    const th = n * dl * rad;
    return [r * Math.sin(th), -r * Math.cos(th)];
  };
  const [x0, y0] = xy(g.la1, g.lo1);
  return (lat: number, lon: number): [number, number] => {
    const [x, y] = xy(lat, lon);
    const i = (x - x0) / g.dx;
    const jj = (y - y0) / g.dy;
    return [i, g.jPositive ? jj : -jj];
  };
}
