/**
 * A clump cut into the objects that touch in it (pure): each voxel's depth
 * (the distance to the clump's edge), a seed at each middle that is deeper
 * than the neck round it, and the clump flooded from the seeds, deepest
 * first (the watershed).  The flood is scikit-image's `watershed(-depth,
 * seeds, mask=clump)`, voxel for voxel.
 */
import type { Vec3 } from "./label_volume.js";
import { distance2 } from "./morphology.js";

/** The most voxels a clump's box may have: about 1 GB while it is worked out. */
export const MAX_CLUMP = 2 ** 25;

/** The steps to a voxel's neighbours through its faces, in the array's order: z before y before x. */
const stepsOf = (n: Vec3) => [-n[0] * n[1], -n[0], -1, 1, n[0], n[0] * n[1]];
/** Whether step `s` from voxel (x, y, z) stays in the box. */
const stays = (s: number, x: number, y: number, z: number, n: Vec3) =>
  s === 0 ? z > 0 : s === 1 ? y > 0 : s === 2 ? x > 0 : s === 3 ? x < n[0] - 1 : s === 4 ? y < n[1] - 1 : z < n[2] - 1;

/** Each voxel's distance to the nearest outside the clump (mm); one that fills its box has none. */
export function depthOf(clump: Uint8Array, n: Vec3, spacing: ArrayLike<number>): Float64Array {
  const d = distance2(clump.map((v) => 1 - v), n, spacing);
  for (let i = 0; i < d.length; ++i) d[i] = clump[i] ? Math.sqrt(d[i]) : 0;
  return d;
}

/** The clump's voxels, the deepest first; of one depth, in the array's order.  Depths are few: counted, not compared. */
function deepestFirst(depth: Float64Array, clump: Uint8Array): Uint32Array {
  const many = new Map<number, number>();
  let n = 0;
  for (let i = 0; i < clump.length; ++i) {
    if (!clump[i]) continue;
    many.set(depth[i], (many.get(depth[i]) ?? 0) + 1);
    ++n;
  }
  const next = new Map<number, number>();
  let at = 0;
  for (const d of [...many.keys()].sort((a, b) => b - a)) {
    next.set(d, at);
    at += many.get(d)!;
  }
  const out = new Uint32Array(n);
  for (let i = 0; i < clump.length; ++i) {
    if (!clump[i]) continue;
    const to = next.get(depth[i])!;
    next.set(depth[i], to + 1);
    out[to] = i;
  }
  return out;
}

/**
 * The middles that are objects of their own: going down from the deepest
 * voxel, regions grow and meet, and where two do the shallower one is an
 * object only when its middle is `neck` or more deeper than where they meet
 * (its "dynamics").  In the array's order.
 */
export function seedsOf(depth: Float64Array, clump: Uint8Array, n: Vec3, neck: number): number[] {
  const order = deepestFirst(depth, clump);
  // Each region is named by its deepest voxel.
  const parent = new Int32Array(clump.length).fill(-1);
  const root = (i: number) => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  const steps = stepsOf(n);
  const kept = new Set<number>();
  for (const i of order) {
    parent[i] = i;
    let own = i;
    const [x, y, z] = [i % n[0], Math.floor(i / n[0]) % n[1], Math.floor(i / (n[0] * n[1]))];
    for (let s = 0; s < 6; ++s) {
      if (!stays(s, x, y, z, n)) continue;
      const j = i + steps[s];
      if (parent[j] < 0) continue;
      const other = root(j);
      if (other === own) continue;
      const [high, low] = depth[other] > depth[own] || (depth[other] === depth[own] && other < own) ? [other, own] : [own, other];
      if (low !== i && depth[low] - depth[i] >= neck) kept.add(low);
      parent[low] = high;
      own = high;
    }
  }
  // A connected clump has one region left, its deepest voxel's, which is always an object.
  for (const i of order) if (parent[i] === i) kept.add(i);
  return [...kept].sort((a, b) => a - b);
}

/** A heap of voxels, the smallest value first, then the one put in first; at most `most` of them. */
export class Queue {
  size = 0;
  private readonly value: Float64Array;
  private readonly age: Int32Array;
  private readonly at: Int32Array;
  constructor(most: number) {
    this.value = new Float64Array(most);
    this.age = new Int32Array(most);
    this.at = new Int32Array(most);
  }
  private put(i: number, value: number, age: number, at: number): void {
    this.value[i] = value;
    this.age[i] = age;
    this.at[i] = at;
  }
  push(value: number, age: number, at: number): void {
    let i = this.size++;
    while (i > 0) {
      const up = (i - 1) >> 1;
      const v = this.value[up];
      if (!(value < v || (value === v && age < this.age[up]))) break;
      this.put(i, v, this.age[up], this.at[up]);
      i = up;
    }
    this.put(i, value, age, at);
  }
  /** Takes the first out: `[at, value]`, the same array each time. */
  pop(): [number, number] {
    this.out[0] = this.at[0];
    this.out[1] = this.value[0];
    const n = --this.size;
    const [value, age, at] = [this.value[n], this.age[n], this.at[n]];
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= n) break;
      if (c + 1 < n && (this.value[c + 1] < this.value[c] || (this.value[c + 1] === this.value[c] && this.age[c + 1] < this.age[c]))) ++c;
      const v = this.value[c];
      if (!(v < value || (v === value && this.age[c] < age))) break;
      this.put(i, v, this.age[c], this.at[c]);
      i = c;
    }
    this.put(i, value, age, at);
    return this.out;
  }
  private readonly out: [number, number] = [0, 0];
}

/** Floods `mask` from the seeds (the k-th is k + 1), the lowest `value` first; 0 where no seed's flood comes. */
export function watershed(value: (i: number) => number, seeds: readonly number[], mask: Uint8Array, n: Vec3): Int32Array {
  const out = new Int32Array(mask.length);
  let room = seeds.length;
  for (let i = 0; i < mask.length; ++i) room += mask[i] ? 1 : 0;
  const queue = new Queue(room);
  const steps = stepsOf(n);
  seeds.forEach((i, k) => {
    out[i] = k + 1;
    queue.push(value(i), 0, i);
  });
  let age = 0;
  while (queue.size > 0) {
    const [i, from] = queue.pop();
    const [x, y, z] = [i % n[0], Math.floor(i / n[0]) % n[1], Math.floor(i / (n[0] * n[1]))];
    for (let s = 0; s < 6; ++s) {
      if (!stays(s, x, y, z, n)) continue;
      const j = i + steps[s];
      if (!mask[j] || out[j] !== 0) continue;
      out[j] = out[i];
      // Going down again after a rise, it is still as high as the rise.
      queue.push(Math.max(value(j), from), ++age, j);
    }
  }
  return out;
}

/** The objects in a clump, 1, 2, 3…, 0 outside it; `count` of them. */
export function split(clump: Uint8Array, n: Vec3, spacing: ArrayLike<number>, neck: number): { labels: Int32Array; count: number } {
  const depth = depthOf(clump, n, spacing);
  const seeds = seedsOf(depth, clump, n, neck);
  if (seeds.length < 2) return { labels: Int32Array.from(clump), count: seeds.length };
  return { labels: watershed((i) => -depth[i], seeds, clump, n), count: seeds.length };
}
