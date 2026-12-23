/**
 * The worker holding an organ's working image and 3-D mask (./organ_mask.ts)
 * while ./organ_model.ts takes it and the model through a run: each step is
 * a call by name.
 */
/// <reference lib="webworker" />
import type { Vec3 } from "./kernels.js";
import { type Ask, halved, type Keep, type Mark, type MarkResult, OrganMask, type PassReport, type SectionBox, type SectionPrompt } from "./organ_mask.js";
import type { Mask } from "./quick_select.js";

/** At most this many voxels in the working image: a finer read is averaged down. */
export const WORKING_VOXELS = 8e6;

export interface OrganCalls {
  start(o: { data: Float32Array; size: Vec3; spacing: Vec3; boxes: SectionBox[] }): { sections: number; size: Vec3; empty: boolean };
  image(section: number): Float32Array;
  prompts(): (SectionPrompt | undefined)[];
  finish(answers: (Float32Array | undefined)[]): PassReport;
  /** Starts a mark; `answer` goes on with it, until it is done. */
  mark(mark: Mark): MarkStep;
  answer(answers: Float32Array[]): MarkStep;
  /** Gives up the mark under way. */
  stopMark(): void;
  undoMark(): boolean;
  mask(o: { keep: Keep; labels: Vec3; budget: number }): Mask;
}

export type MarkStep = { next: Ask } | { done: MarkResult };

const scope = self as unknown as DedicatedWorkerGlobalScope;
let run: OrganMask | undefined;
let marking: ReturnType<OrganMask["mark"]> | undefined;
/** The sections there were before the mark under way. */
let before = 0;
const stepped = (r: IteratorResult<Ask, MarkResult>): MarkStep => (r.done ? { done: r.value } : { next: r.value });

const calls: OrganCalls = {
  start({ data, size, spacing, boxes }) {
    // The boxes come on the grid read; each halving halves them too.
    while (size[0] * size[1] * size[2] > WORKING_VOXELS) {
      const h = halved(data, size);
      const f = h.size.map((v, k) => v / size[k]) as Vec3;
      spacing = spacing.map((s, k) => s / f[k]) as Vec3;
      boxes = boxes.map((b) => {
        const [u, w] = [0, 1, 2].filter((k) => k !== b.axis);
        return { axis: b.axis, index: Math.min(h.size[b.axis] - 1, Math.floor(b.index * f[b.axis])), lo: [b.lo[0] * f[u], b.lo[1] * f[w]], hi: [b.hi[0] * f[u], b.hi[1] * f[w]] };
      });
      ({ data, size } = h);
    }
    run = new OrganMask(data, size, spacing, boxes);
    return { sections: run.sections.length, size, empty: run.empty };
  },
  image: (section) => run!.modelImage(section),
  prompts: () => run!.prompts(),
  finish: (answers) => run!.finish(answers),
  mark: (mark) => {
    before = run!.sections.length;
    return stepped((marking = run!.mark(mark)).next());
  },
  answer: (answers) => stepped(marking!.next(answers)),
  stopMark: () => {
    if (marking !== undefined) run!.stopMark(before);
    marking = undefined;
  },
  undoMark: () => run!.undoMark(),
  mask: ({ keep, labels, budget }) => run!.onLabels(keep, labels, budget),
};

scope.onmessage = (e: MessageEvent<{ id: number; call: keyof OrganCalls; arg: never }>) => {
  const { id, call, arg } = e.data;
  try {
    const value = calls[call](arg);
    const buffer = value instanceof Float32Array ? value.buffer : call === "mask" ? (value as Mask).data.buffer : undefined;
    scope.postMessage({ id, value }, buffer ? [buffer as ArrayBuffer] : []);
  } catch (err) {
    scope.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
  }
};
