/**
 * A whole organ's mask from MobileSAM, run in this page: the steps of
 * ./organ_mask.ts (in ./organ_worker.ts) and the model (./sam_worker.ts)
 * taken in turn.
 *
 * Without a GPU adapter the model runs on WebAssembly, on one thread unless
 * the page is cross-origin isolated (a plain web host cannot be), so several
 * workers of it share the sections then; each holds the encodings it made,
 * and answers for them.
 */
import type { Vec3 } from "./kernels.js";
import { type Keep, type Mark, type MarkResult, PASSES, type PassReport, type SectionBox, type SectionPrompt } from "./organ_mask.js";
import type { OrganCalls } from "./organ_worker.js";
import type { Mask } from "./quick_select.js";
import { SamModel } from "./sam_model.js";

/** The working image is read from the finest level with no more voxels than this. */
export const READ_VOXELS = 3e7;
/** The coarsest level is read whole, in steps, up to this many voxels; past it the image has no level coarse enough. */
export const MOST_VOXELS = 5e8;
/** The level an organ's mask is made on unless another is chosen: the finest that is no finer than the mask needs. */
export function suggestedLevel(levels: { size: number[] }[]): number {
  const i = levels.findIndex((l) => l.size[0] * l.size[1] * l.size[2] <= READ_VOXELS);
  return i >= 0 ? i : Math.max(0, levels.length - 1);
}

/** The model's workers at most, each about 300 MB. */
export const WORKERS = 6;

/** An image level's voxels along the label volume's axes. */
export interface OrganLevel {
  level: number;
  size: Vec3;
}

/** The level and the grid the working image is read on; undefined when the image has no level coarse enough. */
export function readingGrid(levels: Vec3[]): OrganLevel | undefined {
  const voxels = (s: Vec3) => s[0] * s[1] * s[2];
  const level = levels.findIndex((s) => voxels(s) <= READ_VOXELS);
  if (level >= 0) return { level, size: levels[level] };
  // None: the smallest, taking every so many voxels.
  let least = 0;
  for (let i = 1; i < levels.length; ++i) if (voxels(levels[i]) < voxels(levels[least])) least = i;
  if (levels.length === 0 || voxels(levels[least]) > MOST_VOXELS) return undefined;
  const f = Math.cbrt(voxels(levels[least]) / READ_VOXELS);
  return { level: least, size: levels[least].map((v) => Math.max(1, Math.floor(v / f))) as Vec3 };
}

/** How many of the model's workers to use: one on a GPU or with threads, else half the processor's cores. */
export function workerCount(running: string, threads: number, cores: number): number {
  return running !== "wasm" || threads > 1 ? 1 : Math.max(1, Math.min(WORKERS, Math.floor(cores / 2)));
}

type Progress = (text: string, fraction?: number) => void;
type WithoutPromise<K extends keyof OrganCalls> = ReturnType<OrganCalls[K]>;

export class OrganRun {
  /** Set once it has run: the last pass's report, and the first's agreement of the three directions. */
  report: (PassReport & { first: number }) | undefined;
  private worker: Worker | undefined;
  private next = 0;
  private readonly waiting = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  /** The model's workers: the page's own, and more made for this run. */
  private models: SamModel[] = [];
  private sections = 0;
  /** The working grid's size. */
  size: Vec3 = [0, 0, 0];

  constructor(private readonly model: SamModel) {}

