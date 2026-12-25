/**
 * JPEG (ITU-T T.81) as DICOM uses it: sequential, 8 or 12 bits (SOF0, SOF1),
 * and lossless, 2 to 16 bits with any predictor (SOF3); Huffman-coded.  The
 * browser's own decoder is no use here: it gives 8-bit colours, and knows
 * nothing of 12 bits or of lossless files.
 */
export interface Decoded {
  width: number;
  height: number;
  /** Values a pixel, side by side. */
  samples: number;
  bits: number;
  data: Uint16Array;
  /** What an Adobe marker says of the colours: 0 as they are, 1 luma and chroma; undefined without one. */
  transform?: number;
}

interface Table {
  /** By a code's first 9 bits: its length in the high byte, its value in the low; 0 for longer ones. */
  fast: Uint16Array;
  /** By length: the first code, the last (-1 for none), and where its values begin. */
  low: Int32Array;
  high: Int32Array;
  from: Int32Array;
  values: Uint8Array;
}

interface Component {
  id: number;
  h: number;
  v: number;
  quant: number;
  dc: number;
  ac: number;
  last: number;
  /** The component's own plane, and its size. */
  plane: Uint16Array;
  wide: number;
  tall: number;
}

const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47,
  55, 62, 63,
];

function tableOf(counts: Uint8Array, values: Uint8Array): Table {
  const t: Table = { fast: new Uint16Array(512), low: new Int32Array(18), high: new Int32Array(18).fill(-1), from: new Int32Array(18), values };
  let code = 0;
  let k = 0;
  for (let n = 1; n <= 16; ++n) {
    t.low[n] = code;
    t.from[n] = k;
    for (let i = 0; i < counts[n - 1]; ++i, ++code, ++k) {
      if (n <= 9) t.fast.fill((n << 8) | values[k], code << (9 - n), (code + 1) << (9 - n));
      t.high[n] = code;
    }
    code <<= 1;
  }
  return t;
}

/** The scan's bits, its stuffed zeros left out; past a marker, zeros. */
class Bits {
  private buffer = 0;
  private have = 0;
  constructor(
    private readonly b: Uint8Array,
    public at: number,
  ) {}
  private fill(): void {
    while (this.have <= 24) {
      let v = this.at < this.b.length ? this.b[this.at] : 0;
      if (v === 0xff) {
        if (this.b[this.at + 1] === 0) this.at += 2;
        else v = 0;
      } else ++this.at;
      this.buffer = (this.buffer << 8) | v;
      this.have += 8;
    }
  }
  /** The next `n` (at most 16) bits as a number. */
  take(n: number): number {
    if (n === 0) return 0;
    if (this.have < n) this.fill();
    this.have -= n;
    return (this.buffer >>> this.have) & ((1 << n) - 1);
  }
  code(t: Table): number {
    if (this.have < 16) this.fill();
    const f = t.fast[(this.buffer >>> (this.have - 9)) & 511];
    if (f !== 0) {
      this.have -= f >> 8;
      return f & 255;
    }
    for (let n = 10; n <= 16; ++n) {
      const c = (this.buffer >>> (this.have - n)) & ((1 << n) - 1);
      if (t.high[n] >= 0 && c <= t.high[n] && c >= t.low[n]) {
        this.have -= n;
        return t.values[t.from[n] + c - t.low[n]];
      }
    }
    throw new Error("the JPEG data is damaged");
  }
  /** A number of `n` bits as JPEG writes differences. */
  signed(n: number): number {
    if (n === 0) return 0;
    if (n === 16) return 32768;
    const v = this.take(n);
    return v < 1 << (n - 1) ? v - (1 << n) + 1 : v;
  }
  /** Goes past the next restart marker. */
  restart(): void {
    this.have = this.buffer = 0;
    while (this.at + 1 < this.b.length && !(this.b[this.at] === 0xff && this.b[this.at + 1] >= 0xd0 && this.b[this.at + 1] <= 0xd7)) {
      // A marker that is not a restart ends the scan.
      if (this.b[this.at] === 0xff && this.b[this.at + 1] > 0 && this.b[this.at + 1] < 0xff) return;
      ++this.at;
    }
    this.at += 2;
  }
}

/** cos((2x + 1) u π / 16) / 2, with u = 0 over √2. */
const COS = Float64Array.from({ length: 64 }, (_v, i) => (Math.cos((((2 * (i >> 3) + 1) * (i & 7)) * Math.PI) / 16) * ((i & 7) === 0 ? Math.SQRT1_2 : 1)) / 2);

function inverseDct(c: Float64Array, tmp: Float64Array): void {
  for (let v = 0; v < 8; ++v) {
    const r = v * 8;
    for (let x = 0; x < 8; ++x) {
      let s = 0;
      for (let u = 0; u < 8; ++u) s += c[r + u] * COS[x * 8 + u];
      tmp[r + x] = s;
    }
  }
  for (let x = 0; x < 8; ++x) {
    for (let y = 0; y < 8; ++y) {
      let s = 0;
      for (let v = 0; v < 8; ++v) s += tmp[v * 8 + x] * COS[y * 8 + v];
      c[y * 8 + x] = s;
    }
  }
}

