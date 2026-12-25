/**
 * A segment's pieces and holes (pure): which of its voxels hang together
 * through their faces, and which empty ones it closes in, as SciPy's
 * `ndimage.label` and `binary_fill_holes` say.
 *
 * The segment is read as runs along its rows, across the chunks, so a chunk's
 * border cuts nothing and memory follows the segment, not the box round it.
 * In one section (`Section` given), the same in 2-D.
 */
import { CHUNK, type LabelVolume } from "./label_volume.js";

const STEPS = [1, CHUNK, CHUNK * CHUNK];

/** What holds a volume's chunks in memory until the function it gives is called. */
export type Ready = (keys: number[]) => Promise<() => void>;

/**
 * The chunks a segment is in, from those known to hold it (`from`) on
 * through the faces it goes on across: for a volume edited in place, which
 * has not read the rest.  Undefined past `most` chunks.
 */
export async function follow(volume: LabelVolume, value: number, from: Iterable<number>, ready: Ready, most: number, section?: Section): Promise<number[] | undefined> {
  const seen = new Set(from);
  const out: number[] = [];
  for (const key of seen) {
    if (out.length === most) return undefined;
    const release = await ready([key]);
    try {
      const data = volume.chunk(key);
      if (data === undefined || !data.includes(value)) continue;
      out.push(key);
      const c = volume.coords(key);
      for (let axis = 0; axis < 3; ++axis) {
        if (axis === section?.axis) continue;
        const [a, b] = [0, 1, 2].filter((k) => k !== axis);
        for (const side of [-1, 1]) {
          const next = [...c];
          next[axis] += side;
          if (next[axis] < 0 || next[axis] >= volume.grid[axis]) continue;
          const to = volume.key(next[0], next[1], next[2]);
          if (seen.has(to)) continue;
          const face = side < 0 ? 0 : (CHUNK - 1) * STEPS[axis];
          touches: for (let j = 0; j < CHUNK; ++j) {
            for (let i = 0; i < CHUNK; ++i) {
              if (data[face + i * STEPS[a] + j * STEPS[b]] !== value) continue;
              seen.add(to); // and so met by the loop
              break touches;
            }
          }
        }
      }
    } finally {
      release();
    }
  }
  return out;
}

export interface Section {
  axis: number;
  index: number;
}

/** Voxels first..end (exclusive) along u, at v and w: the axes `Runs.axes` names. */
export interface Run {
  from: number;
  to: number;
  v: number;
  w: number;
}

/** Sets joined as they are found to touch; each named by its first member. */
class Joined {
  readonly parent: Int32Array;
  constructor(n: number) {
    this.parent = new Int32Array(n);
    for (let i = 0; i < n; ++i) this.parent[i] = i;
  }
  root(i: number): number {
    const { parent } = this;
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  }
  join(a: number, b: number): void {
    const [x, y] = [this.root(a), this.root(b)];
    if (x < y) this.parent[y] = x;
    else this.parent[x] = y;
  }
}

/** A segment's runs, row by row, chunk row by chunk row. */
export class Runs {
  /** The axes along a run (u), and of its row (v, w). */
  readonly axes: readonly [number, number, number];
  count = 0;
  private from = new Int32Array(1024);
  private to = new Int32Array(1024);
  private v = new Int32Array(1024);
  private w = new Int32Array(1024);
  /** By chunk row: each of its 64 × 64 rows' first run, and how many it has. */
  private readonly rows = new Map<number, { first: Int32Array; count: Uint16Array }>();

  constructor(readonly section?: Section) {
    // A section across x is read along y.
    this.axes = section?.axis === 0 ? [1, 0, 2] : [0, 1, 2];
  }

