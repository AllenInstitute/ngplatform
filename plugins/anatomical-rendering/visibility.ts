/**
 * What the camera sees (plans/adaptive-multiscale.md, "levels from what the camera sees"): rays cast at low
 * resolution from the camera through the base level the renderer holds, with the look's opacities and density, its
 * crop and its cuts, find the tissue each ray meets and how far light gets into it. Each voxel a ray meets while its
 * optical depth is shallow enough for a finer level is marked (surface_map.ts `Needs`): the regions it is in are
 * refined that far and, of their bricks, those within a voxel of it are read. What no ray reaches (behind the
 * surface, cut away, off screen) stays at the base. So the levels follow the view and the crop and cuts directly: a
 * new view, crop or cut casts again (in about the time of a frame or two).
 *
 * The rays march voxel by voxel (Amanatides & Woo), each step's optical depth its extinction (`density × opacity`
 * of the voxel's value, as the shaders' `sigma`) times its world length; a ray stops once it is past the depth at
 * which the base takes over.
 *
 * A voxel is marked no finer than a pixel there resolves: the coarsest level whose voxel is no larger than the pixel
 * (as the planner, adaptive.ts `chooseLevels`, refines no further than that). Without this, a view of a whole large
 * image (MICrONS EM, 8 nm to 4.4 µm) marked its finest level's bricks over every surface it met: tens of millions,
 * none of them drawn.
 */
import { type MsLevel, regionGrid } from "./adaptive.js";
import { type BrickMarks, levelOfDepth, type MapInput, Needs, SHELL } from "./surface_map.js";

type V3 = [number, number, number];

/** Pixels between rays at most, and the most rays across the view's longer side. */
export const RAY_SPACING = 4;
export const MAX_RAYS_SIDE = 384;

/** The view the rays are cast from: clip space to world (column-major), and its size in pixels. */
export interface CastView {
  invViewProjection: ArrayLike<number>;
  width: number;
  height: number;
}

export interface Sight {
  /** Each region's level: the finest any voxel the rays met within a voxel of it wants (0: the base). */
  regionLevel: Uint8Array;
  /** Per finer level (coarsest first): the bricks (x fastest over `brickGrid`) within a voxel of what was seen. */
  bricks: BrickMarks;
  /** Rays cast, voxels stepped through, and voxels seen (marked). */
  rays: number;
  steps: number;
  seen: number;
}

/** A column-major affine 4 × 4's inverse. */
function invertColumnMajor(m: ArrayLike<number>): number[] {
  const a = [m[0], m[4], m[8], m[1], m[5], m[9], m[2], m[6], m[10]];
  const det = a[0] * (a[4] * a[8] - a[5] * a[7]) - a[1] * (a[3] * a[8] - a[5] * a[6]) + a[2] * (a[3] * a[7] - a[4] * a[6]);
  const inv = [
    (a[4] * a[8] - a[5] * a[7]) / det, (a[2] * a[7] - a[1] * a[8]) / det, (a[1] * a[5] - a[2] * a[4]) / det,
    (a[5] * a[6] - a[3] * a[8]) / det, (a[0] * a[8] - a[2] * a[6]) / det, (a[2] * a[3] - a[0] * a[5]) / det,
    (a[3] * a[7] - a[4] * a[6]) / det, (a[1] * a[6] - a[0] * a[7]) / det, (a[0] * a[4] - a[1] * a[3]) / det,
  ];
  const t = [m[12], m[13], m[14]];
  const out = new Array(16).fill(0);
  for (let r = 0; r < 3; ++r) {
    for (let c = 0; c < 3; ++c) out[4 * c + r] = inv[3 * r + c];
    out[12 + r] = -(inv[3 * r] * t[0] + inv[3 * r + 1] * t[1] + inv[3 * r + 2] * t[2]);
  }
  out[15] = 1;
  return out;
}