export function decodeJpeg(b: Uint8Array): Decoded {
  const quant: Float64Array[] = [];
  const dc: Table[] = [];
  const ac: Table[] = [];
  let parts: Component[] = [];
  let [width, height, bits, interval, lossless] = [0, 0, 0, 0, false];
  let transform: number | undefined;
  const word = (at: number) => (b[at] << 8) | b[at + 1];
  let at = 2;
  if (word(0) !== 0xffd8) throw new Error("not a JPEG image");
  while (at + 4 <= b.length) {
    if (b[at] !== 0xff) {
      ++at;
      continue;
    }
    const marker = b[at + 1];
    if (marker === 0xff) {
      ++at;
      continue;
    }
    if (marker === 0xd9) break;
    if (marker === 0 || marker === 1 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
      continue;
    }
    const end = at + 2 + word(at + 2);
    let p = at + 4;
    if (marker === 0xdb) {
      while (p < end) {
        const [wide, id] = [b[p] >> 4, b[p] & 15];
        ++p;
        const q = (quant[id] = new Float64Array(64));
        for (let i = 0; i < 64; ++i, p += wide ? 2 : 1) q[ZIGZAG[i]] = wide ? word(p) : b[p];
      }
    } else if (marker === 0xc4) {
      while (p < end) {
        const [kind, id] = [b[p] >> 4, b[p] & 15];
        const counts = b.subarray(p + 1, p + 17);
        const n = counts.reduce((x, y) => x + y, 0);
        (kind ? ac : dc)[id] = tableOf(counts, b.subarray(p + 17, p + 17 + n));
        p += 17 + n;
      }
    } else if (marker === 0xdd) interval = word(p);
    else if (marker === 0xee && String.fromCharCode(...b.subarray(p, p + 5)) === "Adobe") transform = b[p + 11];
    else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc3) {
      lossless = marker === 0xc3;
      [bits, height, width] = [b[p], word(p + 1), word(p + 3)];
      parts = Array.from({ length: b[p + 5] }, (_v, i) => {
        const o = p + 6 + 3 * i;
        return { id: b[o], h: b[o + 1] >> 4, v: b[o + 1] & 15, quant: b[o + 2], dc: 0, ac: 0, last: 0, plane: new Uint16Array(0), wide: 0, tall: 0 };
      });
      const [hm, vm] = [Math.max(...parts.map((c) => c.h)), Math.max(...parts.map((c) => c.v))];
      for (const c of parts) {
        c.wide = lossless ? Math.ceil((width * c.h) / hm) : Math.ceil(width / (8 * hm)) * c.h * 8;
        c.tall = lossless ? Math.ceil((height * c.v) / vm) : Math.ceil(height / (8 * vm)) * c.v * 8;
        c.plane = new Uint16Array(c.wide * c.tall);
      }
    } else if (marker >= 0xc2 && marker <= 0xcf && marker !== 0xc8 && marker !== 0xcc) throw new Error(`JPEG of kind ${marker - 0xc0} is not read`);
    else if (marker === 0xda) {
      const scan = Array.from({ length: b[p] }, (_v, i) => {
        const c = parts.find((x) => x.id === b[p + 1 + 2 * i])!;
        [c.dc, c.ac] = [b[p + 2 + 2 * i] >> 4, b[p + 2 + 2 * i] & 15];
        return c;
      });
      const o = p + 1 + 2 * b[p];
      const stream = new Bits(b, end);
      if (lossless) losslessScan(stream, scan, dc, b[o], b[o + 2] & 15, bits, interval);
      else sequentialScan(stream, scan, parts, dc, ac, quant, width, height, bits, interval);
      at = stream.at;
      continue;
    }
    at = end;
  }
  if (parts.length === 0) throw new Error("the JPEG image holds no picture");
  return { width, height, samples: parts.length, bits, transform, data: together(parts, width, height) };
}

/** The planes side by side; a smaller one (chroma) spread by its nearest values' mean. */
function together(parts: Component[], width: number, height: number): Uint16Array {
  const n = parts.length;
  const out = new Uint16Array(width * height * n);
  const [hm, vm] = [Math.max(...parts.map((c) => c.h)), Math.max(...parts.map((c) => c.v))];
  parts.forEach((c, k) => {
    if (c.h === hm && c.v === vm) {
      for (let y = 0, to = k; y < height; ++y) for (let x = 0, i = y * c.wide; x < width; ++x, to += n) out[to] = c.plane[i++];
      return;
    }
    const [sx, sy] = [c.h / hm, c.v / vm];
    const [wide, tall] = [Math.ceil(width * sx), Math.ceil(height * sy)];
    for (let y = 0, to = k; y < height; ++y) {
      const v = Math.max(0, Math.min(tall - 1, (y + 0.5) * sy - 0.5));
      const y0 = Math.floor(v);
      const y1 = Math.min(tall - 1, y0 + 1);
      for (let x = 0; x < width; ++x, to += n) {
        const u = Math.max(0, Math.min(wide - 1, (x + 0.5) * sx - 0.5));
        const x0 = Math.floor(u);
        const x1 = Math.min(wide - 1, x0 + 1);
        const [fu, fv] = [u - x0, v - y0];
        const p = c.plane;
        out[to] = Math.round((p[y0 * c.wide + x0] * (1 - fu) + p[y0 * c.wide + x1] * fu) * (1 - fv) + (p[y1 * c.wide + x0] * (1 - fu) + p[y1 * c.wide + x1] * fu) * fv);
      }
    }
  });
  return out;
}