  /** The segment's runs in the volume's chunks `keys`, each to be there when its row of chunks is read: `ready` sees to it. */
  static async read(volume: LabelVolume, value: number, keys: Iterable<number>, section?: Section, ready?: Ready): Promise<Runs> {
    const out = new Runs(section);
    const [u, v, w] = out.axes;
    const chunkRows = new Map<number, { c: number[]; key: number }[]>();
    for (const key of keys) {
      const c = volume.coords(key);
      if (section !== undefined && c[section.axis] !== section.index >> 6) continue;
      const at = c[v] + volume.grid[v] * c[w];
      const row = chunkRows.get(at);
      if (row === undefined) chunkRows.set(at, [{ c, key }]);
      else row.push({ c, key });
    }
    let last = performance.now();
    for (const at of [...chunkRows.keys()].sort((a, b) => a - b)) {
      const row = chunkRows.get(at)!.sort((a, b) => a.c[u] - b.c[u]);
      const release = await ready?.(row.map((r) => r.key));
      try {
        out.readRow(volume, value, at, row);
      } finally {
        release?.();
      }
      // Room for the page.
      if (performance.now() - last > 50) {
        await new Promise((r) => setTimeout(r, 0));
        last = performance.now();
      }
    }
    return out;
  }

  private readRow(volume: LabelVolume, value: number, at: number, row: { c: number[]; key: number }[]): void {
    const [u, v, w] = this.axes;
    const chunks = row.map((r) => ({ base: r.c[u] * CHUNK, data: volume.chunk(r.key) })).filter((c) => c.data?.includes(value));
    if (chunks.length === 0) return;
    const { c } = row[0];
    const index = { first: new Int32Array(CHUNK * CHUNK), count: new Uint16Array(CHUNK * CHUNK) };
    this.rows.set(this.rowKey(c[v], c[w]), index);
    const { section } = this;
    for (let k = 0; k < CHUNK; ++k) {
      if (section?.axis === w && c[w] * CHUNK + k !== section.index) continue;
      for (let j = 0; j < CHUNK; ++j) {
        if (section?.axis === v && c[v] * CHUNK + j !== section.index) continue;
        const first = this.count;
        for (const { base, data } of chunks) {
          let i = j * STEPS[v] + k * STEPS[w];
          for (let x = 0; x < CHUNK; ++x, i += STEPS[u]) {
            if (data![i] !== value) continue;
            const from = base + x;
            while (x + 1 < CHUNK && data![i + STEPS[u]] === value) {
              ++x;
              i += STEPS[u];
            }
            const to = base + x + 1;
            // Goes on from the chunk before.
            if (this.count > first && this.to[this.count - 1] === from) this.to[this.count - 1] = to;
            else this.add(from, to, c[v] * CHUNK + j, c[w] * CHUNK + k);
          }
        }
        index.first[j + CHUNK * k] = first;
        index.count[j + CHUNK * k] = this.count - first;
      }
    }
  }

  private add(from: number, to: number, v: number, w: number): void {
    if (this.count === this.from.length) {
      const grown = (a: Int32Array) => {
        const b = new Int32Array(2 * a.length);
        b.set(a);
        return b;
      };
      [this.from, this.to, this.v, this.w] = [grown(this.from), grown(this.to), grown(this.v), grown(this.w)];
    }
    const i = this.count++;
    this.from[i] = from;
    this.to[i] = to;
    this.v[i] = v;
    this.w[i] = w;
  }

  private rowKey(cv: number, cw: number): number {
    return cv + 2 ** 21 * cw;
  }
  /** The runs of a row, first and past the last; undefined for none. */
  private row(v: number, w: number): [number, number] | undefined {
    if (v < 0 || w < 0) return undefined;
    const r = this.rows.get(this.rowKey(v >> 6, w >> 6));
    const at = (v & 63) + CHUNK * (w & 63);
    return r === undefined || r.count[at] === 0 ? undefined : [r.first[at], r.first[at] + r.count[at]];
  }
  /** The steps to the rows beside a row. */
  private beside(): [number, number][] {
    const out: [number, number][] = [];
    if (this.section?.axis !== this.axes[1]) out.push([-1, 0], [1, 0]);
    if (this.section?.axis !== this.axes[2]) out.push([0, -1], [0, 1]);
    return out;
  }

  /** How many voxels they hold. */
  get voxels(): number {
    let n = 0;
    for (let i = 0; i < this.count; ++i) n += this.to[i] - this.from[i];
    return n;
  }

  run(i: number): Run {
    return { from: this.from[i], to: this.to[i], v: this.v[i], w: this.w[i] };
  }

