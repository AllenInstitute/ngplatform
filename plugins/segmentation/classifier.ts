/**
 * Paint a few, classify the rest: the segments painted in a label volume are
 * examples of what each looks like, a random forest learns from them, and
 * its answer shows over the sections in view as you paint; then the whole
 * volume is classified into a new one.
 *
 * The answer in the views is worked out a tile of a section at a time (128 ×
 * 128 voxels), nearest the middle first, by several workers.  A tile's
 * features are kept by the worker that made them while it is in view, so
 * that after another stroke only the vote is taken again.
 */
import type { Disposer, PlatformContext } from "@ngplatform/sdk";
import { WorkerRpc } from "@ngplatform/sdk/worker_rpc";
import { type Placement, toGlobal, toVoxel } from "../annotations/geometry.js";
import { CowVolume } from "./cow_volume.js";
import { type Eye, featureNames, marginsOf } from "./features.js";
import { type Forest, type Grown, randomFrom, together } from "./forest.js";
import { type Vec3, voxelIndex } from "./kernels.js";
import { CHUNK, LabelVolume } from "./label_volume.js";
import type { Session } from "./session.js";

export const TILE = 128;
/** A view shows the tiles nearest its middle, so many at most. */
const MOST_TILES = 48;
/** Tiles whose features are kept: about 3 MB each. */
const MOST_KEPT = 128;
/** Examples learnt from, at most; and of one class in one chunk of the volume. */
const MOST_EXAMPLES = 40_000;
const MOST_IN_CHUNK = 1000;
/** Chunks with examples that are read, and sections of each. */
const MOST_CHUNKS = 300;
const SECTIONS = 4;
const TREES = 100;
/** The box the whole volume is classified by. */
const BOX: Vec3 = [128, 128, 32];

/** How far round a voxel is looked: the sizes used (σ, in voxels). */
export const REACHES: { id: string; label: string; sizes: number[] }[] = [
  { id: "near", label: "Fine: up to 5 voxels", sizes: [0.7, 1, 1.6] },
  { id: "middle", label: "Middling: up to 10 voxels", sizes: [0.7, 1, 1.6, 3.5] },
  { id: "far", label: "Broad: up to 15 voxels", sizes: [0.7, 1, 1.6, 3.5, 5] },
  { id: "farthest", label: "Broadest: up to 30 voxels", sizes: [0.7, 1, 1.6, 3.5, 5, 10] },
];

/** A class: the label its voxels get, with the segment's name and colour. */
export interface TaughtClass {
  value: number;
  name: string;
  colour: string;
}

/** What was learnt, as it is used and saved. */
export interface Taught {
  sizes: number[];
  flat: boolean;
  classes: TaughtClass[];
  /** The class left empty in a result. */
  empty?: number;
  /** The shortest side of the voxels it was taught on, in µm. */
  voxel_um?: number;
  forest: Forest;
}

/** The place in 0 … n - 1 that is met when an image is mirrored at its edges. */
export function mirrored(i: number, n: number): number {
  if (n === 1) return 0;
  const round = 2 * (n - 1);
  const at = ((i % round) + round) % round;
  return at < n ? at : round - at;
}

/** A box with `margins` round it, mirrored where it leaves the volume; `read` gives boxes inside it. */
export async function padded(volume: readonly number[], lo: Vec3, size: Vec3, margins: Vec3, read: (lo: Vec3, hi: Vec3) => Promise<{ data: Float32Array; size: Vec3 } | undefined>): Promise<{ block: Float32Array; size: Vec3 } | undefined> {
  const from = lo.map((v, k) => Math.max(0, v - margins[k])) as Vec3;
  const to = lo.map((v, k) => Math.min(volume[k], v + size[k] + margins[k])) as Vec3;
  const got = await read(from, to);
  if (got === undefined) return undefined;
  const n = size.map((v, k) => v + 2 * margins[k]) as Vec3;
  const at = n.map((len, k) => Int32Array.from({ length: len }, (_, i) => mirrored(lo[k] - margins[k] + i, volume[k]) - from[k]));
  const block = new Float32Array(n[0] * n[1] * n[2]);
  let i = 0;
  for (let z = 0; z < n[2]; ++z) {
    for (let y = 0; y < n[1]; ++y) {
      const row = got.size[0] * (at[1][y] + got.size[1] * at[2][z]);
      for (let x = 0; x < n[0]; ++x, ++i) {
        const v = got.data[row + at[0][x]];
        // Outside the image, or not read.
        block[i] = v === v ? v : 0;
      }
    }
  }
  return { block, size: n };
}

export interface Picked {
  lo: Vec3;
  size: Vec3;
  /** Voxels of the box, and the label painted on each. */
  picks: Uint32Array;
  values: Uint32Array;
}

/**
 * The examples of a chunk to learn from: a few of its sections, across the
 * way it is painted thinnest, those with most of each label among them, and
 * so many voxels of each label.
 */
