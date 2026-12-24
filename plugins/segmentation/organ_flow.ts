/**
 * Mask the organ, as the panel and the views show it: a run (./organ_model.ts)
 * on the current label volume's image, its mask proposed over the views,
 * then marks that correct it, how closely it keeps to the organ, and Accept,
 * which paints it with the active segment as one stroke.
 *
 * Its states: `running`; `review`, the mask shown (a click on a piece left
 * out, or a box round it, adds it; with Shift, one that does not belong is
 * taken away); `boxes`, the user drawing tight boxes in a few sections, for an
 * organ the automatic start did not find; `failed`, the model could not be had
 * (`problem` says why), to try again.  Whatever runs can be stopped: before
 * there is a mask that ends it, after that the mask stays as it was.
 */
import type { PlatformContext } from "@ngplatform/sdk";
import { voxelEdges } from "../annotations/geometry.js";
import { type Vec3, voxelIndex } from "./kernels.js";
import { modelProblem } from "./model_files.js";
import type { Keep, Mark, SectionBox } from "./organ_mask.js";
import { OrganRun, readingGrid } from "./organ_model.js";
import type { Mask } from "./quick_select.js";
import { sectionAxes } from "./sam.js";
import { MOBILE_SAM, type SamModel } from "./sam_model.js";
import { MASK_BUDGET } from "./sammed3d.js";
import type { Session } from "./session.js";

/** Boxes asked for, and the fewest a run takes. */
export const BOXES = 5;
export const LEAST_BOXES = 2;

/** What the flow needs of the editor. */
export interface OrganHost {
  /** Shows `mask` as the one proposed (undefined: none). */
  propose(session: Session, mask: Mask | undefined): void;
  /** Brings a mask just made into view, if it does not fit there. */
  frame(session: Session, mask: Mask): void;
  /** The tool that marks sections is on. */
  marking(): void;
  changed(): void;
}

export class OrganFlow {
  state: "running" | "review" | "boxes" | "failed" = "running";
  /** Why it failed. */
  problem = "";
  /** What is being done, and how far along. */
  status: { text: string; fraction?: number } | undefined = { text: "Reading the image…" };
  keep: Keep = "tissue";
  /** How far the three directions agreed at first (undefined before a mask). */
  agreement: number | undefined;
  /** Boxes drawn, in label voxels. */
  readonly boxes: SectionBox[] = [];
  /** Marks that can be taken back (the last few). */
  marked = 0;
  /** The mark last made, to show in its section. */
  marks: { axis: number; index: number; points: { at: Vec3; positive: boolean }[] } | undefined;
  private runner: OrganRun | undefined;
  private abort = new AbortController();
  private ended = false;
  /** A mask was made: a step stopped or failed after that goes back to it. */
  made = false;

  constructor(
    private readonly ctx: PlatformContext,
    readonly session: Session,
    private readonly model: SamModel,
    private readonly host: OrganHost,
  ) {}

  /** Stops the step under way: a mark or a change of edge goes back to the mask as it was. (Without a mask yet, the editor ends the whole of it.) */
  stopStep(): void {
    if (this.state === "running" && this.made) this.abort.abort();
  }

