/**
 * The surface of a segment as triangles: closed, without holes or edges
 * that more than two triangles share, smoothed, and holding the volume of
 * the segment's voxels.
 *
 * The surface passes half-way between a voxel that is in and one that is
 * not (marching cubes over the voxels' centres).  What it does in each of
 * the 256 cases of eight corners is worked out here by one rule for a
 * cube's face, "corners that are in and meet only across the face are kept
 * apart", so the cubes on both sides of a face always agree.  It is then
 * smoothed without shrinking (Taubin, "A signal processing approach to fair
 * surface design", 1995), and moved along its normals until it holds the
 * voxels' volume, which smoothing changes in small or thin segments.
 */
import type { Mat4 } from "../annotations/geometry.js";

/** Corner i of a cube is at (i & 1, i >> 1 & 1, i >> 2). An edge: its first corner and the axis it runs along. */
const EDGES: [corner: number, axis: number][] = [0, 1, 2].flatMap((axis) => [0, 1, 2, 3, 4, 5, 6, 7].filter((c) => !(c & (1 << axis))).map((c): [number, number] => [c, axis]));
const edgeOf = (a: number, b: number): number => EDGES.findIndex(([c, axis]) => c === Math.min(a, b) && (a ^ b) === 1 << axis);

/** The six faces' corners, each in order round the face as seen from outside the cube. */
const FACES = [0, 1, 2].flatMap((axis) => {
  const [u, v] = [1 << ((axis + 1) % 3), 1 << ((axis + 2) % 3)];
  const far = 1 << axis;
  return [[far, far | u, far | u | v, far | v], [0, v, u | v, u]];
});

/** Which faces an edge is on. */
const ON = EDGES.map(([c, axis]) => FACES.map((f) => f.includes(c) && f.includes(c | (1 << axis))));

/** One case: its triangles by their edges (12 and up: the middle of a loop), and the loops that have a middle. */
interface Case {
  triangles: number[];
  middles: number[][];
}

const CASES: Case[] = Array.from({ length: 256 }, (_, code) => {
  const next = new Map<number, number>();
  for (const face of FACES) {
    const inside = face.map((c) => (code >> c) & 1);
    for (let i = 0; i < 4; ++i) {
      // A run of corners that are in begins after corner i: from the edge crossed into it to the one crossed out of it.
      if (inside[i] || !inside[(i + 1) % 4]) continue;
      let j = (i + 1) % 4;
      while (inside[(j + 1) % 4]) j = (j + 1) % 4;
      next.set(edgeOf(face[j], face[(j + 1) % 4]), edgeOf(face[i], face[(i + 1) % 4]));
    }
  }
  const out: Case = { triangles: [], middles: [] };
  while (next.size > 0) {
    const loop: number[] = [];
    for (let e = next.keys().next().value!; next.has(e); ) {
      loop.push(e);
      const to = next.get(e)!;
      next.delete(e);
      e = to;
    }
    const n = loop.length;
    // A fan, from a corner none of whose diagonals lies in a face (there the next cube might have the same one).
    const start = loop.findIndex((a, s) => loop.every((b, k) => (k - s + n) % n < 2 || (k - s + n) % n > n - 2 || !ON[a].some((on, f) => on && ON[b][f])));
    if (start !== -1) for (let k = 1; k + 1 < n; ++k) out.triangles.push(loop[start], loop[(start + k + 1) % n], loop[(start + k) % n]);
    else {
      const middle = 12 + out.middles.length;
      out.middles.push(loop);
      loop.forEach((e, k) => out.triangles.push(middle, loop[(k + 1) % n], e));
    }
  }
  return out;
});

export interface Surface {
  /** x y z per point. */
  positions: Float32Array;
  /** Three points per triangle, anticlockwise seen from outside. */
  triangles: Uint32Array;
}

class Grown<T extends Float32Array | Uint32Array> {
  length = 0;
  constructor(private data: T) {}
  push(a: number, b: number, c: number): void {
    if (this.length + 3 > this.data.length) {
      const more = new (this.data.constructor as new (n: number) => T)(this.data.length * 2);
      more.set(this.data);
      this.data = more;
    }
    this.data[this.length++] = a;
    this.data[this.length++] = b;
    this.data[this.length++] = c;
  }
  done(): T {
    return this.data.slice(0, this.length) as T;
  }
}