export function examplesIn(chunk: ArrayLike<number>, origin: Vec3, seed: number): Picked[] {
  const lo: Vec3 = [CHUNK, CHUNK, CHUNK];
  const hi: Vec3 = [-1, -1, -1];
  for (let i = 0; i < chunk.length; ++i) {
    if (chunk[i] === 0) continue;
    const p = [i % CHUNK, Math.floor(i / CHUNK) % CHUNK, Math.floor(i / (CHUNK * CHUNK))];
    for (let k = 0; k < 3; ++k) {
      if (p[k] < lo[k]) lo[k] = p[k];
      if (p[k] > hi[k]) hi[k] = p[k];
    }
  }
  if (hi[0] < 0) return [];
  const thin = [2, 1, 0].reduce((a, b) => (hi[b] - lo[b] < hi[a] - lo[a] ? b : a));
  const stride = [1, CHUNK, CHUNK * CHUNK];
  const [u, w] = [0, 1, 2].filter((k) => k !== thin);
  const sections: { at: number; counts: Map<number, number> }[] = [];
  for (let at = lo[thin]; at <= hi[thin]; ++at) {
    const counts = new Map<number, number>();
    for (let j = lo[w]; j <= hi[w]; ++j) for (let i = lo[u]; i <= hi[u]; ++i) {
      const v = chunk[at * stride[thin] + j * stride[w] + i * stride[u]];
      if (v !== 0) counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    if (counts.size > 0) sections.push({ at, counts });
  }
  const labels = [...new Set(sections.flatMap((s) => [...s.counts.keys()]))].sort((a, b) => a - b);
  const chosen = new Set<number>();
  for (const v of labels) chosen.add(sections.reduce((a, b) => ((b.counts.get(v) ?? 0) > (a.counts.get(v) ?? 0) ? b : a)).at);
  for (let i = 0; i < SECTIONS && chosen.size < Math.min(SECTIONS, sections.length); ++i) chosen.add(sections[Math.floor(((i + 0.5) * sections.length) / SECTIONS)].at);
  const total = new Map<number, number>();
  for (const s of sections) if (chosen.has(s.at)) for (const [v, n] of s.counts) total.set(v, (total.get(v) ?? 0) + n);
  const random = randomFrom(seed);
  const out: Picked[] = [];
  for (const at of [...chosen].sort((a, b) => a - b)) {
    const size: Vec3 = [hi[0] - lo[0] + 1, hi[1] - lo[1] + 1, hi[2] - lo[2] + 1];
    const from: Vec3 = [...lo];
    size[thin] = 1;
    from[thin] = at;
    const picks: number[] = [];
    const values: number[] = [];
    let i = 0;
    for (let z = 0; z < size[2]; ++z) for (let y = 0; y < size[1]; ++y) for (let x = 0; x < size[0]; ++x, ++i) {
      const v = chunk[from[0] + x + CHUNK * (from[1] + y + CHUNK * (from[2] + z))];
      if (v === 0 || (total.get(v)! > MOST_IN_CHUNK && random() * total.get(v)! > MOST_IN_CHUNK)) continue;
      picks.push(i);
      values.push(v);
    }
    if (picks.length > 0) out.push({ lo: from.map((v, k) => origin[k] + v) as Vec3, size, picks: Uint32Array.from(picks), values: Uint32Array.from(values) });
  }
  return out;
}

/** Examples of all the boxes as one table, at most `most` of them, the scarcer labels whole before the commoner. */
export function gathered(parts: { rows: Float32Array; values: Uint32Array }[], most = MOST_EXAMPLES): { rows: Float32Array; classes: Uint8Array; labels: number[]; counts: number[] } {
  const count = new Map<number, number>();
  for (const p of parts) for (const v of p.values) count.set(v, (count.get(v) ?? 0) + 1);
  const labels = [...count.keys()].sort((a, b) => a - b);
  // As many of each as fit when none may have more than another without need.
  const share = new Map<number, number>();
  let [left, still] = [most, labels.length];
  for (const v of [...labels].sort((a, b) => count.get(a)! - count.get(b)!)) {
    const n = Math.min(count.get(v)!, Math.floor(left / still));
    share.set(v, n);
    left -= n;
    --still;
  }
  const total = [...share.values()].reduce((a, b) => a + b, 0);
  const width = parts.length === 0 ? 0 : parts[0].rows.length / parts[0].values.length;
  const rows = new Float32Array(total * width);
  const classes = new Uint8Array(total);
  const seen = new Map<number, number>();
  let o = 0;
  for (const p of parts) {
    for (let i = 0; i < p.values.length; ++i) {
      const v = p.values[i];
      const k = seen.get(v) ?? 0;
      seen.set(v, k + 1);
      // Evenly spread over all there are.
      const [n, all] = [share.get(v)!, count.get(v)!];
      if (Math.floor(((k + 1) * n) / all) === Math.floor((k * n) / all)) continue;
      rows.set(p.rows.subarray(i * width, (i + 1) * width), o * width);
      classes[o++] = labels.indexOf(v);
    }
  }
  return { rows, classes, labels, counts: labels.map((v) => count.get(v)!) };
}

interface Tile {
  key: string;
  axis: number;
  index: number;
  lo: Vec3;
  size: Vec3;
  /** The forest that gave `image`. */
  of: number;
  classes?: Uint8Array;
  /** Its classes as a picture, in the colours `painted`. */
  image?: HTMLCanvasElement;
  painted?: string;
  /** The worker that has its features. */
  lane?: number;
  busy: boolean;
}

/** What the classifier needs of the editor it is in. */
export interface ClassifierHost {
  current(): Session | undefined;
  changed(): void;
  /** Opens a volume made here as one to edit, with its classes' names and colours, and returns its session. */
  open(volume: LabelVolume, like: Session, classes: TaughtClass[]): Promise<Session>;
  /** Goes back to the examples when the result is made. */
  back(session: Session): void;
  /** Adds an image on the session's grid as a layer, kept as a segment's probability map. */
  addMap(session: Session, value: number, name: string, data: Float32Array): Promise<void>;
}

const FORMAT = "ngplatform voxel classifier";

const text = (a: ArrayBufferView) => {
  const b = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
};
const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)).buffer;