  /** Ends it: the run stopped, the encodings let go. */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.abort.abort();
    this.runner?.dispose();
    this.runner = undefined;
  }

  private tell(text: string, fraction?: number): void {
    if (this.ended) return;
    this.status = { text, fraction };
    this.host.changed();
  }

  /** Runs from the automatic start, or from the boxes drawn. Returns whether a mask came. */
  async run(boxes: SectionBox[] = []): Promise<boolean> {
    const { session } = this;
    this.abort = new AbortController();
    const { signal } = this.abort;
    this.state = "running";
    this.made = false;
    this.marks = undefined;
    this.marked = 0;
    this.host.propose(session, undefined);
    this.tell("Reading the image…");
    this.runner?.dispose();
    const runner = (this.runner = new OrganRun(this.model));
    const t0 = performance.now();
    try {
      const levels = await placed(session, signal);
      const grid = readingGrid(levels);
      if (grid === undefined) throw new Error("The image has no level coarse enough to look at whole.");
      const labels = session.volume.size;
      // The grid lies over the label volume's box: voxel i is centred at label voxel (i + ½) · f − ½.
      const f = labels.map((v, k) => v / grid.size[k]);
      const toLabel = [f[0], 0, 0, f[0] / 2 - 0.5, 0, f[1], 0, f[1] / 2 - 0.5, 0, 0, f[2], f[2] / 2 - 0.5, 0, 0, 0, 1];
      const data = await session.imageGrid(grid.level, toLabel, grid.size, signal);
      signal.throwIfAborted();
      if (data === undefined) throw new Error("Choose an image under “Image values”.");
      const edges = voxelEdges(session.placement()?.voxelToMm ?? session.volume.voxelToRas);
      const spacing = f.map((v, k) => v * edges[k]) as Vec3;
      const onGrid = boxes.map((b) => {
        const [u, w] = sectionAxes(b.axis);
        return { axis: b.axis, index: Math.min(grid.size[b.axis] - 1, Math.floor((b.index + 0.5) / f[b.axis])), lo: [b.lo[0] / f[u], b.lo[1] / f[w]], hi: [b.hi[0] / f[u], b.hi[1] / f[w]] } as SectionBox;
      });
      const report = await runner.run({ data, size: grid.size, spacing, boxes: onGrid }, (text, fraction) => this.tell(text, fraction), signal);
      this.agreement = report.first;
      this.made = true;
      const mask = await this.show();
      if (mask === undefined) return false;
      this.host.frame(session, mask);
      this.ctx.log.info(`Mask of the organ in ${session.layer}: ${Math.round((performance.now() - t0) / 1000)} s on ${this.model.running === "webgpu" ? "the GPU" : "the processor"}; the three directions agreed to ${report.first.toFixed(2)}.`);
      return true;
    } catch (e) {
      if (this.ended || signal.aborted) return false;
      // Not the image's fault: the model's files did not come.
      if (this.model.state === "failed") {
        this.state = "failed";
        this.status = undefined;
        this.problem = modelProblem(MOBILE_SAM.name, (e as Error).message);
        this.ctx.log.error(`${this.problem} (${(e as Error).message})`);
        this.host.changed();
        return false;
      }
      throw e;
    }
  }

  /** The mask as `keep` has it, proposed over the views. */
  private async show(): Promise<Mask | undefined> {
    this.tell("Drawing the mask…");
    const mask = await this.runner!.mask(this.keep, [...this.session.volume.size] as Vec3, MASK_BUDGET);
    if (this.ended) return undefined;
    this.state = "review";
    this.status = undefined;
    this.host.propose(this.session, mask);
    this.host.marking();
    this.host.changed();
    return mask;
  }

  async setKeep(keep: Keep): Promise<void> {
    if (this.state !== "review" || keep === this.keep) return;
    const before = this.keep;
    this.keep = keep;
    this.state = "running";
    await this.guarded(async () => {
      try {
        await this.show();
      } catch (e) {
        this.keep = before;
        throw e;
      }
    });
  }

  /** Boxes are drawn from here on, until Run. */
  askBoxes(): void {
    if (this.state === "running") return;
    this.state = "boxes";
    this.host.marking();
    this.host.changed();
  }

  /** Back to the mask, the boxes forgotten. */
  dropBoxes(): void {
    this.boxes.length = 0;
    if (this.made) this.state = "review";
    this.host.changed();
  }

  /** A click or a box in a section (label voxels). */
  async mark(axis: number, a: Vec3, b: Vec3, dragged: boolean, unwanted: boolean): Promise<void> {
    if (this.state === "running") {
      this.ctx.ui.toast("The organ's mask is being worked out: wait for it, or stop it.");
      return;
    }
    const [u, w] = sectionAxes(axis);
    const lo: [number, number] = [Math.min(a[u], b[u]), Math.min(a[w], b[w])];
    const hi: [number, number] = [Math.max(a[u], b[u]) + 1, Math.max(a[w], b[w]) + 1];
    if (this.state === "boxes") {
      if (!dragged) return this.ctx.ui.toast("Drag a tight box round the organ in this section.");
      if (this.boxes.length && this.boxes[0].axis !== axis) return this.ctx.ui.toast("Draw every box in the same view, in sections well apart.");
      const same = this.boxes.findIndex((x) => x.index === a[axis]);
      if (same >= 0) this.boxes.splice(same, 1);
      this.boxes.push({ axis, index: a[axis], lo, hi });
      this.host.changed();
      return;
    }
    const n = this.runner!.size;
    const f = this.session.volume.size.map((v, k) => v / n[k]);
    const to = (v: number, k: number) => Math.min(n[k] - 1, Math.max(0, voxelIndex((v + 0.5) / f[k] - 0.5)));
    const mark: Mark = { axis, index: to(a[axis], axis), wanted: !unwanted, ...(dragged ? { box: { lo: [lo[0] / f[u], lo[1] / f[w]], hi: [hi[0] / f[u], hi[1] / f[w]] } } : { point: { u: to(a[u], u), w: to(a[w], w) } }) };
    this.marks = { axis, index: a[axis], points: dragged ? [] : [{ at: a, positive: !unwanted }] };
    this.state = "running";
    this.abort = new AbortController();
    this.tell(unwanted ? "Taking it away…" : "Adding it…");
    await this.guarded(async () => {
      const done = await this.runner!.mark(mark, (text, fraction) => this.tell(text, fraction), this.abort.signal);
      if (done.refused !== undefined) {
        this.state = "review";
        this.status = undefined;
        this.ctx.ui.toast(done.refused);
        this.host.changed();
        return;
      }
      ++this.marked;
      await this.show();
    });
  }

  /** Takes back the last mark. */
  async undoMark(): Promise<void> {
    if (this.state !== "review" || this.marked === 0) return;
    this.state = "running";
    await this.guarded(async () => {
      this.marked = (await this.runner!.undoMark()) ? this.marked - 1 : 0;
      this.marks = undefined;
      await this.show();
    });
  }

  /** A step after a mask was made: failing, the mask shown stays. */
  private async guarded(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (e) {
      if (this.ended) return;
      this.state = "review";
      this.status = undefined;
      if (this.abort.signal.aborted) this.marks = undefined;
      else this.ctx.ui.toast(`The mask was not changed: ${(e as Error).message}`, "error");
      this.host.changed();
    }
  }
}

/** The image's levels on the label volume's axes, once both layers are placed (a layer just made takes a moment). */
async function placed(session: Session, signal: AbortSignal): Promise<Vec3[]> {
  for (let i = 0; i < 100; ++i) {
    const levels = session.referenceGrids();
    if (levels !== undefined) return levels;
    await new Promise((resolve) => setTimeout(resolve, 100));
    signal.throwIfAborted();
  }
  throw new Error("The image is not placed over the label volume (has it loaded?). Choose one under “Image values”.");
}
