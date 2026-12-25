/**
 * Baseline JPEG to colours, for the tiles of TIFF images and slides: the
 * tables may be in another stream (TIFF's JPEGTables), and a stretch between
 * two restart markers can be decoded by itself, as NDPI slides need.  The
 * arithmetic is that of libjpeg's defaults (the "slow" integer DCT, smooth
 * chroma, 16-bit fixed-point colours), so pixels equal those of the readers
 * built on it.  ./jpeg.ts is the one for DICOM: 12 bits, lossless, and the
 * values as they are.
 */

interface Huffman {
  /** By a code's first 9 bits: its length in the high byte, its value in the low; 0 for longer ones. */
  fast: Uint16Array;
  /** By length: the first code, the last (-1 for none), and where its values begin. */
  low: Int32Array;
  high: Int32Array;
  from: Int32Array;
  values: Uint8Array;
}

interface Part {
  id: number;
  h: number;
  v: number;
  quant: number;
  dc: number;
  ac: number;
}

export interface JpegHead {
  width: number;
  height: number;
  parts: Part[];
  quant: Int32Array[];
  dc: Huffman[];
  ac: Huffman[];
  /** MCUs between restart markers; 0 for none. */
  interval: number;
  /** An Adobe marker's word on the colours: 0 as they are, 1 luma and chroma. */
  transform?: number;
  /** Where the picture's own bits begin. */
  scan: number;
}

const ZIGZAG = Uint8Array.of(
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47,
  55, 62, 63,
);

function huffman(counts: Uint8Array, values: Uint8Array): Huffman {
  const t: Huffman = { fast: new Uint16Array(512), low: new Int32Array(18), high: new Int32Array(18).fill(-1), from: new Int32Array(18), values };
  for (let n = 1, code = 0, k = 0; n <= 16; ++n, code <<= 1) {
    t.low[n] = code;
    t.from[n] = k;
    for (let i = 0; i < counts[n - 1]; ++i, ++code, ++k) {
      if (n <= 9) t.fast.fill((n << 8) | values[k], code << (9 - n), (code + 1) << (9 - n));
      t.high[n] = code;
    }
  }
  return t;
}

/** A stream's headers, up to its picture; `shared` holds tables given elsewhere. */
export function jpegHead(b: Uint8Array, shared?: JpegHead): JpegHead {
  const head: JpegHead = { width: 0, height: 0, parts: [], quant: [...(shared?.quant ?? [])], dc: [...(shared?.dc ?? [])], ac: [...(shared?.ac ?? [])], interval: 0, scan: b.length };
  const word = (at: number) => (b[at] << 8) | b[at + 1];
  if (word(0) !== 0xffd8) throw new Error("a block of the image is not JPEG");
  for (let at = 2; at + 4 <= b.length; ) {
    if (b[at] !== 0xff || b[at + 1] === 0xff) {
      ++at;
      continue;
    }
    const marker = b[at + 1];
    if (marker === 0xd9) break;
    const end = at + 2 + word(at + 2);
    let p = at + 4;
    if (marker === 0xdb) {
      while (p < end) {
        const [wide, id] = [b[p] >> 4, b[p] & 15];
        ++p;
        const q = (head.quant[id] = new Int32Array(64));
        for (let i = 0; i < 64; ++i, p += wide ? 2 : 1) q[ZIGZAG[i]] = wide ? word(p) : b[p];
      }
    } else if (marker === 0xc4) {
      while (p < end) {
        const counts = b.subarray(p + 1, p + 17);
        const n = counts.reduce((x, y) => x + y, 0);
        (b[p] >> 4 ? head.ac : head.dc)[b[p] & 15] = huffman(counts, b.slice(p + 17, p + 17 + n));
        p += 17 + n;
      }
    } else if (marker === 0xdd) head.interval = word(p);
    else if (marker === 0xee && String.fromCharCode(...b.subarray(p, p + 5)) === "Adobe") head.transform = b[p + 11];
    else if (marker === 0xc0 || marker === 0xc1) {
      if (b[p] !== 8) throw new Error(`JPEG of ${b[p]} bits in a TIFF is not read`);
      [head.height, head.width] = [word(p + 1), word(p + 3)];
      head.parts = Array.from({ length: b[p + 5] }, (_v, i) => ({ id: b[p + 6 + 3 * i], h: b[p + 7 + 3 * i] >> 4, v: b[p + 7 + 3 * i] & 15, quant: b[p + 8 + 3 * i], dc: 0, ac: 0 }));
    } else if (marker >= 0xc2 && marker <= 0xcf && marker !== 0xc8 && marker !== 0xcc) throw new Error(`${marker === 0xc2 ? "progressive JPEG" : `JPEG of kind ${marker - 0xc0}`} in a TIFF is not read`);
    else if (marker === 0xda) {
      if (b[p] !== head.parts.length) throw new Error("JPEG with its colours one after another is not read in a TIFF");
      for (let i = 0; i < b[p]; ++i) {
        const part = head.parts.find((x) => x.id === b[p + 1 + 2 * i]);
        if (part !== undefined) [part.dc, part.ac] = [b[p + 2 + 2 * i] >> 4, b[p + 2 + 2 * i] & 15];
      }
      head.scan = end;
      break;
    }
    at = end;
  }
  return head;
}