/** What was learnt as a file, which the block runner's `classify_voxels` reads too. */
export function taughtFile(t: Taught): string {
  const { feature, threshold, next, votes, ...rest } = t.forest;
  return JSON.stringify({ format: FORMAT, version: 1, sizes: t.sizes, flat: t.flat, features: featureNames(t), classes: t.classes, empty: t.empty, voxel_um: t.voxel_um, forest: { ...rest, feature: text(feature), threshold: text(threshold), next: text(next), votes: text(votes) } });
}

/** Reads such a file; an error that says what is wrong with it. */
export function readTaught(file: string): Taught {
  let raw: any;
  try {
    raw = JSON.parse(file);
  } catch {
    raw = undefined;
  }
  if (raw?.format !== FORMAT) throw new Error("this is not a classifier saved here");
  if (raw.version !== 1) throw new Error("it was saved by a newer version of the app");
  const f = raw.forest;
  const forest: Forest = { features: f.features, classes: f.classes, roots: f.roots, feature: new Int16Array(bytes(f.feature)), threshold: new Float32Array(bytes(f.threshold)), next: new Int32Array(bytes(f.next)), votes: new Float32Array(bytes(f.votes)) };
  const t: Taught = { sizes: raw.sizes, flat: raw.flat === true, classes: raw.classes, ...(Number.isInteger(raw.empty) && { empty: raw.empty }), ...(raw.voxel_um > 0 && { voxel_um: raw.voxel_um }), forest };
  const nodes = forest.feature.length;
  const whole =
    JSON.stringify(raw.features) === JSON.stringify(featureNames(t)) &&
    forest.features === raw.features.length &&
    t.classes.length === forest.classes &&
    t.classes.every((c) => Number.isInteger(c.value) && c.value > 0 && typeof c.name === "string" && /^#[0-9a-f]{6}$/i.test(c.colour)) &&
    forest.threshold.length === nodes &&
    forest.next.length === nodes &&
    forest.roots.every((r) => Number.isInteger(r) && r >= 0 && r < nodes) &&
    // Children come after their parents, so every walk ends.
    forest.next.every((n, i) => (forest.feature[i] < 0 ? n >= 0 && (n + 1) * forest.classes <= forest.votes.length : n > i && n + 1 < nodes && forest.feature[i] < forest.features));
  if (!whole) throw new Error("the file is damaged");
  return t;
}

export class VoxelClassifier {
  /** Its answer shows in the views, for this volume. */
  live: Session | undefined;
  reach = "middle";
  flat = false;
  /** The label that stands for nothing (0 in the result), by volume: the one named so, unless chosen. */
  private readonly nothing = new Map<string, number | undefined>();
  /** With the whole volume, an image of how likely each class is. */
  maps = false;
  status: string | undefined;
  /** The layer last made from a whole volume. */
  made: string | undefined;
  /** What was learnt last, and from how many examples of each class. */
  taught: (Taught & { of: string; counts: number[] }) | undefined;
  /** The classifier in use was opened from this file, not learnt from what is painted. */
  opened: string | undefined;
  running: AbortController | undefined;

  private readonly lanes: { rpc: WorkerRpc; waiting: number }[] = [];
  private readonly rows = new Map<number, { rows: Float32Array; values: Uint32Array }[]>();
  /** What `rows` were worked out for. */
  private rowsOf = "";
  private readonly dirty = new Set<number>();
  private readonly tiles = new Map<string, Tile>();
  private version = 0;
  private given: { version: number; done: Promise<unknown> } | undefined;
  private learning = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly overlay: { element: HTMLElement; dispose(): void };
  private readonly canvas: HTMLCanvasElement;
  private readonly off: Disposer;

  constructor(
    private readonly ctx: PlatformContext,
    private readonly host: ClassifierHost,
  ) {
    this.overlay = ctx.ui.overlay();
    this.canvas = document.createElement("canvas");
    this.canvas.className = "sg-preview";
    this.canvas.hidden = true;
    this.overlay.element.append(this.canvas);
    this.off = ctx.viewer.onRendered(() => this.draw());
  }

  /** Why a volume cannot be classified; undefined when it can. */
  why(session: Session): string | undefined {
    if (session.volume instanceof CowVolume) return "Paint your examples on a new segmentation: this one is edited in place.";
    if (session.reference === undefined) return "Choose the image whose values are used, under Image values.";
    return undefined;
  }

  /** The labels painted, which are the classes. */
  labels(session: Session): number[] {
    return [...session.counts].filter(([, n]) => n > 0).map(([v]) => v).sort((a, b) => a - b);
  }

  background(session: Session): number | undefined {
    if (this.nothing.has(session.id)) return this.nothing.get(session.id);
    return [...session.labels].find(([, l]) => /^(background|outside|nothing|empty|other)$/i.test(l.name.trim()))?.[0];
  }
  setBackground(session: Session, value: number | undefined): void {
    this.nothing.set(session.id, value);
    this.host.changed();
  }

  show(session: Session | undefined): void {
    this.live = session;
    if (session === undefined) this.clear();
    else if (this.opened === undefined) this.learnSoon(0);
    this.draw();
    this.host.changed();
  }

  set(change: { reach?: string; flat?: boolean }): void {
    Object.assign(this, change);
    this.opened = undefined;
    if (this.live !== undefined) this.learnSoon(0);
    this.host.changed();
  }

  /** Chunks painted on: learnt from again a moment after the stroke. */
  edited(session: Session, keys: number[]): void {
    if (session.id !== this.rowsOf.split("|")[0]) return;
    for (const k of keys) this.dirty.add(k);
    if (session === this.live && this.opened === undefined) this.learnSoon();
  }

  private learnSoon(wait = 150): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.learning) return this.learnSoon();
      const session = this.live;
      if (session === undefined) return;
      void this.learn(session).catch((e: Error) => {
        this.status = undefined;
        this.ctx.ui.toast(`Could not learn from what is painted: ${e.message}`, "error");
        this.show(undefined);
      });
    }, wait);
  }

  private sides(session: Session): { side: number[]; least: number } {
    const m = session.volume.voxelToRas;
    const side = [0, 1, 2].map((k) => Math.hypot(m[k], m[4 + k], m[8 + k]));
    return { side, least: Math.min(...side.filter((_, k) => session.volume.size[k] > 1)) };
  }
  /** The opened classifier was taught on voxels of another size: how large those were, and these are (µm). */
  otherSize(session: Session): [number, number] | undefined {
    const was = this.opened === undefined ? undefined : this.taught?.voxel_um;
    const now = this.sides(session).least * 1000;
    return was === undefined || (now / was > 0.6 && now / was < 1.7) ? undefined : [was, now];
  }
  /** What was learnt from this volume, to be saved. */
  toSave(session: Session): Taught | undefined {
    if (this.taught?.of !== session.id || this.opened !== undefined) return undefined;
    const { of: _of, counts: _counts, ...taught } = this.taught;
    return { ...taught, empty: this.background(session), voxel_um: +(this.sides(session).least * 1000).toPrecision(6) };
  }
  private eye(session: Session, of: Pick<Taught, "sizes" | "flat">): Eye {
    const { side, least } = this.sides(session);
    return { sizes: of.sizes, flat: of.flat, sides: side.map((s) => (s > 0 ? s / least : 1)) as Vec3 };
  }
  private choice(session: Session): Pick<Taught, "sizes" | "flat"> {
    return { sizes: REACHES.find((r) => r.id === this.reach)!.sizes, flat: this.flat || session.volume.size[2] === 1 };
  }

  // ------------------------------------------------------------- workers

  private workers() {
    const n = Math.min(8, Math.max(1, (navigator.hardwareConcurrency || 4) - 2));
    while (this.lanes.length < n) {
      this.lanes.push({ waiting: 0, rpc: new WorkerRpc(() => new Worker(new URL("./classify_worker.ts", import.meta.url), { type: "module" }), { stopped: (why) => `the classifier stopped: ${why}` }) });
    }
    return this.lanes;
  }

  /** The worker with least to do (or a given one), asked once. */
  private async ask<T>(request: Record<string, unknown>, options: { lane?: number; transfer?: Transferable[]; signal?: AbortSignal } = {}): Promise<T & { lane: number }> {
    const lanes = this.workers();
    const lane = options.lane ?? lanes.reduce((a, l, i) => (l.waiting < lanes[a].waiting ? i : a), 0);
    const l = lanes[lane];
    ++l.waiting;
    try {
      return { ...(await l.rpc.request<T>(request, { transfer: options.transfer, signal: options.signal })), lane };
    } finally {
      --l.waiting;
    }
  }

  /** Every worker has the forest learnt last. */
  private give(): Promise<unknown> {
    const { taught, version } = this;
    if (taught !== undefined && this.given?.version !== version) {
      const lanes = this.workers();
      this.given = { version, done: Promise.all(lanes.map((_, lane) => this.ask({ type: "forest", forest: taught.forest }, { lane }))) };
    }
    return this.given?.done ?? Promise.resolve();
  }

  private block(session: Session, lo: Vec3, size: Vec3, eye: Eye, whole = false) {
    return padded(session.volume.size, lo, size, marginsOf(eye), (a, b) => (whole ? session.imageBox(a, b) : session.imageBlock(a, b)));
  }

  // ------------------------------------------------------------ learning

  /** Learns from what is painted; returns whether there was enough. */
  async learn(session: Session): Promise<boolean> {
    this.learning = true;
    try {
      const { volume } = session;
      const choice = this.choice(session);
      const eye = this.eye(session, choice);
      const of = [session.id, session.reference?.store, session.reference?.level, JSON.stringify(eye)].join("|");
      if (of !== this.rowsOf) {
        this.rows.clear();
        this.tiles.clear();
        this.rowsOf = of;
      }
      for (const k of this.dirty) this.rows.delete(k);
      this.dirty.clear();
      let keys = volume.keys();
      for (const k of this.rows.keys()) if (volume.chunk(k) === undefined) this.rows.delete(k);
      // Evenly from all the chunks painted.
      if (keys.length > MOST_CHUNKS) keys = Array.from({ length: MOST_CHUNKS }, (_, i) => keys[Math.floor((i * keys.length) / MOST_CHUNKS)]);
      const todo = keys.filter((k) => !this.rows.has(k));
      let done = 0;
      const tell = () => {
        this.status = todo.length > 8 ? `Reading the examples: ${Math.round((100 * done) / todo.length)} %` : "Learning…";
        this.host.changed();
      };
      tell();
      await each(todo, 16, async (key) => {
        const chunk = volume.chunk(key);
        const parts: { rows: Float32Array; values: Uint32Array }[] = [];
        for (const p of chunk === undefined ? [] : examplesIn(chunk, volume.coords(key).map((v) => v * CHUNK) as Vec3, key + 1)) {
          const b = await this.block(session, p.lo, p.size, eye);
          if (b === undefined) throw new Error("the image is not placed on the label volume");
          const { rows } = await this.ask<{ rows: Float32Array }>({ type: "examples", ...b, eye, picks: p.picks, voxels: p.size[0] * p.size[1] * p.size[2] }, { transfer: [b.block.buffer as ArrayBuffer] });
          parts.push({ rows, values: p.values });
        }
        this.rows.set(key, parts);
        ++done;
        tell();
      });
      const known = new Set(keys);
      const { rows, classes, labels, counts } = gathered([...this.rows].filter(([k]) => known.has(k)).sort(([a], [b]) => a - b).flatMap(([, p]) => p));
      if (labels.length < 2 || labels.length > 255) {
        this.taught = undefined;
        this.status = undefined;
        this.drop();
        return false;
      }
      this.status = "Learning…";
      this.host.changed();
      const lanes = this.workers().length;
      const shares = Array.from({ length: lanes }, (_, i) => [Math.floor((i * TREES) / lanes), Math.floor(((i + 1) * TREES) / lanes)]).filter(([a, b]) => b > a);
      const grown = together(await Promise.all(shares.map(async ([a, b], i) => (await this.ask<{ grown: Grown }>({ type: "grow", rows, classes, count: labels.length, trees: b - a, from: a, seed: 1 }, { lane: i })).grown)));
      const { held: _held, ...forest } = grown;
      this.taught = { ...choice, forest, of: session.id, counts, classes: labels.map((value) => ({ value, name: session.labels.get(value)?.name ?? "", colour: session.colour(value) })) };
      ++this.version;
      this.status = undefined;
      return true;
    } finally {
      this.learning = false;
      this.host.changed();
      this.draw();
    }
  }

  // --------------------------------------------------------- in the views

  private drop(): void {
    this.tiles.clear();
    for (let i = 0; i < this.lanes.length; ++i) this.lanes[i].rpc.dispose();
    this.lanes.length = 0;
    this.given = undefined;
  }

  /** Lets go of everything worked out. */
  private clear(): void {
    clearTimeout(this.timer);
    this.tiles.clear();
    // The whole volume being classified goes on.
    if (this.running !== undefined) return;
    this.status = undefined;
    this.drop();
    this.rows.clear();
    this.rowsOf = "";
  }

  /** The tiles of the section a view shows, nearest its middle first; and its voxels' places on the screen. */
  private inView(session: Session, placed: Placement, position: number[], panel: { project(g: ArrayLike<number>): { x: number; y: number; depth: number } | undefined }, r: { width: number; height: number }) {
    const project = (v: Vec3) => panel.project(toGlobal(placed, v, position));
    const here = toVoxel(placed, position);
    const p0 = project(here);
    if (p0 === undefined) return undefined;
    const steps = [0, 1, 2].map((k) => project(here.map((v, i) => (i === k ? v + 1 : v)) as Vec3));
    if (steps.some((s) => s === undefined)) return undefined;
    const depth = steps.map((s) => Math.abs(s!.depth - p0.depth));
    const axis = depth.indexOf(Math.max(...depth));
    const index = voxelIndex(here[axis]);
    const { size } = session.volume;
    if (index < 0 || index >= size[axis]) return undefined;
    const [u, w] = [0, 1, 2].filter((k) => k !== axis);
    const [ux, uy] = [steps[u]!.x - p0.x, steps[u]!.y - p0.y];
    const [wx, wy] = [steps[w]!.x - p0.x, steps[w]!.y - p0.y];
    const det = ux * wy - uy * wx;
    if (!(Math.abs(det) > 1e-9)) return undefined;
    // The view's corners, in voxels.
    const corners = [[0, 0], [r.width, 0], [0, r.height], [r.width, r.height]].map(([x, y]) => [here[u] + ((x - p0.x) * wy - (y - p0.y) * wx) / det, here[w] + ((y - p0.y) * ux - (x - p0.x) * uy) / det]);
    const range = (k: 0 | 1, n: number) => {
      const v = corners.map((c) => c[k]);
      return [Math.max(0, Math.floor((Math.min(...v) + 0.5) / TILE)), Math.min(Math.ceil(n / TILE), Math.floor((Math.max(...v) + 0.5) / TILE) + 1)];
    };
    const [i0, i1] = range(0, size[u]);
    const [j0, j1] = range(1, size[w]);
    const middle = [0, 1].map((k) => corners.reduce((s, c) => s + c[k], 0) / 4 / TILE - 0.5);
    const at: [number, number][] = [];
    for (let j = j0; j < j1; ++j) for (let i = i0; i < i1; ++i) at.push([i, j]);
    at.sort((a, b) => Math.hypot(a[0] - middle[0], a[1] - middle[1]) - Math.hypot(b[0] - middle[0], b[1] - middle[1]));
    const tiles = at.slice(0, MOST_TILES).map(([i, j]) => {
      const lo: Vec3 = [0, 0, 0];
      const n: Vec3 = [1, 1, 1];
      lo[axis] = index;
      lo[u] = i * TILE;
      lo[w] = j * TILE;
      n[u] = Math.min(TILE, size[u] - lo[u]);
      n[w] = Math.min(TILE, size[w] - lo[w]);
      return { key: `${axis}/${index}/${i}/${j}`, axis, index, lo, size: n };
    });
    const place = (t: { lo: Vec3 }) => ({ x: p0.x + (t.lo[u] - 0.5 - here[u]) * ux + (t.lo[w] - 0.5 - here[w]) * wx, y: p0.y + (t.lo[u] - 0.5 - here[u]) * uy + (t.lo[w] - 0.5 - here[w]) * wy });
    return { tiles, more: at.length > MOST_TILES, step: [ux, uy, wx, wy] as const, place };
  }

  /** Part of a view is too far out to be classified whole. */
  far = false;

  /** Draws the tiles there are over the views, and asks for those there are not. */
  private draw(): void {
    const session = this.live;
    const placed = session?.placement();
    const shown = session !== undefined && placed !== undefined && this.taught !== undefined && (this.opened !== undefined || this.taught.of === session.id) && this.host.current() === session;
    if (!shown) {
      this.canvas.hidden = true;
      return;
    }
    const position = (this.ctx.viewer.getState() as { position?: number[] }).position;
    if (position === undefined) return;
    const c = this.canvas;
    const base = this.overlay.element.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    const [width, height] = [Math.round(base.width * ratio), Math.round(base.height * ratio)];
    if (c.width !== width || c.height !== height) {
      c.width = width;
      c.height = height;
      c.style.width = `${base.width}px`;
      c.style.height = `${base.height}px`;
    }
    const g = c.getContext("2d");
    if (g === null) return;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, width, height);
    c.hidden = false;
    const colours = this.taught!.classes.map((k) => (this.opened === undefined ? session.colour(k.value) : k.colour));
    const painted = colours.join();
    const wanted: Tile[] = [];
    let far = false;
    for (const panel of this.ctx.viewer.panels()) {
      if (panel.kind !== "2d") continue;
      const r = panel.element.getBoundingClientRect();
      const view = this.inView(session, placed, position, panel, r);
      if (view === undefined) continue;
      far ||= view.more;
      const [x, y] = [r.left - base.left, r.top - base.top];
      g.save();
      g.setTransform(ratio, 0, 0, ratio, 0, 0);
      g.beginPath();
      g.rect(x, y, r.width, r.height);
      g.clip();
      g.imageSmoothingEnabled = false;
      for (const t of view.tiles) {
        let tile = this.tiles.get(t.key);
        // The most lately seen are last.
        if (tile !== undefined) this.tiles.delete(t.key);
        this.tiles.set(t.key, (tile ??= { ...t, of: -1, busy: false }));
        wanted.push(tile);
        if (tile.classes === undefined) continue;
        if (tile.image === undefined || tile.painted !== painted) {
          tile.image = picture(tile.classes, tile, colours);
          tile.painted = painted;
        }
        const o = view.place(tile);
        const [ux, uy, wx, wy] = view.step;
        g.setTransform(ratio * ux, ratio * uy, ratio * wx, ratio * wy, ratio * (o.x + x), ratio * (o.y + y));
        g.drawImage(tile.image, 0, 0);
      }
      g.restore();
    }
    if (far !== this.far) {
      this.far = far;
      this.host.changed();
    }
    this.fill(session, wanted);
  }

  /** Classifies the tiles wanted that the forest learnt last has not, a few at a time. */
  private fill(session: Session, wanted: Tile[]): void {
    this.queue = wanted.filter((t) => t.of !== this.version && !t.busy);
    this.letGo(new Set(wanted));
    while (this.active < 16 && this.queue.length > 0) void this.one(session, this.queue.shift()!);
  }
  private queue: Tile[] = [];
  private active = 0;

  private async one(session: Session, tile: Tile): Promise<void> {
    const { version, taught } = this;
    if (taught === undefined) return;
    tile.busy = true;
    ++this.active;
    try {
      await this.give();
      const eye = this.eye(session, taught);
      const read = async (lane?: number) => {
        const b = await this.block(session, tile.lo, tile.size, eye);
        if (b === undefined) throw new Error("the image is not placed on the label volume");
        return this.ask<{ classes: Uint8Array }>({ type: "classify", key: tile.key, ...b, eye }, { lane, transfer: [b.block.buffer as ArrayBuffer] });
      };
      let got = tile.lane === undefined ? await read() : await this.ask<{ classes?: Uint8Array; missing?: boolean }>({ type: "classify", key: tile.key }, { lane: tile.lane });
      if (got.classes === undefined) got = await read(tile.lane);
      if (this.live !== session || version !== this.version) return;
      tile.lane = got.lane;
      tile.of = version;
      tile.classes = got.classes;
      tile.image = undefined;
    } catch (e) {
      // Workers let go of while it was asked for are no fault.
      if (this.live === session && version === this.version && this.lanes.length > 0) {
        this.ctx.ui.toast(`Could not classify what is in view: ${(e as Error).message}`, "error");
        this.show(undefined);
      }
    } finally {
      tile.busy = false;
      --this.active;
      if (this.live !== undefined) this.draw();
    }
  }

  /** Tiles seen longest ago go, with their features. */
  private letGo(inView: Set<Tile>): void {
    const gone = new Map<number, string[]>();
    for (const [key, t] of this.tiles) {
      if (this.tiles.size <= MOST_KEPT) break;
      if (t.busy || inView.has(t)) continue;
      this.tiles.delete(key);
      if (t.lane !== undefined) gone.set(t.lane, [...(gone.get(t.lane) ?? []), key]);
    }
    for (const [lane, keys] of gone) void this.ask({ type: "forget", keys }, { lane }).catch(() => undefined);
  }

  // ------------------------------------------------------ the whole volume

  /** Classifies the whole volume into a new one (what is nothing left empty), with a map of each class when asked. */
  async everything(session: Session): Promise<void> {
    if (this.running !== undefined) return;
    const control = (this.running = new AbortController());
    this.host.changed();
    try {
      if (this.opened === undefined && !(await this.learn(session))) throw new Error("paint at least two segments, one for each thing to be told apart");
      const taught = this.taught!;
      const { size } = session.volume;
      const nothing = this.background(session);
      const wanted = taught.classes.filter((c) => c.value !== nothing);
      const n = size[0] * size[1] * size[2];
      if (this.maps && n * wanted.length > MOST_MAPPED) throw new Error(`maps of ${wanted.length} classes of ${size.join(" × ")} voxels are more than the page can hold: switch them off`);
      const volume = new LabelVolume(size, session.volume.type, session.volume.voxelToRas, `${session.layer} classified`);
      const maps = this.maps ? wanted.map(() => new Float32Array(n)) : [];
      await this.give();
      const eye = this.eye(session, taught);
      const boxes: Vec3[] = [];
      for (let z = 0; z < size[2]; z += BOX[2]) for (let y = 0; y < size[1]; y += BOX[1]) for (let x = 0; x < size[0]; x += BOX[0]) boxes.push([x, y, z]);
      let done = 0;
      const values = taught.classes.map((c) => (c.value === nothing ? 0 : c.value));
      await each(boxes, this.lanes.length + 1, async (lo) => {
        control.signal.throwIfAborted();
        const box = lo.map((v, k) => Math.min(BOX[k], size[k] - v)) as Vec3;
        const b = await this.block(session, lo, box, eye, true);
        if (b === undefined) throw new Error("the image is not placed on the label volume");
        const got = await this.ask<{ classes: Uint8Array; chances?: Float32Array }>({ type: "classify", ...b, eye, chances: this.maps }, { transfer: [b.block.buffer as ArrayBuffer], signal: control.signal });
        volume.addBlock(lo, box, Uint32Array.from(got.classes, (k) => values[k]));
        maps.forEach((map, m) => {
          const k = taught.classes.indexOf(wanted[m]);
          let i = 0;
          for (let z = 0; z < box[2]; ++z) for (let y = 0; y < box[1]; ++y) for (let x = 0, o = lo[0] + size[0] * (lo[1] + y + size[1] * (lo[2] + z)); x < box[0]; ++x, ++i) map[o + x] = got.chances![i * taught.classes.length + k];
        });
        ++done;
        this.status = `Classifying the whole volume: ${Math.round((100 * done) / boxes.length)} %`;
        this.host.changed();
      });
      volume.unread = session.volume.unread;
      const made = await this.host.open(volume, session, wanted);
      for (const [m, c] of wanted.entries()) if (maps[m] !== undefined) await this.host.addMap(made, c.value, `Chance of ${c.name || c.value}`, maps[m]);
      this.made = made.layer;
      this.host.back(session);
      this.show(undefined);
      this.ctx.log.info(`“${made.layer}” is ${session.layer}'s image classified whole, ${size.join(" × ")} voxels, by ${this.opened ?? `the examples painted in ${session.layer} (${taught.counts.reduce((a, b) => a + b, 0).toLocaleString("en-GB")} voxels)`}.`);
    } catch (e) {
      if (!control.signal.aborted) this.ctx.ui.toast(`Could not classify the volume: ${(e as Error).message}`, "error");
    } finally {
      this.running = undefined;
      this.status = undefined;
      if (this.live === undefined) this.clear();
      this.host.changed();
    }
  }

  /** Uses a classifier saved before, on this volume's image. */
  use(session: Session, taught: Taught, name: string): void {
    this.clear();
    this.taught = { ...taught, of: session.id, counts: [] };
    this.opened = name;
    this.nothing.set(session.id, taught.empty);
    ++this.version;
    this.show(session);
  }

  /** Goes back to what is painted. */
  letGoOfFile(): void {
    this.opened = undefined;
    this.taught = undefined;
    this.show(this.live);
  }

  closed(session: Session): void {
    this.nothing.delete(session.id);
    if (this.made === session.layer) this.made = undefined;
    if (this.live === session) this.show(undefined);
  }

  dispose(): void {
    this.running?.abort();
    this.running = this.live = undefined;
    this.clear();
    this.off();
    this.overlay.dispose();
  }
}

