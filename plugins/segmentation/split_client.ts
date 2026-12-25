/** Clumps split in a worker (./split_worker.ts), one at a time; here, where there are none (tests). */
import { WorkerRpc } from "@ngplatform/sdk/worker_rpc";
import type { Vec3 } from "./label_volume.js";
import { MAX_CLUMP, split } from "./split.js";
import { type Run, Runs, type Section } from "./pieces.js";

export class Splitter {
  private rpc: WorkerRpc | undefined;

  private async one(clump: Uint8Array, n: Vec3, spacing: ArrayLike<number>, neck: number): Promise<{ labels: Int32Array; count: number }> {
    if (typeof Worker === "undefined") return split(clump, n, spacing, neck);
    this.rpc ??= new WorkerRpc(() => new Worker(new URL("./split_worker.ts", import.meta.url), { type: "module", name: "segmentation split" }), {
      stopped: (why) => `Splitting stopped (${why}): remove small pieces first, or do one section.`,
      restart: true,
    });
    return this.rpc.request({ type: "split", clump, n, spacing: Array.from(spacing), neck }, { transfer: [clump.buffer as ArrayBuffer] });
  }

  /**
   * Every object of a segment, those that touch cut apart (./split.ts): the
   * segment's runs again, cut where objects meet, each with its object, and
   * the objects' voxels, the largest first.  Each piece is done whole, so
   * nothing is cut at a chunk's border.  `size`: the volume's.
   */
  async objects(runs: Runs, size: Vec3, spacing: ArrayLike<number>, neck: number, section?: Section): Promise<{ runs: Run[]; of: Int32Array; sizes: number[] }> {
    const { sizes: pieces, of: piece } = runs.pieces();
    // The runs, piece by piece.
    const first = new Int32Array(pieces.length + 1);
    for (const p of piece) ++first[p + 1];
    for (let p = 0; p < pieces.length; ++p) first[p + 1] += first[p];
    const next = first.slice();
    const order = new Int32Array(runs.count);
    for (let i = 0; i < runs.count; ++i) order[next[piece[i]]++] = i;
    /** Each run's object; or, cut, where each part of it ends and its object. */
    const whole = new Int32Array(runs.count);
    const cut = new Map<number, number[]>();
    const count: number[] = [];
    const [u, v, w] = runs.axes;
    for (let p = 0; p < pieces.length; ++p) {
      const base = count.length;
      const mine = order.subarray(first[p], first[p + 1]);
      if (pieces[p] < 8) {
        for (const i of mine) whole[i] = base;
        count.push(pieces[p]);
        continue;
      }
      const lo: Vec3 = [Infinity, Infinity, Infinity];
      const hi: Vec3 = [0, 0, 0];
      for (const i of mine) {
        const r = runs.run(i);
        for (const [axis, a, b] of [[u, r.from, r.to], [v, r.v, r.v + 1], [w, r.w, r.w + 1]]) {
          lo[axis] = Math.min(lo[axis], a);
          hi[axis] = Math.max(hi[axis], b);
        }
      }
      // What is round it, but not beyond the volume: an object that goes on past its edge is not shallower there.
      for (let k = 0; k < 3; ++k) {
        if (k === section?.axis) continue;
        lo[k] = Math.max(0, lo[k] - 1);
        hi[k] = Math.min(size[k], hi[k] + 1);
      }
      const n = hi.map((x, k) => x - lo[k]) as Vec3;
      const voxels = n[0] * n[1] * n[2];
      if (voxels > MAX_CLUMP) throw new Error(`a piece ${n.join(" × ")} voxels across is too large to split here (at most ${MAX_CLUMP.toLocaleString()} voxels round it)`);
      const steps = [1, n[0], n[0] * n[1]];
      const at = (r: Run) => (r.from - lo[u]) * steps[u] + (r.v - lo[v]) * steps[v] + (r.w - lo[w]) * steps[w];
      const clump = new Uint8Array(voxels);
      for (const i of mine) {
        const r = runs.run(i);
        for (let x = r.from, j = at(r); x < r.to; ++x, j += steps[u]) clump[j] = 1;
      }
      const { labels, count: objects } = await this.one(clump, n, spacing, neck);
      for (let o = 0; o < objects; ++o) count.push(0);
      for (const i of mine) {
        const r = runs.run(i);
        const parts: number[] = [];
        for (let x = r.from, j = at(r); x < r.to; ++x, j += steps[u]) {
          const o = base + labels[j] - 1;
          ++count[o];
          if (parts.at(-1) === o) parts[parts.length - 2] = x + 1;
          else parts.push(x + 1, o);
        }
        if (parts.length === 2) whole[i] = parts[1];
        else cut.set(i, parts);
      }
    }
    // The largest object first; of one size, the first met.
    const rank = count.map((_n, i) => i).sort((a, b) => count[b] - count[a] || a - b);
    const place = new Int32Array(count.length);
    rank.forEach((o, i) => (place[o] = i));
    const out: Run[] = [];
    const of: number[] = [];
    for (let i = 0; i < runs.count; ++i) {
      const r = runs.run(i);
      const parts = cut.get(i) ?? [r.to, whole[i]];
      for (let k = 0, from = r.from; k < parts.length; from = parts[k], k += 2) {
        out.push({ ...r, from, to: parts[k] });
        of.push(place[parts[k + 1]]);
      }
    }
    return { runs: out, of: Int32Array.from(of), sizes: rank.map((o) => count[o]) };
  }

  dispose(): void {
    this.rpc?.dispose();
  }
}