/** A picture's pixels an MCU across and down. */
export const mcuOf = (head: JpegHead): [number, number] => [8 * Math.max(1, ...head.parts.map((c) => c.h)), 8 * Math.max(1, ...head.parts.map((c) => c.v))];

/** libjpeg's integer inverse DCT (Loeffler, Ligtenberg and Moschytz), with its rounding: 64 products into 8 × 8 values from 0 to 255. */
function inverseDct(c: Int32Array, w: Int32Array, out: Uint8ClampedArray, to: number, stride: number): void {
  for (let pass = 0; pass < 2; ++pass) {
    const from = pass === 0 ? c : w;
    // Down the columns first, then along the rows.
    const [step, next] = pass === 0 ? [8, 1] : [1, 8];
    for (let n = 0, i = 0; n < 8; ++n, i += next) {
      const a1 = from[i + step];
      const a2 = from[i + 2 * step];
      const a3 = from[i + 3 * step];
      const a4 = from[i + 4 * step];
      const a5 = from[i + 5 * step];
      const a6 = from[i + 6 * step];
      const a7 = from[i + 7 * step];
      if ((a1 | a2 | a3 | a4 | a5 | a6 | a7) === 0) {
        if (pass === 0) for (let k = 0; k < 8; ++k) w[i + k * 8] = from[i] << 2;
        else for (let k = 0; k < 8; ++k) out[to + n * stride + k] = ((from[i] + 16) >> 5) + 128;
        continue;
      }
      const e = (a2 + a6) * 4433;
      const e2 = e - a6 * 15137;
      const e3 = e + a2 * 6270;
      const s = (from[i] + a4) << 13;
      const d = (from[i] - a4) << 13;
      const [b0, b3, b1, b2] = [s + e3, s - e3, d + e2, d - e2];
      const z5 = (a7 + a3 + a5 + a1) * 9633;
      const z1 = (a7 + a1) * -7373;
      const z2 = (a5 + a3) * -20995;
      const z3 = (a7 + a3) * -16069 + z5;
      const z4 = (a5 + a1) * -3196 + z5;
      const o0 = a7 * 2446 + z1 + z3;
      const o1 = a5 * 16819 + z2 + z4;
      const o2 = a3 * 25172 + z2 + z3;
      const o3 = a1 * 12299 + z1 + z4;
      if (pass === 0) {
        w[i] = (b0 + o3 + 1024) >> 11;
        w[i + 56] = (b0 - o3 + 1024) >> 11;
        w[i + 8] = (b1 + o2 + 1024) >> 11;
        w[i + 48] = (b1 - o2 + 1024) >> 11;
        w[i + 16] = (b2 + o1 + 1024) >> 11;
        w[i + 40] = (b2 - o1 + 1024) >> 11;
        w[i + 24] = (b3 + o0 + 1024) >> 11;
        w[i + 32] = (b3 - o0 + 1024) >> 11;
      } else {
        const o = to + n * stride;
        out[o] = ((b0 + o3 + 131072) >> 18) + 128;
        out[o + 7] = ((b0 - o3 + 131072) >> 18) + 128;
        out[o + 1] = ((b1 + o2 + 131072) >> 18) + 128;
        out[o + 6] = ((b1 - o2 + 131072) >> 18) + 128;
        out[o + 2] = ((b2 + o1 + 131072) >> 18) + 128;
        out[o + 5] = ((b2 - o1 + 131072) >> 18) + 128;
        out[o + 3] = ((b3 + o0 + 131072) >> 18) + 128;
        out[o + 4] = ((b3 - o0 + 131072) >> 18) + 128;
      }
    }
  }
}

