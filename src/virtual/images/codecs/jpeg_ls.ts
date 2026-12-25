/**
 * JPEG-LS (ITU-T T.87): lossless, and near-lossless to a stated error, 2 to
 * 16 bits, its colours in scans of their own, line by line, or side by side.
 */
import type { Decoded } from "./jpeg.js";

/** Run lengths' code orders (T.87, A.7.1). */
const J = [0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 9, 10, 11, 12, 13, 14, 15];

/** The scan's bits: after a byte of ones, the next holds seven. */
class Bits {
  private buffer = 0;
  private have = 0;
  private stuffed = false;
  constructor(
    private readonly b: Uint8Array,
    public at: number,
  ) {}
  bit(): number {
    if (this.have === 0) {
      const v = this.at < this.b.length ? this.b[this.at] : 0;
      // A marker: nothing more comes.
      if (this.stuffed && v > 127) {
        this.buffer = 0;
        this.have = 8;
        this.stuffed = false;
        --this.at;
        this.ended = true;
      } else if (this.ended) {
        this.buffer = 0;
        this.have = 8;
      } else {
        this.buffer = v;
        this.have = this.stuffed ? 7 : 8;
        this.stuffed = v === 0xff;
        ++this.at;
      }
    }
    return (this.buffer >> --this.have) & 1;
  }
  private ended = false;
  take(n: number): number {
    let v = 0;
    for (let i = 0; i < n; ++i) v = v * 2 + this.bit();
    return v;
  }
}

export function decodeJpegLs(b: Uint8Array): Decoded {
  const word = (at: number) => (b[at] << 8) | b[at + 1];
  let [width, height, bits, samples] = [0, 0, 0, 0];
  let ids: number[] = [];
  let given: number[] | undefined;
  let transform: number | undefined;
  let data = new Uint16Array(0);
  let at = 2;
  if (word(0) !== 0xffd8) throw new Error("not a JPEG-LS image");
  while (at + 4 <= b.length) {
    if (b[at] !== 0xff || b[at + 1] === 0xff || b[at + 1] < 0xc0) {
      ++at;
      continue;
    }
    const marker = b[at + 1];
    if (marker === 0xd9) break;
    const p = at + 4;
    const end = at + 2 + word(at + 2);
    if (marker === 0xf7) {
      [bits, height, width, samples] = [b[p], word(p + 1), word(p + 3), b[p + 5]];
      ids = Array.from({ length: samples }, (_v, i) => b[p + 6 + 3 * i]);
      data = new Uint16Array(width * height * samples);
    } else if (marker === 0xf8 && b[p] === 1) given = [word(p + 1), word(p + 3), word(p + 5), word(p + 7), word(p + 9)];
    else if (marker === 0xf8) throw new Error("JPEG-LS with tables of its own is not read");
    else if (marker === 0xee && String.fromCharCode(...b.subarray(p, p + 5)) === "Adobe") transform = b[p + 11];
    else if (marker === 0xe8 && String.fromCharCode(...b.subarray(p, p + 4)) === "mrfx" && b[p + 4] !== 0) throw new Error("JPEG-LS with HP's colour transform is not read");
    else if (marker === 0xda) {
      const n = b[p];
      const which = Array.from({ length: n }, (_v, i) => ids.indexOf(b[p + 1 + 2 * i]));
      const [near, mode] = [b[p + 1 + 2 * n], b[p + 2 + 2 * n]];
      const s = new Bits(b, end);
      scan(s, data, width, height, samples, which, bits, near, mode, given);
      at = s.at;
      continue;
    }
    at = end;
  }
  if (samples === 0) throw new Error("the JPEG-LS image holds no picture");
  return { width, height, samples, bits, transform, data };
}