/** The rays' grid for a view: rays along x and y, and the pixels between them. */
export function rayGrid(view: Pick<CastView, "width" | "height">): { nx: number; ny: number } {
  const spacing = Math.max(RAY_SPACING, Math.max(view.width, view.height) / MAX_RAYS_SIDE);
  return { nx: Math.max(1, Math.ceil(view.width / spacing)), ny: Math.max(1, Math.ceil(view.height / spacing)) };
}

/**
 * Casts the view's rays through the base (`input`) and marks what they see, for an image whose finer levels are
 * `levels` (coarsest first). Undefined when stopped.
 */
export async function castSight(
  input: MapInput,
  levels: MsLevel[],
  view: CastView,
  options: { shell?: number; stop?: () => boolean; pause?: () => Promise<void> } = {},
): Promise<Sight | undefined> {
  const { data, size, density } = input;
  const [nx, ny] = size;
  const L = levels.length;
  const needs = new Needs(regionGrid(size), levels, size);
  const shell = options.shell ?? SHELL;
  // Past this optical depth a voxel is drawn at the base: the ray need go no further.
  const limit = L === 0 ? 0 : shell * 2 ** (L - 1);
  const entries = input.table.length / 4;
  const sig = new Float32Array(256);
  for (let b = 0; b < 256; ++b) sig[b] = density * Math.max(0, input.table[4 * Math.round((b / 255) * (entries - 1)) + 3]);
  const W = input.worldFromVox;
  const V = invertColumnMajor(W);
  // The box the rays are kept in (voxel coordinates, centres at integers): the image, within the crop.
  const lo = [0, 1, 2].map((k) => Math.max(-0.5, input.cropLo?.[k] ?? -Infinity));
  const hi = [0, 1, 2].map((k) => Math.min(size[k] - 0.5, input.cropHi?.[k] ?? Infinity));
  // The cuts in voxel coordinates (kept where p · v + q ≥ 0).
  const planes: number[][] = [];
  for (let i = 0; i < (input.nclip ?? 0); ++i) {
    const c = [0, 1, 2, 3].map((k) => input.clips![4 * i + k]);
    const p = [0, 1, 2].map((col) => c[0] * W[4 * col] + c[1] * W[4 * col + 1] + c[2] * W[4 * col + 2]);
    planes.push([...p, c[0] * W[12] + c[1] * W[13] + c[2] * W[14] + c[3]]);
  }
  // A level's voxel in the world (the longest of its edges, as the planner's `voxelWorld`).
  const baseVoxel = Math.max(...[0, 1, 2].map((c) => Math.hypot(W[4 * c], W[4 * c + 1], W[4 * c + 2])));
  const voxelWorld = [baseVoxel, ...levels.map((l) => baseVoxel / Math.max(...l.scale))];
  // The finest level a pixel of `size` (world) resolves: the coarsest whose voxel is no larger.
  const pixelLevel = (size: number) => {
    for (let l = 0; l <= L; ++l) if (voxelWorld[l] <= size) return l;
    return L;
  };
  const inv = view.invViewProjection;
  const un = (x: number, y: number, z: number): V3 => {
    const w = [0, 1, 2, 3].map((r) => inv[r] * x + inv[4 + r] * y + inv[8 + r] * z + inv[12 + r]);
    return [w[0] / w[3], w[1] / w[3], w[2] / w[3]];
  };
  const { nx: rx, ny: ry } = rayGrid(view);
  // Voxels already marked at a level (by an earlier ray): not marked again.
  const marked = new Map<number, number>();
  let steps = 0;
  for (let j = 0; j < ry; ++j) {
    if (j > 0 && j % 16 === 0) {
      await options.pause?.();
      if (options.stop?.()) return undefined;
    }
    for (let i = 0; i < rx; ++i) {
      const x = ((i + 0.5) / rx) * 2 - 1, y = ((j + 0.5) / ry) * 2 - 1;
      const near = un(x, y, -1), far = un(x, y, 1);
      const dw = [far[0] - near[0], far[1] - near[1], far[2] - near[2]];
      const len = Math.hypot(dw[0], dw[1], dw[2]);
      if (!(len > 0)) continue;
      // A pixel's size along the ray (world): between its size on the near plane and on the far one.
      const px = 2 / Math.max(1, view.width);
      const near1 = un(x + px, y, -1), far1 = un(x + px, y, 1);
      const pNear = Math.hypot(near1[0] - near[0], near1[1] - near[1], near1[2] - near[2]);
      const pFar = Math.hypot(far1[0] - far[0], far1[1] - far[1], far1[2] - far[2]);
      const u = dw.map((c) => c / len);
      // The ray in voxel coordinates, t in world units from the near plane.
      const o = [0, 1, 2].map((r) => V[r] * near[0] + V[4 + r] * near[1] + V[8 + r] * near[2] + V[12 + r]);
      const d = [0, 1, 2].map((r) => V[r] * u[0] + V[4 + r] * u[1] + V[8 + r] * u[2]);
      let t0 = 0, t1 = len;
      for (let k = 0; k < 3 && t0 < t1; ++k) {
        if (Math.abs(d[k]) < 1e-12) {
          if (o[k] < lo[k] || o[k] > hi[k]) t1 = -1;
          continue;
        }
        const a = (lo[k] - o[k]) / d[k], b = (hi[k] - o[k]) / d[k];
        t0 = Math.max(t0, Math.min(a, b));
        t1 = Math.min(t1, Math.max(a, b));
      }
      for (const p of planes) {
        if (!(t0 < t1)) break;
        const a = p[0] * o[0] + p[1] * o[1] + p[2] * o[2] + p[3];
        const b = p[0] * d[0] + p[1] * d[1] + p[2] * d[2];
        if (Math.abs(b) < 1e-12) {
          if (a < 0) t1 = -1;
        } else if (b > 0) t0 = Math.max(t0, -a / b);
        else t1 = Math.min(t1, -a / b);
      }
      if (!(t0 < t1)) continue;
      // Through the voxels (each spans its centre ± 0.5), from t0 to t1.
      const pos = [0, 1, 2].map((k) => o[k] + d[k] * (t0 + 1e-6));
      const cell = pos.map((c, k) => Math.min(size[k] - 1, Math.max(0, Math.round(c))));
      const step = d.map((c) => (c > 0 ? 1 : c < 0 ? -1 : 0));
      const tMax = [0, 1, 2].map((k) => (step[k] === 0 ? Infinity : t0 + (cell[k] + 0.5 * step[k] - pos[k]) / d[k]));
      const tDelta = [0, 1, 2].map((k) => (step[k] === 0 ? Infinity : Math.abs(1 / d[k])));
      let t = t0;
      let tau = 0;
      while (t < t1) {
        const k = tMax[0] < tMax[1] ? (tMax[0] < tMax[2] ? 0 : 2) : tMax[1] < tMax[2] ? 1 : 2;
        const tn = Math.min(tMax[k], t1);
        const at = cell[0] + nx * (cell[1] + ny * cell[2]);
        const s = sig[data[at]];
        ++steps;
        if (s > 0) {
          const lvl = Math.min(levelOfDepth(tau, L, shell), pixelLevel(pNear + ((pFar - pNear) * t) / len));
          if (lvl > 0 && (marked.get(at) ?? 0) < lvl) {
            marked.set(at, lvl);
            needs.mark(cell[0], cell[1], cell[2], lvl);
          }
          tau += s * (tn - t);
          if (tau >= limit) break;
        }
        t = tn;
        cell[k] += step[k];
        if (cell[k] < 0 || cell[k] >= size[k]) break;
        tMax[k] += tDelta[k];
      }
    }
  }
  return { regionLevel: needs.regionLevel, bricks: needs.bricks, rays: rx * ry, steps, seen: marked.size };
}