/** Voxels of all maps together that are held at once. */
const MOST_MAPPED = 2 ** 28;

/** Runs `f` over all, so many at a time; the first error ends it. */
async function each<T>(all: readonly T[], atOnce: number, f: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  await Promise.all(
    Array.from({ length: Math.min(atOnce, all.length) }, async () => {
      while (next < all.length && !failed) {
        try {
          await f(all[next++]);
        } catch (e) {
          failed = true;
          throw e;
        }
      }
    }),
  );
}

/** A tile's classes as a picture, a pixel a voxel, tinted in their colours. */
function picture(classes: Uint8Array, tile: Tile, colours: string[]): HTMLCanvasElement {
  const [u, w] = [0, 1, 2].filter((k) => k !== tile.axis);
  const image = document.createElement("canvas");
  image.width = tile.size[u];
  image.height = tile.size[w];
  const g = image.getContext("2d")!;
  const pixels = g.createImageData(image.width, image.height);
  const rgb = colours.map((c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)));
  for (let i = 0; i < classes.length; ++i) {
    const c = rgb[classes[i]] ?? [0, 0, 0];
    pixels.data[4 * i] = c[0];
    pixels.data[4 * i + 1] = c[1];
    pixels.data[4 * i + 2] = c[2];
    pixels.data[4 * i + 3] = 110;
  }
  g.putImageData(pixels, 0, 0);
  return image;
}