function scan(s: Bits, data: Uint16Array, width: number, height: number, samples: number, which: number[], bits: number, near: number, mode: number, given: number[] | undefined): void {
  const most = given?.[0] || 2 ** bits - 1;
  // Thresholds (C.2.4.1.1).
  const clamp = (v: number, least: number) => (v > most || v < least ? least : v);
  const f = most >= 128 ? Math.floor((Math.min(most, 4095) + 128) / 256) : Math.floor(256 / (most + 1));
  const usual = most >= 128
    ? (() => {
        const t1 = clamp(f * (3 - 2) + 2 + 3 * near, near + 1);
        const t2 = clamp(f * (7 - 3) + 3 + 5 * near, t1);
        return [t1, t2, clamp(f * (21 - 4) + 4 + 7 * near, t2)];
      })()
    : (() => {
        const t1 = clamp(Math.max(2, Math.floor(3 / f) + 3 * near), near + 1);
        const t2 = clamp(Math.max(3, Math.floor(7 / f) + 5 * near), t1);
        return [t1, t2, clamp(Math.max(4, Math.floor(21 / f) + 7 * near), t2)];
      })();
  const [t1, t2, t3] = [given?.[1] || usual[0], given?.[2] || usual[1], given?.[3] || usual[2]];
  const reset = given?.[4] || 64;
  const step = 2 * near + 1;
  const range = Math.floor((most + 2 * near) / step) + 1;
  const qbits = Math.ceil(Math.log2(range));
  const bpp = Math.max(2, Math.ceil(Math.log2(most + 1)));
  const limit = 2 * (bpp + Math.max(8, bpp));
  // The gradients' classes, and by class: size, bias, correction, count (365 of them, and two for runs that end).
  const quantised = (d: number) => (d <= -t3 ? -4 : d <= -t2 ? -3 : d <= -t1 ? -2 : d < -near ? -1 : d <= near ? 0 : d < t1 ? 1 : d < t2 ? 2 : d < t3 ? 3 : 4);
  const A = new Float64Array(367).fill(Math.max(2, Math.floor((range + 32) / 64)));
  const B = new Int32Array(365);
  const C = new Int32Array(365);
  const N = new Int32Array(367).fill(1);
  const Nn = new Int32Array(2);
  const golomb = (k: number, longest: number) => {
    let q = 0;
    while (s.bit() === 0) if (++q > longest) throw new Error("the JPEG-LS data is damaged");
    return q < longest - qbits - 1 ? q * 2 ** k + s.take(k) : s.take(qbits) + 1;
  };
  const fix = (v: number) => {
    // Within the error allowed, and round the range's ends.
    let x = v;
    if (x < -near) x += range * step;
    else if (x > most + near) x -= range * step;
    return x < 0 ? 0 : x > most ? most : x;
  };
  /** A value that is no part of a run, from those before it, above it, and above that one. */
  const regular = (q: number, sign: number, a: number, bb: number, c: number): number => {
    const guess0 = c >= Math.max(a, bb) ? Math.min(a, bb) : c <= Math.min(a, bb) ? Math.max(a, bb) : a + bb - c;
    const guess = Math.max(0, Math.min(most, guess0 + sign * C[q]));
    let k = 0;
    while (N[q] * 2 ** k < A[q]) ++k;
    const m = golomb(k, limit);
    let e = m & 1 ? -Math.floor((m + 1) / 2) : m / 2;
    if (near === 0 && k === 0 && 2 * B[q] <= -N[q]) e = -(e + 1);
    B[q] += e * step;
    A[q] += Math.abs(e);
    if (N[q] === reset) {
      A[q] = Math.floor(A[q] / 2);
      B[q] >>= 1;
      N[q] >>= 1;
    }
    ++N[q];
    if (B[q] <= -N[q]) {
      B[q] = Math.max(B[q] + N[q], 1 - N[q]);
      if (C[q] > -128) --C[q];
    } else if (B[q] > 0) {
      B[q] = Math.min(B[q] - N[q], 0);
      if (C[q] < 127) ++C[q];
    }
    return fix(guess + sign * e * step);
  };
  /** The value that ends a run: of `type` 1 where the one before and the one above are the same (never, for colours side by side). */
  const interrupted = (a: number, bb: number, index: number, type: number): number => {
    const q = 365 + type;
    const temp = A[q] + (type ? N[q] >> 1 : 0);
    let k = 0;
    while (N[q] * 2 ** k < temp) ++k;
    const m = golomb(k, limit - J[index] - 1);
    // Undone as it was mapped (A.7.2.2): whether the odd ones are the negative ones depends on the class.
    const t = m + type;
    const map = t & 1;
    let e = Math.floor((t + map) / 2);
    if ((k !== 0 || 2 * Nn[type] >= N[q]) === (map === 1)) e = -e;
    if (e < 0) ++Nn[type];
    A[q] += Math.floor((m + 1 - type) / 2);
    if (N[q] === reset) {
      A[q] = Math.floor(A[q] / 2);
      N[q] >>= 1;
      Nn[type] >>= 1;
    }
    ++N[q];
    return type ? fix(a + e * step) : fix(bb + (bb >= a ? 1 : -1) * e * step);
  };
  const parts = which.length;
  const lines = which.map(() => [new Int32Array(width + 2), new Int32Array(width + 2)]);
  const runs = new Int32Array(parts);
  const gradients = (own: Int32Array, above: Int32Array, x: number) => {
    const [a, bb, c, d] = [own[x - 1], above[x], above[x - 1], above[x + 1]];
    return 81 * quantised(d - bb) + 9 * quantised(bb - c) + quantised(c - a);
  };
  /** How many of the `left` places repeat the last value, and whether the run ended before the line did. */
  const run = (left: number, i: number): [number, boolean] => {
    let n = 0;
    while (s.bit() === 1) {
      const block = 1 << J[runs[i]];
      if (block <= left - n && runs[i] < 31) ++runs[i];
      n = Math.min(left, n + block);
      if (n === left) return [n, false];
    }
    n += s.take(J[runs[i]]);
    if (n >= left) throw new Error("the JPEG-LS data is damaged");
    return [n, true];
  };
  const context = (q: number): [number, number] => (q < 0 ? [-q, -1] : [q, 1]);
  for (let y = 0; y < height; ++y) {
    for (const l of lines) {
      const above = l[y & 1];
      const own = l[1 - (y & 1)];
      // The line's surroundings: past its end the last value; before it the first of the line above (and of the one above that).
      above[width + 1] = above[width];
      own[0] = above[1];
    }
    if (mode === 2 && parts > 1) {
      for (let x = 1; x <= width; ) {
        const q = lines.map((l) => gradients(l[1 - (y & 1)], l[y & 1], x));
        if (q.some((v) => v !== 0)) {
          lines.forEach((l, k) => {
            const [above, own] = [l[y & 1], l[1 - (y & 1)]];
            const [c, sign] = context(q[k]);
            own[x] = regular(c, sign, own[x - 1], above[x], above[x - 1]);
          });
          ++x;
          continue;
        }
        const [n, ended] = run(width + 1 - x, 0);
        for (const l of lines) l[1 - (y & 1)].fill(l[1 - (y & 1)][x - 1], x, x + n);
        x += n;
        if (!ended) break;
        for (const l of lines) {
          const [above, own] = [l[y & 1], l[1 - (y & 1)]];
          own[x] = interrupted(own[x - 1], above[x], runs[0], 0);
        }
        if (runs[0] > 0) --runs[0];
        ++x;
      }
    } else {
      lines.forEach((l, k) => {
        const [above, own] = [l[y & 1], l[1 - (y & 1)]];
        for (let x = 1; x <= width; ) {
          const q = gradients(own, above, x);
          if (q !== 0) {
            const [c, sign] = context(q);
            own[x] = regular(c, sign, own[x - 1], above[x], above[x - 1]);
            ++x;
            continue;
          }
          const [n, ended] = run(width + 1 - x, k);
          own.fill(own[x - 1], x, x + n);
          x += n;
          if (!ended) break;
          own[x] = interrupted(own[x - 1], above[x], runs[k], Math.abs(own[x - 1] - above[x]) <= near ? 1 : 0);
          if (runs[k] > 0) --runs[k];
          ++x;
        }
      });
    }
    lines.forEach((l, k) => {
      const own = l[1 - (y & 1)];
      for (let x = 0, to = y * width * samples + which[k]; x < width; ++x, to += samples) data[to] = own[x + 1];
    });
  }
}