/** How the values are to be taken: as colours, as luma and chroma, or as the stream says. */
export type Colours = "rgb" | "ycc" | undefined;

/**
 * The pixels of `width` × `height` from `at` in `b`, a channel after the
 * other for each pixel: `head.parts.length` of them, colours put back.
 */
export function decodeJpegPixels(head: JpegHead, b: Uint8Array, at: number, width: number, height: number, colours?: Colours): Uint8Array {
  const { parts, interval } = head;
  const [mw, mh] = mcuOf(head);
  const [across, down] = [Math.ceil(width / mw), Math.ceil(height / mh)];
  const planes = parts.map((c) => ({ c, stride: across * c.h * 8, data: new Uint8ClampedArray(across * c.h * 8 * down * c.v * 8), last: 0, q: head.quant[c.quant], dc: head.dc[c.dc], ac: head.ac[c.ac] }));
  if (planes.some((p) => p.q === undefined || p.dc === undefined || p.ac === undefined)) throw new Error("a JPEG block's tables are missing");
  let [buffer, have] = [0, 0];
  const fill = () => {
    while (have <= 24) {
      let v = at < b.length ? b[at] : 0;
      if (v === 0xff) {
        if (b[at + 1] === 0) at += 2;
        else v = 0;
      } else ++at;
      buffer = (buffer << 8) | v;
      have += 8;
    }
  };
  const code = (t: Huffman): number => {
    if (have < 16) fill();
    const f = t.fast[(buffer >>> (have - 9)) & 511];
    if (f !== 0) {
      have -= f >> 8;
      return f & 255;
    }
    for (let n = 10; n <= 16; ++n) {
      const c = (buffer >>> (have - n)) & ((1 << n) - 1);
      if (c <= t.high[n] && c >= t.low[n]) {
        have -= n;
        return t.values[t.from[n] + c - t.low[n]];
      }
    }
    throw new Error("the JPEG data is damaged");
  };
  const signed = (n: number): number => {
    if (n === 0) return 0;
    if (have < n) fill();
    have -= n;
    const v = (buffer >>> have) & ((1 << n) - 1);
    return v < 1 << (n - 1) ? v - (1 << n) + 1 : v;
  };
  const [block, work] = [new Int32Array(64), new Int32Array(64)];
  for (let i = 0; i < across * down; ++i) {
    if (interval > 0 && i > 0 && i % interval === 0) {
      have = buffer = 0;
      while (at + 1 < b.length && !(b[at] === 0xff && b[at + 1] >= 0xd0 && b[at + 1] <= 0xd7)) ++at;
      at += 2;
      for (const p of planes) p.last = 0;
    }
    const mx = i % across;
    const my = (i - mx) / across;
    for (const p of planes) {
      for (let v = 0; v < p.c.v; ++v) {
        for (let h = 0; h < p.c.h; ++h) {
          block.fill(0);
          p.last += signed(code(p.dc));
          block[0] = p.last * p.q[0];
          for (let k = 1; k < 64; ++k) {
            const rs = code(p.ac);
            const size = rs & 15;
            if (size === 0) {
              if (rs !== 0xf0) break;
              k += 15;
              continue;
            }
            k += rs >> 4;
            const value = signed(size);
            if (k < 64) block[ZIGZAG[k]] = value * p.q[ZIGZAG[k]];
          }
          inverseDct(block, work, p.data, ((my * p.c.v + v) * p.stride + mx * p.c.h + h) * 8, p.stride);
        }
      }
    }
  }
  const n = parts.length;
  const out = new Uint8Array(width * height * n);
  const [hm, vm] = [mw / 8, mh / 8];
  const rows = planes.map((p) => spread(p.data, p.stride, Math.ceil((width * p.c.h) / hm), Math.ceil((height * p.c.v) / vm), hm / p.c.h, vm / p.c.v));
  const ycc = n === 3 && (colours === undefined ? (head.transform ?? (String.fromCharCode(...parts.map((c) => c.id)) === "RGB" ? 0 : 1)) !== 0 : colours === "ycc");
  for (let y = 0, o = 0; y < height; ++y) {
    const lines = rows.map((row) => row(y));
    if (!ycc) {
      for (let x = 0; x < width; ++x) for (let k = 0; k < n; ++k) out[o++] = lines[k][x];
      continue;
    }
    const [l, cb, cr] = lines;
    for (let x = 0; x < width; ++x, o += 3) yccToRgb(l[x], cb[x], cr[x], out, o);
  }
  return out;
}