function sequentialScan(s: Bits, scan: Component[], all: Component[], dc: Table[], ac: Table[], quant: Float64Array[], width: number, height: number, bits: number, interval: number): void {
  const [hm, vm] = [Math.max(...all.map((c) => c.h)), Math.max(...all.map((c) => c.v))];
  const single = scan.length === 1;
  const only = scan[0];
  // Alone in its scan, a component has just the blocks that hold some of the picture.
  const across = single ? Math.ceil((width * only.h) / hm / 8) : Math.ceil(width / (8 * hm));
  const down = single ? Math.ceil((height * only.v) / vm / 8) : Math.ceil(height / (8 * vm));
  const [c, tmp] = [new Float64Array(64), new Float64Array(64)];
  const [middle, most] = [2 ** (bits - 1), 2 ** bits - 1];
  const block = (part: Component, bx: number, by: number) => {
    c.fill(0);
    const q = quant[part.quant];
    part.last += s.signed(s.code(dc[part.dc]));
    c[0] = part.last * q[0];
    const table = ac[part.ac];
    for (let k = 1; k < 64; ++k) {
      const rs = s.code(table);
      const size = rs & 15;
      if (size === 0) {
        if (rs !== 0xf0) break;
        k += 15;
        continue;
      }
      k += rs >> 4;
      const z = ZIGZAG[k];
      const v = s.signed(size);
      if (z !== undefined) c[z] = v * q[z];
    }
    inverseDct(c, tmp);
    for (let y = 0; y < 8; ++y) {
      const to = (by * 8 + y) * part.wide + bx * 8;
      for (let x = 0; x < 8; ++x) part.plane[to + x] = Math.max(0, Math.min(most, Math.round(c[y * 8 + x] + middle)));
    }
  };
  for (const part of scan) part.last = 0;
  for (let i = 0; i < across * down; ++i) {
    if (interval > 0 && i > 0 && i % interval === 0) {
      s.restart();
      for (const part of scan) part.last = 0;
    }
    const [mx, my] = [i % across, Math.floor(i / across)];
    if (single) block(only, mx, my);
    else for (const part of scan) for (let y = 0; y < part.v; ++y) for (let x = 0; x < part.h; ++x) block(part, mx * part.h + x, my * part.v + y);
  }
}

function losslessScan(s: Bits, scan: Component[], dc: Table[], predictor: number, shift: number, bits: number, interval: number): void {
  const [across, down] = [scan[0].wide / scan[0].h, scan[0].tall / scan[0].v];
  const start = 1 << (bits - shift - 1);
  let fresh = 0;
  for (let y = 0, i = 0; y < down; ++y) {
    for (let x = 0; x < across; ++x, ++i) {
      if (interval > 0 && i > 0 && i % interval === 0) {
        s.restart();
        fresh = y;
      }
      const first = i === 0 || (interval > 0 && i % interval === 0);
      for (const c of scan) {
        const p = c.plane;
        for (let v = 0; v < c.v; ++v) {
          for (let h = 0; h < c.h; ++h) {
            const [px, py] = [x * c.h + h, y * c.v + v];
            const o = py * c.wide + px;
            let guess: number;
            if (first && v === 0 && h === 0) guess = start;
            else if (py === fresh * c.v) guess = p[o - 1];
            else if (px === 0) guess = p[o - c.wide];
            else {
              const [ra, rb, rc] = [p[o - 1], p[o - c.wide], p[o - c.wide - 1]];
              switch (predictor) {
                case 1: guess = ra; break;
                case 2: guess = rb; break;
                case 3: guess = rc; break;
                case 4: guess = ra + rb - rc; break;
                case 5: guess = ra + ((rb - rc) >> 1); break;
                case 6: guess = rb + ((ra - rc) >> 1); break;
                case 7: guess = (ra + rb) >> 1; break;
                default: guess = 0;
              }
            }
            p[o] = (guess + s.signed(s.code(dc[c.dc]))) & 0xffff;
          }
        }
      }
    }
  }
  if (shift > 0) for (const c of scan) for (let i = 0; i < c.plane.length; ++i) c.plane[i] <<= shift;
}
