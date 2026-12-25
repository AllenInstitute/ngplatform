/**
 * Superpixels of a section of the image: patches of about one size that
 * follow its edges, for the brush to paint whole (SLIC, Achanta and others
 * 2012: k-means on brightness and place, each patch's middle looking only
 * near itself).  Their middles begin on a grid fixed to the volume, and a
 * tile of them is worked out at a time with patches round it, so a patch is
 * the same whichever part of it the pointer comes to.
 */
import type { ImageBlock, Vec3 } from "./kernels.js";
import { blur } from "./edge.js";
import type { Mask } from "./quick_select.js";
import { sectionAxes } from "./sam.js";

/** Patches along a tile's side, and those worked out with it on each side. */
const TILE = 4;
const MARGIN = 2;
const ROUNDS = 8;
/** What a patch gives up its shape for: this much of the values' spread counts as much as a whole patch's width. */
const LOOSE = 0.35;
/** A patch's sides, in voxels: smaller is no patch, larger is slow. */
export const PATCH: [number, number] = [3, 64];

interface Tile {
  /** The section's first voxel along its two axes, and its size. */
  lo: [number, number];
  size: [number, number];
  /** Each voxel's patch; -1 where the image has no value. */
  patch: Int32Array;
}

/** The patches of a section's values (`size` of them, the first at `lo` in the volume), of `cell` voxels each way. */
export function patches(raw: Float32Array, size: [number, number], lo: [number, number], cell: [number, number]): Int32Array {
  const [nu, nw] = size;
  let [sum, squares, known] = [0, 0, 0];
  for (let i = 0; i < nu * nw; ++i) {
    const v = raw[i];
    if (v !== v) continue;
    sum += v;
    squares += v * v;
    ++known;
  }
  // A little of the noise taken out first, or it breaks the patches up.
  const values = blur(raw.map((v) => (v === v ? v : sum / known)), [nu, nw, 1], Math.min(1.5, Math.min(...cell) / 10));
  const spread = LOOSE * Math.sqrt(Math.max(0, squares / known - (sum / known) ** 2)) || 1;
  // Middles: u, w and value of each, on the volume's grid of cells.
  const middles: [number, number, number][] = [];
  const first = [0, 1].map((k) => Math.floor(lo[k] / cell[k]));
  const last = [0, 1].map((k) => Math.floor((lo[k] + size[k] - 1) / cell[k]));
  for (let j = first[1]; j <= last[1]; ++j) {
    for (let i = first[0]; i <= last[0]; ++i) {
      const u = Math.max(0, Math.min(nu - 1, (i + 0.5) * cell[0] - 0.5 - lo[0]));
      const w = Math.max(0, Math.min(nw - 1, (j + 0.5) * cell[1] - 0.5 - lo[1]));
      const v = values[Math.round(u) + nu * Math.round(w)];
      middles.push([u, w, v]);
    }
  }
  const patch = new Int32Array(nu * nw);
  const near = new Float64Array(nu * nw);
  for (let round = 0; round < ROUNDS; ++round) {
    patch.fill(-1);
    near.fill(Infinity);
    middles.forEach(([mu, mw, mv], m) => {
      const [u0, u1] = [Math.max(0, Math.ceil(mu - cell[0])), Math.min(nu - 1, Math.floor(mu + cell[0]))];
      const [w0, w1] = [Math.max(0, Math.ceil(mw - cell[1])), Math.min(nw - 1, Math.floor(mw + cell[1]))];
      for (let w = w0; w <= w1; ++w) {
        const dw = ((w - mw) / cell[1]) ** 2;
        for (let u = u0, i = u0 + nu * w; u <= u1; ++u, ++i) {
          const d = dw + ((u - mu) / cell[0]) ** 2 + ((values[i] - mv) / spread) ** 2;
          if (d < near[i]) {
            near[i] = d;
            patch[i] = m;
          }
        }
      }
    });
    const total = middles.map(() => [0, 0, 0, 0]);
    for (let i = 0; i < patch.length; ++i) {
      if (patch[i] < 0) continue;
      const t = total[patch[i]];
      t[0] += i % nu;
      t[1] += Math.floor(i / nu);
      t[2] += values[i];
      ++t[3];
    }
    total.forEach(([u, w, v, n], m) => n > 0 && (middles[m] = [u / n, w / n, v / n]));
  }
  for (let i = 0; i < patch.length; ++i) if (raw[i] !== raw[i]) patch[i] = -1;
  return joined(patch, nu, (cell[0] * cell[1]) / 4);
}