/** Luma and chroma as red, green, blue, in libjpeg's fixed point. */
export function yccToRgb(y: number, cb: number, cr: number, out: Uint8Array, o: number): void {
  const [u, v] = [cb - 128, cr - 128];
  const r = y + ((91881 * v + 32768) >> 16);
  const g = y + ((-22554 * u - 46802 * v + 32768) >> 16);
  const b = y + ((116130 * u + 32768) >> 16);
  out[o] = r < 0 ? 0 : r > 255 ? 255 : r;
  out[o + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
  out[o + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
}

/** A plane's rows at the picture's size: chroma held at half is spread as libjpeg's "fancy" way does, three parts the nearer value to one of the next. */
function spread(p: Uint8ClampedArray, stride: number, wide: number, tall: number, sx: number, sy: number): (y: number) => ArrayLike<number> {
  if (sx === 1 && sy === 1) return (y) => p.subarray(y * stride, y * stride + stride);
  const line = new Uint8Array(wide * sx);
  // (It smooths halves along x, or along both, and only where three values or more are across.)
  const smooth = (sx === 2 && (sy === 1 || sy === 2) && wide > 2) || (sx === 1 && sy === 2);
  if (!smooth) {
    return (y) => {
      const from = Math.floor(y / sy) * stride;
      for (let x = 0; x < line.length; ++x) line[x] = p[from + Math.floor(x / sx)];
      return line;
    };
  }
  if (sy === 1) {
    return (y) => {
      const r = y * stride;
      for (let i = 0; i < wide; ++i) {
        const v = 3 * p[r + i];
        line[2 * i] = i === 0 ? p[r] : (v + p[r + i - 1] + 1) >> 2;
        line[2 * i + 1] = i === wide - 1 ? p[r + i] : (v + p[r + i + 1] + 2) >> 2;
      }
      return line;
    };
  }
  const near = (y: number): [number, number] => {
    const r = y >> 1;
    return [r * stride, Math.max(0, Math.min(tall - 1, (y & 1) === 0 ? r - 1 : r + 1)) * stride];
  };
  if (sx === 1) {
    return (y) => {
      const [r, s] = near(y);
      const half = (y & 1) === 0 ? 1 : 2;
      for (let i = 0; i < wide; ++i) line[i] = (3 * p[r + i] + p[s + i] + half) >> 2;
      return line;
    };
  }
  return (y) => {
    const [r, s] = near(y);
    let before = 0;
    let now = 3 * p[r] + p[s];
    for (let i = 0; i < wide; ++i) {
      const after = i + 1 < wide ? 3 * p[r + i + 1] + p[s + i + 1] : 0;
      line[2 * i] = i === 0 ? (4 * now + 8) >> 4 : (3 * now + before + 8) >> 4;
      line[2 * i + 1] = i === wide - 1 ? (4 * now + 7) >> 4 : (3 * now + after + 7) >> 4;
      before = now;
      now = after;
    }
    return line;
  };
}
