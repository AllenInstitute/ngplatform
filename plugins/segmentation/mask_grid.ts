/**
 * A mask (the voxels of a label volume that hold one segment, or any) as asked for on another image's grid: which
 * voxels of a box of that grid are inside it. Pure; ./mask_worker.ts holds one per masked image.
 *
 * It keeps the label volume's chunks (64³), each empty (absent), full (`true`) or a byte a voxel, and coarser levels
 * of them where a voxel is inside if any of the 2 × 2 × 2 below it is. The rule, so that no tissue is cut:
 *
 * - an image voxel about as large as the mask's, or larger, is inside when any mask voxel it touches is;
 * - a finer one, when the mask interpolated at its centre is at least a half (so the edge is smooth, not in steps).
 */
import type { Vec3 } from "./kernels.js";

/** A chunk's side, in voxels (the label volume's). */
export const MASK_CHUNK = 64;
const S = MASK_CHUNK;
const S3 = S * S * S;

export type MaskChunk = true | Uint8Array;

/** A chunk of labels as the mask's: the voxels holding `value` (0: any label); undefined when there are none. */
export function maskChunkOf(labels: ArrayLike<number> | undefined, value: number): MaskChunk | undefined {
  if (labels === undefined) return undefined;
  const out = new Uint8Array(S3);
  let n = 0;
  for (let i = 0; i < S3; ++i) if (value === 0 ? labels[i] !== 0 : labels[i] === value) (out[i] = 1), ++n;
  return n === 0 ? undefined : n === S3 ? true : out;
}

/** Which voxels of a box are inside: none, all, or a byte each (x fastest). */
export type Coverage = "none" | "all" | Uint8Array;

/** An image voxel this large against the mask's (along any axis), or larger, is inside when it touches the mask. */
const TOUCH = 0.75;
const EPS = 1e-3;

export class MaskGrid {
  /** Chunks by level (0: the label volume's own), by key. */
  private readonly levels: Map<number, MaskChunk | null>[] = [new Map()];

  constructor(readonly size: Vec3) {
    let n = Math.max(...size);
    while ((n = Math.ceil(n / 2)) >= 1 && this.levels.length < 12) {
      this.levels.push(new Map());
      if (n === 1) break;
    }
  }

  /** A level's size, in voxels. */
  private sizeOf(level: number): Vec3 {
    return this.size.map((v) => Math.ceil(v / 2 ** level)) as Vec3;
  }

  private key(level: number, c: ArrayLike<number>): number {
    const g = this.sizeOf(level).map((v) => Math.ceil(v / S));
    return c[0] + g[0] * (c[1] + g[1] * c[2]);
  }

  /** Puts a chunk of the label volume in (undefined: nothing inside there any more). */
  set(c: Vec3, chunk: MaskChunk | undefined): void {
    const k = this.key(0, c);
    if (chunk === undefined) this.levels[0].delete(k);
    else this.levels[0].set(k, chunk);
    for (let l = 1; l < this.levels.length; ++l) this.levels[l].delete(this.key(l, c.map((v) => v >> l)));
  }

  get empty(): boolean {
    return this.levels[0].size === 0;
  }