  private call<K extends keyof OrganCalls>(call: K, ...arg: Parameters<OrganCalls[K]>): Promise<WithoutPromise<K>> {
    if (this.worker === undefined) {
      this.worker = new Worker(new URL("./organ_worker.ts", import.meta.url), { type: "module", name: "organ mask" });
      this.worker.onmessage = (e: MessageEvent<{ id: number; value?: unknown; error?: string }>) => {
        const w = this.waiting.get(e.data.id);
        this.waiting.delete(e.data.id);
        if (e.data.error !== undefined) w?.reject(new Error(e.data.error));
        else w?.resolve(e.data.value);
      };
      this.worker.onerror = (e) => this.fail(e.message || "The mask's worker failed.");
    }
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.worker!.postMessage({ id, call, arg: arg[0] });
    });
  }

  private fail(why: string): void {
    for (const w of this.waiting.values()) w.reject(new Error(why));
    this.waiting.clear();
  }

  /** Lets go of the working image, the encodings and the workers made for this run. */
  dispose(): void {
    this.worker?.terminate();
    this.worker = undefined;
    this.fail("Stopped.");
    for (const m of this.models) if (m !== this.model) m.dispose();
    this.models = [];
    this.model.letGo();
  }

  /** The whole run: the working image (`data`, on a grid of `size` voxels of `spacing` mm) to a mask, with the user's boxes if given. */
  async run(image: { data: Float32Array; size: Vec3; spacing: Vec3; boxes?: SectionBox[] }, progress: Progress, signal: AbortSignal): Promise<PassReport & { first: number }> {
    const boxes = image.boxes ?? [];
    progress("Finding the organ…");
    const started = await this.call("start", { data: image.data, size: image.size, spacing: image.spacing, boxes });
    signal.throwIfAborted();
    this.sections = started.sections;
    this.size = started.size;
    if (started.empty) throw new Error("Found nothing brighter than the background to start from: draw boxes round the organ instead.");
    progress("Loading MobileSAM…");
    await this.model.load((loaded, total) => progress(`Downloading MobileSAM: ${(loaded / 1e6).toFixed(1)} of ${(total / 1e6).toFixed(1)} MB…`, loaded / total));
    signal.throwIfAborted();
    this.models = [this.model];
    const more = workerCount(this.model.running, this.model.threads, navigator.hardwareConcurrency || 2) - 1;
    for (let i = 0; i < more; ++i) {
      const m = new SamModel();
      m.provider = this.model.provider;
      this.models.push(m);
    }
    await this.encode(Array.from({ length: this.sections }, (_, k) => k), progress, signal);
    let report: PassReport | undefined;
    let first = 0;
    const passes = boxes.length ? PASSES.boxes : PASSES.auto;
    for (let p = 0; p < passes; ++p) {
      report = await this.pass((done) => progress(`Masking, pass ${p + 1} of ${passes}…`, (p + done) / passes), signal);
      if (p === (boxes.length ? 1 : 0)) first = report.agreement;
    }
    return (this.report = { ...report!, first });
  }

  private key = (section: number) => `organ/${section}`;

  /** The model's worker holding a section's encoding (sections are numbered in order, so new ones are shared evenly too). */
  private holder(section: number): SamModel {
    return this.models[section % this.models.length];
  }

  /** Encodes sections, each model's worker its own at once, telling how long is left. */
  private async encode(sections: number[], progress: Progress, signal: AbortSignal): Promise<void> {
    let done = 0;
    let from = 0;
    await Promise.all(
      this.models.map(async (m) => {
        await m.load();
        for (const k of sections) {
          if (this.holder(k) !== m) continue;
          signal.throwIfAborted();
          await m.hold(this.key(k), await this.call("image", k));
          ++done;
          // Timed from the first one done: the model's first run is slower.
          from ||= performance.now();
          const left = done > this.models.length ? ((performance.now() - from) / (done - 1)) * (sections.length - done) : undefined;
          progress(`Encoding section ${done} of ${sections.length}${left === undefined ? "" : `, about ${wait(left)} left`}…`, done / sections.length);
        }
      }),
    );
    signal.throwIfAborted();
  }

  private async pass(progress: (done: number) => void, signal: AbortSignal): Promise<PassReport> {
    const prompts = await this.call("prompts");
    const answers: (Float32Array | undefined)[] = prompts.map(() => undefined);
    let done = 0;
    await Promise.all(
      this.models.map(async (m) => {
        for (let k = 0; k < prompts.length; ++k) {
          const p: SectionPrompt | undefined = prompts[k];
          if (p === undefined || this.holder(k) !== m) continue;
          signal.throwIfAborted();
          answers[k] = await m.ask(this.key(k), p);
          progress(++done / prompts.length);
        }
      }),
    );
    signal.throwIfAborted();
    return this.call("finish", answers);
  }

  /** Adds what the user points at to the mask, or takes it away (./organ_mask.ts `mark`). */
  async mark(mark: Mark, progress: Progress, signal: AbortSignal): Promise<MarkResult> {
    try {
      return await this.follow(mark, progress, signal);
    } catch (e) {
      // Stopped (or failed) part way: the mask is as it was, and the next mark starts from there.
      if (this.worker !== undefined) await this.call("stopMark");
      throw e;
    }
  }

  private async follow(mark: Mark, progress: Progress, signal: AbortSignal): Promise<MarkResult> {
    let step = await this.call("mark", mark);
    while ("next" in step) {
      const { encode, ask } = step.next;
      if (encode.length) await this.encode(encode, (_, done) => progress("Following it through the sections…", done), signal);
      const answers: Float32Array[] = [];
      await Promise.all(
        this.models.map(async (m) => {
          for (let i = 0; i < ask.length; ++i) if (this.holder(ask[i].section) === m) answers[i] = await m.ask(this.key(ask[i].section), ask[i].prompt);
        }),
      );
      signal.throwIfAborted();
      step = await this.call("answer", answers);
    }
    return step.done;
  }

  /** Takes back the last mark; whether there was one. */
  undoMark(): Promise<boolean> {
    return this.call("undoMark");
  }

  /** The mask on the label grid. */
  mask(keep: Keep, labels: Vec3, budget: number): Promise<Mask> {
    return this.call("mask", { keep, labels, budget });
  }
}

/** A time in words: seconds to the nearest 5, or minutes. */
function wait(ms: number): string {
  const s = Math.max(5, 5 * Math.round(ms / 5000));
  return s < 90 ? `${s} s` : `${Math.round(s / 60)} min`;
}