  /** The runs' voxels, handed row of chunks by row of chunks with the chunks they are in. */
  async paint(volume: LabelVolume, runs: Iterable<Run>, visit: (x: number, y: number, z: number, run: number) => void, ready?: Ready): Promise<void> {
    const [u, v, w] = this.axes;
    let batch: { run: Run; at: number }[] = [];
    let keys = new Set<number>();
    const done = async () => {
      const release = await ready?.([...keys]);
      try {
        const p = [0, 0, 0];
        for (const { run, at } of batch) {
          p[v] = run.v;
          p[w] = run.w;
          for (p[u] = run.from; p[u] < run.to; ++p[u]) visit(p[0], p[1], p[2], at);
        }
      } finally {
        release?.();
      }
      batch = [];
      keys = new Set();
      await new Promise((r) => setTimeout(r, 0));
    };
    let row: string | undefined;
    let at = 0;
    for (const run of runs) {
      const here = `${run.v >> 6} ${run.w >> 6}`;
      if (row !== undefined && row !== here) await done();
      row = here;
      const c = [0, 0, 0];
      c[v] = run.v >> 6;
      c[w] = run.w >> 6;
      for (c[u] = run.from >> 6; c[u] <= (run.to - 1) >> 6; ++c[u]) keys.add(volume.key(c[0], c[1], c[2]));
      batch.push({ run, at: at++ });
    }
    if (batch.length > 0) await done();
  }

  /** The segment's pieces, the largest first (of one size, the first met): their voxels, and each run's piece. */
  pieces(): { sizes: number[]; of: Int32Array } {
    const joined = new Joined(this.count);
    // Each run with those of the rows after it: each two rows are met once.
    const after = this.beside().filter(([a, b]) => a + b > 0);
    this.eachRow((first, end) => {
      for (const [dv, dw] of after) {
        const next = this.row(this.v[first] + dv, this.w[first] + dw);
        if (next === undefined) continue;
        for (let i = first, j = next[0]; i < end && j < next[1]; ) {
          if (this.from[i] < this.to[j] && this.from[j] < this.to[i]) joined.join(i, j);
          if (this.to[i] < this.to[j]) ++i;
          else ++j;
        }
      }
    });
    const size = new Map<number, number>();
    for (let i = 0; i < this.count; ++i) {
      const r = joined.root(i);
      size.set(r, (size.get(r) ?? 0) + this.to[i] - this.from[i]);
    }
    const roots = [...size].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    const place = new Map(roots.map(([r], i) => [r, i]));
    return { sizes: roots.map(([, n]) => n), of: Int32Array.from({ length: this.count }, (_v, i) => place.get(joined.root(i))!) };
  }

  /** The runs of voxels the segment closes in, in the order it was read; and how many holes they make. */
  holes(): { runs: Run[]; count: number } {
    // The gap after run i, where another follows in its row; past them all, the outside.
    const outside = this.count;
    const joined = new Joined(this.count + 1);
    const steps = this.beside();
    this.eachRow((first, end) => {
      if (end - first < 2) return;
      for (const [dv, dw] of steps) {
        const next = this.row(this.v[first] + dv, this.w[first] + dw);
        if (next === undefined) {
          for (let i = first; i + 1 < end; ++i) joined.join(i, outside);
          continue;
        }
        const [a, b] = next;
        let j = a;
        for (let i = first; i + 1 < end; ++i) {
          const [from, to] = [this.to[i], this.from[i + 1]];
          if (from < this.from[a] || to > this.to[b - 1]) joined.join(i, outside);
          while (j + 1 < b && this.from[j + 1] <= from) ++j;
          for (let k = j; k + 1 < b && this.to[k] < to; ++k) if (this.from[k + 1] > from) joined.join(i, k);
        }
      }
    });
    const runs: Run[] = [];
    const roots = new Set<number>();
    const out = joined.root(outside);
    this.eachRow((first, end) => {
      for (let i = first; i + 1 < end; ++i) {
        const r = joined.root(i);
        if (r === out) continue;
        roots.add(r);
        runs.push({ from: this.to[i], to: this.from[i + 1], v: this.v[i], w: this.w[i] });
      }
    });
    return { runs, count: roots.size };
  }

  private eachRow(f: (first: number, end: number) => void): void {
    for (let i = 0; i < this.count; ) {
      let end = i + 1;
      while (end < this.count && this.v[end] === this.v[i] && this.w[end] === this.w[i]) ++end;
      f(i, end);
      i = end;
    }
  }
}