  private chunk(level: number, cx: number, cy: number, cz: number): MaskChunk | undefined {
    const n = this.sizeOf(level);
    if (cx < 0 || cy < 0 || cz < 0 || cx * S >= n[0] || cy * S >= n[1] || cz * S >= n[2]) return undefined;
    const k = this.key(level, [cx, cy, cz]);
    const known = this.levels[level].get(k);
    if (known !== undefined || level === 0) return known ?? undefined;
    let out: Uint8Array | undefined;
    let full = 0;
    const H = S / 2;
    for (let child = 0; child < 8; ++child) {
      const o = [child & 1, (child >> 1) & 1, (child >> 2) & 1];
      const below = this.chunk(level - 1, 2 * cx + o[0], 2 * cy + o[1], 2 * cz + o[2]);
      if (below === undefined) continue;
      out ??= new Uint8Array(S3);
      if (below === true) ++full;
      for (let z = 0; z < H; ++z)
        for (let y = 0; y < H; ++y)
          for (let x = 0; x < H; ++x) {
            const to = o[0] * H + x + S * (o[1] * H + y + S * (o[2] * H + z));
            if (below === true) {
              out[to] = 1;
              continue;
            }
            const i = 2 * x + S * (2 * y + S * 2 * z);
            const j = i + S * S;
            out[to] = below[i] | below[i + 1] | below[i + S] | below[i + S + 1] | below[j] | below[j + 1] | below[j + S] | below[j + S + 1];
          }
    }
    const made: MaskChunk | null = full === 8 ? true : (out ?? null);
    this.levels[level].set(k, made);
    return made ?? undefined;
  }

  /** A level's box lo … hi (exclusive; what lies past the grid is outside), a byte a voxel; or "none" or "all". */
  private box(level: number, lo: Vec3, hi: Vec3): Coverage {
    const n = hi.map((v, k) => v - lo[k]);
    const total = n[0] * n[1] * n[2];
    let out: Uint8Array | undefined;
    let count = 0;
    for (let cz = Math.floor(lo[2] / S); cz * S < hi[2]; ++cz)
      for (let cy = Math.floor(lo[1] / S); cy * S < hi[1]; ++cy)
        for (let cx = Math.floor(lo[0] / S); cx * S < hi[0]; ++cx) {
          const c = this.chunk(level, cx, cy, cz);
          if (c === undefined) continue;
          out ??= new Uint8Array(total);
          const a = [cx * S, cy * S, cz * S].map((v, k) => Math.max(v, lo[k]));
          const b = [cx * S, cy * S, cz * S].map((v, k) => Math.min(v + S, hi[k]));
          for (let z = a[2]; z < b[2]; ++z)
            for (let y = a[1]; y < b[1]; ++y) {
              const to = a[0] - lo[0] + n[0] * (y - lo[1] + n[1] * (z - lo[2]));
              if (c === true) {
                out.fill(1, to, to + b[0] - a[0]);
                count += b[0] - a[0];
                continue;
              }
              const from = a[0] - cx * S + S * (y - cy * S + S * (z - cz * S));
              for (let x = 0; x < b[0] - a[0]; ++x) count += out[to + x] = c[from + x];
            }
        }
    return count === 0 ? "none" : count === total ? "all" : out!;
  }