/** The patches made whole: each part that hangs together a patch of its own, and those of fewer than `least` voxels given to one beside them. */
function joined(patch: Int32Array, nu: number, least: number): Int32Array {
  const out = new Int32Array(patch.length).fill(-1);
  const part: number[] = [];
  let count = 0;
  for (let seed = 0; seed < patch.length; ++seed) {
    if (patch[seed] < 0 || out[seed] >= 0) continue;
    part.length = 0;
    part.push(seed);
    out[seed] = count;
    let beside = -1;
    for (let k = 0; k < part.length; ++k) {
      const i = part[k];
      const u = i % nu;
      for (const j of [u > 0 ? i - 1 : -1, u < nu - 1 ? i + 1 : -1, i - nu, i + nu]) {
        if (j < 0 || j >= patch.length) continue;
        if (out[j] < 0 && patch[j] === patch[i]) {
          out[j] = count;
          part.push(j);
        } else if (out[j] >= 0 && out[j] !== count) beside = out[j];
      }
    }
    if (part.length < least && beside >= 0) for (const i of part) out[i] = beside;
    else ++count;
  }
  return out;
}

/** Whether a mask has a voxel in it. */
export function holds(mask: Mask, voxel: Vec3): boolean {
  const [x, y, z] = voxel.map((v, k) => v - mask.lo[k]);
  const [a, b, c] = mask.size;
  return x >= 0 && y >= 0 && z >= 0 && x < a && y < b && z < c && mask.data[x + a * (y + b * z)] === 1;
}

/** The superpixels of one image over a label grid: the patch at a voxel, its tile worked out when first asked for. */
export class Superpixels {
  private readonly tiles = new Map<string, Promise<Tile | undefined>>();

  /** `read`: the image's values over a box of label voxels (cut to the volume). */
  constructor(private readonly read: (lo: Vec3, hi: Vec3) => Promise<ImageBlock | undefined>) {}

  /** The patch at a voxel in its section along `axis`, `cell` voxels each way; undefined where there is no image. */
  async at(voxel: Vec3, axis: number, cell: Vec3): Promise<Mask | undefined> {
    const [u, w] = sectionAxes(axis);
    const sides = [u, w].map((k) => Math.max(PATCH[0], Math.min(PATCH[1], Math.round(cell[k])))) as [number, number];
    const place = [u, w].map((k, i) => Math.floor(voxel[k] / (TILE * sides[i])));
    const id = [axis, voxel[axis], ...sides, ...place].join();
    let tile = this.tiles.get(id);
    if (tile === undefined) {
      tile = this.tile(axis, voxel[axis], sides, place);
      this.tiles.set(id, tile);
      // One that failed is asked for again; the oldest goes.
      tile.catch(() => this.tiles.delete(id));
      if (this.tiles.size > 24) this.tiles.delete(this.tiles.keys().next().value!);
    }
    const t = await tile;
    if (t === undefined) return undefined;
    const [x, y] = [voxel[u] - t.lo[0], voxel[w] - t.lo[1]];
    const own = t.patch[x + t.size[0] * y];
    if (own === undefined || own < 0 || x < 0 || y < 0 || x >= t.size[0]) return undefined;
    // Cut to the box it is in.
    const whole = Uint8Array.from(t.patch, (p) => (p === own ? 1 : 0));
    const [lo, hi] = [[t.size[0], t.size[1]], [0, 0]];
    whole.forEach((on, i) => {
      if (on) [i % t.size[0], Math.floor(i / t.size[0])].forEach((c, k) => ((lo[k] = Math.min(lo[k], c)), (hi[k] = Math.max(hi[k], c + 1))));
    });
    const mask: Mask = { lo: [0, 0, 0], size: [1, 1, 1], data: new Uint8Array((hi[0] - lo[0]) * (hi[1] - lo[1])) };
    mask.lo[axis] = voxel[axis];
    [u, w].forEach((k, i) => ((mask.lo[k] = t.lo[i] + lo[i]), (mask.size[k] = hi[i] - lo[i])));
    for (let j = lo[1], out = 0; j < hi[1]; ++j) for (let i = lo[0]; i < hi[0]; ++i) mask.data[out++] = whole[i + t.size[0] * j];
    return mask;
  }

  private async tile(axis: number, index: number, sides: [number, number], place: number[]): Promise<Tile | undefined> {
    const axes = sectionAxes(axis);
    const [lo, hi] = [[0, 0, 0] as Vec3, [0, 0, 0] as Vec3];
    lo[axis] = index;
    hi[axis] = index + 1;
    axes.forEach((k, i) => {
      lo[k] = Math.max(0, (place[i] * TILE - MARGIN) * sides[i]);
      hi[k] = ((place[i] + 1) * TILE + MARGIN) * sides[i];
    });
    const image = await this.read(lo, hi);
    if (image === undefined) return undefined;
    const size = axes.map((k) => image.size[k]) as [number, number];
    const at = axes.map((k) => image.lo[k]) as [number, number];
    // (A section's values lie u fastest whichever its axis.)
    return { lo: at, size, patch: patches(image.data, size, at, sides) };
  }
}