/** The surface round the voxels that are not 0 (x fastest, `size` of them), in voxels: (0, 0, 0) is the first one's centre. */
export function surfaceOf(mask: Uint8Array, [nx, ny, nz]: readonly number[]): Surface {
  // A row of voxels more on every side, all out: the surface closes there.
  const [sx, sy] = [nx + 2, ny + 2];
  const plane = sx * sy;
  const points = new Grown(new Float32Array(3 * 1024));
  const faces = new Grown(new Uint32Array(3 * 1024));
  const slice = (z: number, into: Uint8Array<ArrayBuffer>) => {
    into.fill(0);
    if (z >= 0 && z < nz) for (let y = 0; y < ny; ++y) into.set(mask.subarray(nx * (y + ny * z), nx * (y + 1 + ny * z)), 1 + sx * (y + 1));
    return into;
  };
  let below = slice(-1, new Uint8Array(plane));
  let above = new Uint8Array(plane);
  // The point on each edge that is crossed, made the first time a cube asks: along x and y in the two planes, and along z between them.
  let low = [new Int32Array(plane).fill(-1), new Int32Array(plane).fill(-1)];
  let high = [new Int32Array(plane).fill(-1), new Int32Array(plane).fill(-1)];
  const up = new Int32Array(plane);
  const own = new Int32Array(24);
  for (let z = -1; z < nz; ++z) {
    slice(z + 1, above);
    up.fill(-1);
    for (let y = 0; y + 1 < sy; ++y) {
      for (let x = 0; x + 1 < sx; ++x) {
        const at = x + sx * y;
        const code =
          (below[at] ? 1 : 0) | (below[at + 1] ? 2 : 0) | (below[at + sx] ? 4 : 0) | (below[at + sx + 1] ? 8 : 0) |
          (above[at] ? 16 : 0) | (above[at + 1] ? 32 : 0) | (above[at + sx] ? 64 : 0) | (above[at + sx + 1] ? 128 : 0);
        if (code === 0 || code === 255) continue;
        const { triangles, middles } = CASES[code];
        const point = (e: number): number => {
          const [corner, axis] = EDGES[e];
          const [dx, dy, dz] = [corner & 1, (corner >> 1) & 1, corner >> 2];
          const known = axis === 2 ? up : (dz ? high : low)[axis];
          const i = at + dx + sx * dy;
          if (known[i] === -1) {
            known[i] = points.length / 3;
            points.push(x - 1 + dx + (axis === 0 ? 0.5 : 0), y - 1 + dy + (axis === 1 ? 0.5 : 0), z + dz + (axis === 2 ? 0.5 : 0));
          }
          return known[i];
        };
        for (const e of triangles) if (e < 12) own[e] = point(e);
        middles.forEach((loop, m) => {
          const mean = [0, 0, 0];
          for (const e of loop) {
            const [corner, axis] = EDGES[e];
            for (let k = 0; k < 3; ++k) mean[k] += (((corner >> k) & 1) + (k === axis ? 0.5 : 0)) / loop.length;
          }
          own[12 + m] = points.length / 3;
          points.push(x - 1 + mean[0], y - 1 + mean[1], z + mean[2]);
        });
        for (let t = 0; t < triangles.length; t += 3) faces.push(own[triangles[t]], own[triangles[t + 1]], own[triangles[t + 2]]);
      }
    }
    [below, above] = [above, below];
    [low, high] = [high, low];
    for (const known of high) known.fill(-1);
  }
  return { positions: points.done(), triangles: faces.done() };
}

/** The volume a closed surface holds: below 0 when its triangles turn the other way. */
export function volumeOf({ positions: p, triangles: t }: Surface): number {
  let six = 0;
  for (let i = 0; i < t.length; i += 3) {
    const [a, b, c] = [3 * t[i], 3 * t[i + 1], 3 * t[i + 2]];
    six += p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
  }
  return six / 6;
}

/** How far (voxels, along each axis) smoothing may take a point from where the voxels put it: small and thin parts stay. */
const REACH = 0.4;