  /**
   * Which voxels of an image's box (from `lo`, `n` voxels) are inside. `toMask`: the image's voxel indices to the
   * label volume's (4 × 4, row-major; any turn, scale and shift).
   */
  coverage(toMask: ArrayLike<number>, lo: Vec3, n: Vec3): Coverage {
    // How far an image voxel reaches along each of the mask's axes.
    const reach = [0, 1, 2].map((k) => Math.abs(toMask[4 * k]) + Math.abs(toMask[4 * k + 1]) + Math.abs(toMask[4 * k + 2])) as Vec3;
    const touch = Math.max(...reach) >= TOUCH;
    // The mask's level with voxels no larger than the image's.
    const level = touch ? Math.min(this.levels.length - 1, Math.max(0, Math.floor(Math.log2(Math.min(...reach)) + 0.01))) : 0;
    const f = 1 / 2 ** level;
    // Image voxel to that level's voxel: (x + ½) f − ½.
    const m = new Float64Array(12);
    for (let k = 0; k < 3; ++k) {
      for (let j = 0; j < 3; ++j) m[4 * k + j] = toMask[4 * k + j] * f;
      m[4 * k + 3] = (toMask[4 * k + 3] + 0.5) * f - 0.5;
    }
    const half = touch ? reach.map((r) => (r * f) / 2 + 0.5 - EPS) : [1, 1, 1];
    const start = [0, 1, 2].map((k) => m[4 * k] * lo[0] + m[4 * k + 1] * lo[1] + m[4 * k + 2] * lo[2] + m[4 * k + 3]);
    const blo = [0, 0, 0] as Vec3;
    const bhi = [0, 0, 0] as Vec3;
    const top = this.sizeOf(level);
    for (let k = 0; k < 3; ++k) {
      let a = start[k];
      let b = start[k];
      for (let j = 0; j < 3; ++j) {
        const d = m[4 * k + j] * (n[j] - 1);
        if (d < 0) a += d;
        else b += d;
      }
      blo[k] = Math.floor(a - half[k]) - 1;
      bhi[k] = Math.ceil(b + half[k]) + 2;
      if (bhi[k] <= 0 || blo[k] >= top[k]) return "none";
    }
    const box = this.box(level, blo, bhi);
    if (typeof box === "string") return box;
    const bn = bhi.map((v, k) => v - blo[k]);
    const Y = bn[0];
    const Z = bn[0] * bn[1];
    const out = new Uint8Array(n[0] * n[1] * n[2]);
    let count = 0;
    let i = 0;
    const p = [0, 0, 0];
    for (let z = 0; z < n[2]; ++z)
      for (let y = 0; y < n[1]; ++y) {
        for (let k = 0; k < 3; ++k) p[k] = start[k] - blo[k] + m[4 * k + 1] * y + m[4 * k + 2] * z;
        for (let x = 0; x < n[0]; ++x, ++i) {
          const u = p[0] + m[0] * x;
          const v = p[1] + m[4] * x;
          const w = p[2] + m[8] * x;
          let inside = 0;
          if (touch) {
            const x1 = Math.floor(u + half[0]);
            const y1 = Math.floor(v + half[1]);
            const z1 = Math.floor(w + half[2]);
            for (let c = Math.ceil(w - half[2]); c <= z1 && !inside; ++c)
              for (let b = Math.ceil(v - half[1]); b <= y1 && !inside; ++b)
                for (let a = Math.ceil(u - half[0]); a <= x1 && !inside; ++a) inside = box[a + Y * b + Z * c];
          } else {
            const a = Math.floor(u);
            const b = Math.floor(v);
            const c = Math.floor(w);
            const fu = u - a;
            const fv = v - b;
            const fw = w - c;
            const at = a + Y * b + Z * c;
            const near = (q: number) => (box[q] * (1 - fu) + box[q + 1] * fu) * (1 - fv) + (box[q + Y] * (1 - fu) + box[q + Y + 1] * fu) * fv;
            inside = near(at) * (1 - fw) + near(at + Z) * fw >= 0.5 - EPS ? 1 : 0;
          }
          count += out[i] = inside;
        }
      }
    return count === 0 ? "none" : count === out.length ? "all" : out;
  }
}

/**
 * The value shown outside the mask: the end of the image's range on the background's side, so that between the edge
 * and it no value of the tissue is passed through (a render would show those as a skin). `inside` and `outside`:
 * the middle values either side of the mask's edge. Bright tissue has 0 outside when all values are above it: black in
 * the sections whatever their contrast (a render takes it as the bottom of its range).
 */
export function hiddenValue(range: readonly [number, number], inside: number, outside: number, type: string): number {
  const v = outside > inside ? range[1] : Math.min(0, range[0]);
  const limits: Record<string, [number, number]> = { uint8: [0, 255], int8: [-128, 127], uint16: [0, 65535], int16: [-32768, 32767], uint32: [0, 4294967295], int32: [-2147483648, 2147483647] };
  const l = limits[type];
  if (l === undefined) return v;
  return Math.min(l[1], Math.max(l[0], outside > inside ? Math.ceil(v) : Math.floor(v)));
}

/** The middle value of numbers (NaN left out); undefined for none. */
export function middle(values: number[]): number | undefined {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return v.length ? v[v.length >> 1] : undefined;
}