/** Smooths the points of a closed surface in voxels, there and back `rounds` times so that it does not shrink. */
export function smoothed(surface: Surface, rounds: number): Surface {
  const { triangles: t, positions: first } = surface;
  let p = Float64Array.from(surface.positions);
  const n = p.length / 3;
  // Closed, each point's neighbours are each once the next corner of one of its triangles.
  const count = new Uint32Array(n);
  for (const v of t) ++count[v];
  for (let r = 0; r < 2 * rounds; ++r) {
    const by = r % 2 === 0 ? 0.5 : -0.53;
    const sum = new Float64Array(3 * n);
    for (let i = 0; i < t.length; i += 3) for (let c = 0; c < 3; ++c) for (let k = 0, a = 3 * t[i + c], b = 3 * t[i + ((c + 1) % 3)]; k < 3; ++k) sum[a + k] += p[b + k];
    for (let v = 0; v < n; ++v) for (let k = 3 * v; k < 3 * v + 3; ++k) sum[k] = Math.min(first[k] + REACH, Math.max(first[k] - REACH, p[k] + by * (sum[k] / count[v] - p[k])));
    p = sum;
  }
  return { positions: Float32Array.from(p), triangles: t };
}

/** Moves a closed surface along its normals until it holds `volume`. */
export function holding(surface: Surface, volume: number): Surface {
  const { triangles: t } = surface;
  const p = Float32Array.from(surface.positions);
  for (let round = 0; round < 40; ++round) {
    const now = volumeOf({ positions: p, triangles: t });
    if (Math.abs(now - volume) <= 1e-4 * volume) break;
    // The gain a unit's move gives: the area, as the points' normals share it.
    const normal = new Float64Array(p.length);
    for (let i = 0; i < t.length; i += 3) {
      const [a, b, c] = [3 * t[i], 3 * t[i + 1], 3 * t[i + 2]];
      const u = [0, 1, 2].map((k) => p[b + k] - p[a + k]);
      const v = [0, 1, 2].map((k) => p[c + k] - p[a + k]);
      const x = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      for (const at of [a, b, c]) for (let k = 0; k < 3; ++k) normal[at + k] += x[k] / 6;
    }
    let area = 0;
    for (let i = 0; i < normal.length; i += 3) area += Math.hypot(normal[i], normal[i + 1], normal[i + 2]);
    if (area === 0) break;
    // (Never by more than its size: a speck grows step by step.)
    const by = Math.min((volume - now) / area, (3 * Math.abs(now)) / area);
    for (let i = 0; i < normal.length; i += 3) {
      const size = Math.hypot(normal[i], normal[i + 1], normal[i + 2]);
      if (size > 0) for (let k = 0; k < 3; ++k) p[i + k] += (by * normal[i + k]) / size;
    }
  }
  return { positions: p, triangles: t };
}

/** A surface moved by a matrix, its triangles turned over where the matrix mirrors. */
export function moved({ positions, triangles }: Surface, m: Mat4): Surface {
  const p = new Float32Array(positions.length);
  for (let i = 0; i < p.length; i += 3) for (let r = 0; r < 3; ++r) p[i + r] = m[4 * r] * positions[i] + m[4 * r + 1] * positions[i + 1] + m[4 * r + 2] * positions[i + 2] + m[4 * r + 3];
  const det = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[1] * (m[4] * m[10] - m[6] * m[8]) + m[2] * (m[4] * m[9] - m[5] * m[8]);
  const t = triangles.slice();
  if (det < 0) for (let i = 0; i < t.length; i += 3) [t[i + 1], t[i + 2]] = [t[i + 2], t[i + 1]];
  return { positions: p, triangles: t };
}

export interface SurfaceRequest {
  mask: Uint8Array;
  size: [number, number, number];
  /** The mask's voxels to millimetres. */
  voxelToMm: Mat4;
  /** The volume it is to hold, mm³. */
  volume: number;
  /** Rounds of smoothing. */
  smooth: number;
}

export function makeSurface({ mask, size, voxelToMm, volume, smooth }: SurfaceRequest): Surface {
  return holding(moved(smoothed(surfaceOf(mask, size), smooth), voxelToMm), volume);
}
