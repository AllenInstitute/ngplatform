/**
 * Label volumes being edited, and the tools that draw in them: what the
 * Segmentation tab (./panel.ts) and the tool bar over the views
 * (./toolbar.ts) show and change.
 *
 *  - A new segmentation layer: an empty label volume on the grid of an
 *    image or a segmentation (a level of it: the same voxels and
 *    placement), or a copy of a segmentation's labels; or a NIfTI label
 *    image opened to edit.
 *  - Tools, in the views (./painter.ts): Move (Neuroglancer's own), a
 *    brush (a ball, or its disc in the section), an eraser, fills of the
 *    section and of a box round the click, a picker, and quick select
 *    (./quick_select.ts: by threshold, or by MobileSAM, ./sam_model.ts),
 *    spread to neighbouring sections.  Brush and fills can be limited to
 *    an intensity range of an image.
 *  - Mask the organ (./organ_flow.ts): a 3-D mask of the whole organ from
 *    MobileSAM, proposed as quick select's is, corrected by clicks.
 *  - Segments (./segments.ts): the active one, new ones, names, colours,
 *    shown or hidden, gone to, merged and deleted; and their groups
 *    (./segment_groups.ts), kept in the plugin's per-scene state.
 *  - Undo and redo of strokes; Save as NIfTI or OME-Zarr (./save.ts).
 *  - A segmentation too large to copy edited in place, copy-on-write
 *    (./cow_volume.ts): its chunks read from it until edited; every tool
 *    first reads the chunks it may reach (`ready`); its edits saved alone
 *    (and opened again over it) or the whole volume saved as a job.
 *
 * The volume lives in the page (./label_volume.ts) and shows as a
 * segmentation layer that reads it as an OME-Zarr store (./session.ts).
 */
import type { Disposer, PlatformContext, ViewPanelInfo } from "@ngplatform/sdk";
import { UNKNOWN_SIZE } from "@ngplatform/sdk/format";
import { downloadBlob, el, safeFileName } from "@ngplatform/sdk/dom";
import { niftiFile } from "@ngplatform/sdk/volume_out";
import type { DicomSource } from "@ngplatform/sdk/dicom";
import { incomplete } from "@ngplatform/sdk/pieces";
import { cleanAddress, type ImageUse, makerText, makeRecord, recordAttributes, type ResultRecord, saveRecord, voxelSizeOf } from "@ngplatform/sdk/record";
import { layerSourceUrl } from "@ngplatform/sdk/sources";
import { askUnit } from "@ngplatform/sdk/units";
import { mmOf, toGlobal, toVoxel, voxelEdges } from "../annotations/geometry.js";
import { space as spaceOf } from "../annotations/scene.js";
import { fileName, fmt } from "../annotations/ui.js";
import { type ImageLevel, layerStore, readableImages, type Voxels } from "../annotations/voxels.js";
import { zipFiles } from "../registration/volume_io.js";
import { originalSource } from "../volume-view/masked.js";
import { storeOf, withoutStep } from "../volume-view/sources.js";
import { VoxelClassifier } from "./classifier.js";
import { ProbabilityMaps } from "./maps.js";
import { Masks } from "./masks.js";
import { CowVolume, type Original } from "./cow_volume.js";
import { chooseUndo } from "@ngplatform/sdk/undo";
import { Stroke } from "./history.js";
import { cut, type Drawn, type Point } from "./cut.js";
import { EdgeSelect } from "./edge_method.js";
import { follow, type Run, Runs } from "./pieces.js";
import { Splitter } from "./split_client.js";
import { halo, MAX_HALO, type MorphOp, type MorphTile, morphTile, readMask, tiles } from "./morphology.js";
import { ballReach, ballShape, dabsBetween, fillOutline, floodFill, type ImageBlock, inRange, interpolate, type Paint, paintBall, paintVoxels, relabel, sameLabel, type Vec3, voxelIndex } from "./kernels.js";
import { discard, type KeptInfo, kept, restore, restoreInto, storageUse } from "./keep.js";
import { type Box, CHUNK, LABEL_ARRAYS, LABEL_MAX, type LabelType, LabelVolume } from "./label_volume.js";
import { BRUSHING, DRAWING, EDITING, PREVIEWING, SEGMENTATION_PANEL, SELECTING } from "./manifest.js";
import { Painter, type ViewPoint } from "./painter.js";
import { maskCount, PreviewOverlay } from "./preview.js";
import { type Mask, type Prompt, type QuickSelectMethod, type QuickSelectRequest, QuickSelectRegistry } from "./quick_select.js";
import { layerWindow, sectionAxes, sectionBounds, stackMasks } from "./sam.js";
import { SamModel, samMethod } from "./sam_model.js";
import { modelProblem } from "./model_files.js";
import { OrganFlow } from "./organ_flow.js";
import { suggestedLevel } from "./organ_model.js";
import { MedSam2Model, medsam2Method } from "./medsam2_model.js";
import { SamMed3dModel, sammed3dMethod } from "./sammed3d_model.js";
import { cropped, editsZarr, niftiBytes, niftiParts, omeZarr, overlapZarr, pruneStore, readEdits, readOverlap, type SavedLabel, writeFile, writeStore, writeWhole } from "./save.js";
import { holds } from "./superpixels.js";
import { SegmentSurfaces } from "./segment_surface.js";
import { SaveWorker } from "./save_client.js";
import { addGroup, assign, editGroup, groupOf, members, readGroups, removeGroup, type SegmentationSaved, type VolumeGroups } from "./segment_groups.js";
import { LIST_MAX, nextSegment, nextSegments, type SegmentRow, segmentRows, type SegmentsState, visibility, withVisibility } from "./segments.js";
import { PALETTE_SEGMENTS, type Reference, Session } from "./session.js";
import { brushes, cycle, draws, type Job, jobOf, selects, stepRadius, type Tool, TOOLS, WAYS } from "./tools.js";

/** How long the model's worker stays after Quick select is left (ms). */
export const SAM_RELEASE_WAIT = 30_000;
/** How long a removed label layer's volume waits before it is let go (ms): a layer replaced shows again within it. */
export const RELEASE_WAIT = 1000;
/** A NIfTI holds every voxel: beyond this, save the painted box only. */
export const MAX_NIFTI = 2 * 2 ** 30;
/** A save's progress is drawn at most this often. */
export const SAVE_PROGRESS_MS = 250;
/** Voxels read to open a label image or copy a segmentation. */
export const MAX_COPY = 512 * 2 ** 20;
/** The block a copy is read in, in voxels. */
const COPY_BLOCK: Vec3 = [256, 256, 64];
/** Edited in place, a tool reads at most this many bytes of chunks before it runs (256 chunks of 64³ at 32 bits). */
export const MAX_REACH_BYTES = 256 * 2 ** 20;

/** Edited in place, a segment is followed through at most this many chunks to find its pieces (read a row at a time). */
const MAX_FOLLOWED = 2048;
/** The most pieces of a segment made segments of their own at once. */
const MAX_PARTS = 100_000;

const plural = (n: number, what: string) => `${n.toLocaleString()} ${what}${n === 1 ? "" : "s"}`;

/** What Grow, Shrink, Smooth and Split start at (mm): 1 mm for a scan of the body, two voxels where they are finer than half of that, one where coarser. */
export const usualAmount = (voxel: number): number => +(voxel > 1 ? voxel : Math.min(1, 2 * voxel)).toPrecision(2);

/** The chunks a tool may read at once in a volume edited in place. */
export function reachChunks(volume: LabelVolume): number {
  return Math.floor(MAX_REACH_BYTES / (CHUNK ** 3 * LABEL_ARRAYS[volume.type].BYTES_PER_ELEMENT));
}

/**
 * The largest box round `seed` within `lo`..`hi` (an axis one voxel thick,
 * a section's, kept as it is) that touches at most `max` chunks, and
 * whether it is smaller than the box asked for.
 */
export function capBox(seed: Vec3, lo: Vec3, hi: Vec3, max: number, chunksIn: (lo: Vec3, hi: Vec3) => number): { lo: Vec3; hi: Vec3; capped: boolean } {
  if (chunksIn(lo, hi) <= max) return { lo, hi, capped: false };
  const box = (r: number) => ({
    lo: lo.map((v, k) => (hi[k] - v <= 1 ? v : Math.max(v, seed[k] - r))) as Vec3,
    hi: hi.map((v, k) => (v - lo[k] <= 1 ? v : Math.min(v, seed[k] + r + 1))) as Vec3,
  });
  let a = 0;
  let b = Math.max(...hi.map((v, k) => v - lo[k]));
  while (a < b) {
    const m = Math.ceil((a + b) / 2);
    const t = box(m);
    if (chunksIn(t.lo, t.hi) <= max) a = m;
    else b = m - 1;
  }
  return { ...box(a), capped: true };
}

/** The level a new label volume is made on unless another is chosen: the finest a NIfTI of it can be saved from (8 bits a voxel) and a copy can be made of, else the coarsest. */
export function drawingLevel(levels: ImageLevel[]): number {
  const i = levels.findIndex((l) => l.size[0] * l.size[1] * l.size[2] <= MAX_COPY);
  return i >= 0 ? i : Math.max(0, levels.length - 1);
}

/** The label volumes this plugin has open, for other plugins (Annotations' Statistics). */
export interface LabelVolumes {
  readonly sessions: readonly Session[];
}

/** What New makes: a label volume on a layer's grid, empty or (a segmentation's) a copy of its labels. */
export interface NewLayer {
  layer: string;
  level: number;
  type: LabelType;
  name: string;
  copy: boolean;
  /** Edit the segmentation in place (copy-on-write over its finest level) rather than copy it. */
  inPlace?: boolean;
}

type FilePicker = {
  showSaveFilePicker?(o?: unknown): Promise<FileSystemFileHandle>;
  showDirectoryPicker?(o?: unknown): Promise<FileSystemDirectoryHandle>;
};

/** What Save writes: NIfTI, OME-Zarr, or (drawn on a DICOM scan) a DICOM segmentation or radiotherapy outlines. */
export type SaveFormat = "nii.gz" | "zarr" | "dicom" | "outlines";

export class Editor implements LabelVolumes {
  readonly sessions: Session[] = [];
  /** The images shown only inside a label volume (masks.ts). */
  readonly masks: Masks;
  /** Segments' surfaces, in the 3-D view and as files. */
  readonly surfaces: SegmentSurfaces;
  /** Segments' probability maps, and the borders they set. */
  readonly maps: ProbabilityMaps;
  /** What is painted taken as examples, and the rest classified by them. */
  readonly classifier: VoxelClassifier;
  current: Session | undefined;
  /** The current volume is being edited: the tool bar shows and the tools' keys work. */
  editing = false;
  readonly quickSelect = new QuickSelectRegistry();
  /** Quick select's model (AI (MobileSAM)): its files, the runtime, the last timings. */
  readonly sam = new SamModel();
  readonly medsam2 = new MedSam2Model();
  readonly sammed3d = new SamMed3dModel();
  /** Compresses and writes saves off the main thread. */
  private readonly saver = new SaveWorker();
  private readonly painter: Painter;
  private readonly previewOverlay: PreviewOverlay;
  private readonly offs: Disposer[] = [];
  private readonly listeners = new Set<() => void>();

  // Tool settings (this visit).
  tool: Tool = "move";
  /** What is being done: the panel shows its part, the tool bar its tools. */
  job: Job = "paint";
  /** A label volume being made for a job. */
  starting = false;
  /** A label volume made for finding the organ: taken away again if that is stopped with nothing in it. */
  private organOwn: Session | undefined;
  /** The way of picking out a structure and the painting tool last used, to go back to. */
  private lastSelect: Tool = "ai";
  private lastPaint: Tool = "brush";
  fill3d = false;
  /** The active segment. */
  value = 1;
  radius = 5;
  unit: "mm" | "µm" | "voxels" = "voxels";
  /** The radius is still the one chosen for the volume's size (none set by hand). */
  private autoRadius = true;
  shape: "ball" | "disc" | "patch" = "disc";
  overwrite: "all" | "empty" = "all";
  eraseOnly = false;
  /** The lasso paints the active segment, or erases (as Erase does: any segment, or the active one only). */
  lassoErase = false;
  limit = false;
  low = 0;
  high = 255;
  fillBy: "image" | "label" = "label";
  reach = 32;
  method = "threshold";
  /**
   * The model the AI segment tool uses.  Section by section at first: from
   * one box on a T1 at 1 mm it found the thalamus and the putamen with a
   * Dice of 0.86 and 0.80, 3-D at once with 0.40 and 0.54.
   */
  aiMethod = "medsam2";
  tolerance = 0.1;
  /** Quick select shows its mask first (Enter paints it, Escape drops it), or paints at once. */
  quickMode: "preview" | "paint" = "preview";
  /** Quick select's mask waiting to be accepted or cancelled; `axis` is the section's normal when it came from a 2-D view. */
  pending: { session: Session; mask: Mask; voxels: number; axis?: number } | undefined;
  /** The organ's mask being made or looked at. */
  organ: OrganFlow | undefined;
  /** A model method looks at least this many voxels across round the prompt. */
  quickContext = 256;
  /** What quick select is doing while it takes a while (a download, an embedding, spreading), and how far along. */
  quickStatus: { text: string; fraction?: number } | undefined;
  /** For a method that refines: the prompts given in one section so far (a box, clicks wanted or not). */
  quickPrompts: { session: Session; method: string; axis: number; index: number; box?: { lo: Vec3; hi: Vec3 }; points: { at: Vec3; positive: boolean }[] } | undefined;
  /** Following a structure goes at most this many sections each way (it stops where the structure ends). */
  spreadCount = 15;
  /** Grow, Shrink, Smooth and Split: by this much (mm; σ for Smooth), each volume its own; until chosen, what suits its voxels. */
  get morphAmount(): number {
    const s = this.current;
    return s?.amount ?? (s === undefined ? 1 : usualAmount(Math.min(...voxelEdges(s.volume.voxelToRas))));
  }
  set morphAmount(mm: number) {
    if (this.current !== undefined) this.current.amount = mm;
  }
  /** Those, in 3-D or in the section in view. */
  morphScope: "3d" | "section" = "3d";
  private readonly splitter = new Splitter();
  /** The Cut tool: in two along a line, or out what is inside an outline. */
  cutBy: "line" | "outline" = "line";
  /** Pieces of fewer voxels than this are small ones. */
  smallPiece = 100;
  saveFormat: SaveFormat = "nii.gz";
  /** With a DICOM segmentation, a report of its segments' measures beside it. */
  saveReport = false;
  saveCrop = false;
  /** Edited in place: save the edits only, or the whole volume (a job). */
  saveInPlace: "edits" | "whole" = "edits";
  /**
   * A save under way (how far), or the last one failed (why), for the
   * panel's status line; undefined when there is nothing to report.  A save
   * done is said in a toast and in Activity.
   */
  saveStatus: { kind: "progress" | "error"; text: string } | undefined;
  /** Label volumes kept in this browser and not open now. */
  keptHere: KeptInfo[] = [];
  /** This browser's storage for the site: what it holds and allows, and whether it is kept for good. */
  storage: { usage?: number; quota?: number; persisted?: boolean } = {};

  /** Work on the volume in order (a stroke's dabs may wait for image values). */
  private queue: Promise<void> = Promise.resolve();
  private brushing: Brushing | undefined;
  private last: Vec3 | undefined;
  private lastNormal: Vec3 | undefined;
  /** The voxel axis across the 2-D view last drawn in: interpolation runs along it. */
  private axis = 2;
  private quickStart: { voxel: Vec3; axis?: number; negative: boolean } | undefined;
  private quickAbort: AbortController | undefined;
  /** The same, while a structure is followed through the sections. */
  private following: AbortController | undefined;
  private quickEnd: Vec3 | undefined;
  /** The lasso's outline being drawn: the section (across `axis`, at `index`) and its points (u, w) in voxels. */
  private lasso: { session: Session; axis: number; index: number; points: [number, number][] } | undefined;
  private countsTimer: ReturnType<typeof setTimeout> | undefined;
  /** Volumes already looked for after a reload. */
  private readonly sought = new Set<string>();

  constructor(
    private readonly ctx: PlatformContext,
    private readonly voxels: Voxels,
  ) {
    this.masks = new Masks(ctx, () => this.sessions, () => this.changed());
    this.surfaces = new SegmentSurfaces(ctx, () => this.changed());
    this.maps = new ProbabilityMaps(ctx, this.voxels, () => this.sessions);
    this.classifier = new VoxelClassifier(ctx, {
      current: () => this.current,
      changed: () => this.changed(),
      open: async (volume, like, classes) => {
        const session = await Session.open(ctx, this.voxels, volume, volume.name);
        session.setReference(like.reference);
        for (const { value, name, colour } of classes) session.labels.set(value, { name, colour });
        this.adopt(session, false);
        session.changed(volume.keys());
        return session;
      },
      back: (session) => this.setCurrent(session),
      addMap: async (session, value, name, data) => {
        const file = niftiFile({ data, size: [...session.volume.size], type: "float32", voxelToRas: session.volume.voxelToRas }, { window: [0, 1] });
        const [found] = await ctx.workspace.local.open(new File([file as BlobPart], `${safeFileName(name, "chance")}.nii`), { derived: true });
        const dataset = ctx.viewer.layers().find((l) => l.name === session.layer)?.dataset;
        if (found === undefined || dataset === undefined) throw new Error(`${name} could not be added to the scene`);
        this.maps.set(session, value, ctx.workspace.addLayer(dataset, { name, source: found.source, type: "image", visible: false }, { quiet: true }));
      },
    });
    this.painter = new Painter(ctx, {
      down: (p, e) => this.down(p, e),
      drag: (p) => this.drag(p),
      up: () => this.up(),
      ring: (p) => this.ring(p),
      look: () => ({ colour: this.tool === "erase" || this.current === undefined ? undefined : this.current.colour(this.value) }),
      boxDrag: () => selects(this.tool),
      pathDrag: () => this.tool === "lasso",
      cuts: () => (this.tool === "cut" ? this.cutBy : undefined),
      cut: (panel, points) => this.cut(panel, points),
      wheel: (notches) => {
        if (!brushes(this.tool)) return false;
        this.brushSize(notches);
        return true;
      },
    });
    this.previewOverlay = new PreviewOverlay(ctx, {
      preview: () => {
        const p = this.pending?.session === this.current ? this.pending : undefined;
        const organ = this.organ?.session === this.current ? this.organ : undefined;
        const q = organ ? organ.marks : this.quickPrompts?.session === this.current ? this.quickPrompts : undefined;
        const boxes = organ?.state === "boxes" ? organ.boxes : undefined;
        const under = this.under;
        if (p === undefined && q === undefined && !boxes?.length && under !== undefined && under.session === this.current && brushes(this.tool) && this.shape === "patch") {
          const placement = under.session.placement();
          return placement && { mask: under.mask, faint: true, placement, colour: under.session.colour(this.value) };
        }
        const placement = this.current?.placement();
        if ((p === undefined && q === undefined && !boxes?.length) || placement === undefined) return undefined;
        return { mask: boxes ? undefined : p?.mask, faint: organ !== undefined, boxes, placement, colour: this.current!.colour(this.value), points: q && { axis: q.axis, index: q.index, points: q.points } };
      },
    });
    const edge = new EdgeSelect();
    this.offs.push(
      this.quickSelect.register(edge),
      () => edge.dispose(),
      ctx.services.provide("segmentation.quickSelect", this.quickSelect),
      ctx.services.provide("segmentation.labelVolumes", this as LabelVolumes),
      this.quickSelect.onChanged(() => this.changed()),
      this.quickSelect.register(samMethod(this.sam)),
      this.sam.onChanged(() => this.changed()),
      this.quickSelect.register(medsam2Method(this.medsam2)),
      this.medsam2.onChanged(() => this.changed()),
      this.quickSelect.register(sammed3dMethod(this.sammed3d)),
      this.sammed3d.onChanged(() => this.changed()),
    );
    const c = ctx.commands;
    c.register("segmentation.newLayer", () => ctx.ui.showPanel(SEGMENTATION_PANEL));
    c.register("segmentation.maskOrgan", () => {
      this.ctx.ui.showPanel(SEGMENTATION_PANEL);
      if (this.current !== undefined) void this.maskOrgan();
      else {
        const image = this.defaultImage();
        if (image !== undefined) void this.start("organ", image);
      }
    });
    c.register("segmentation.openNifti", () => this.pickNifti());
    c.register("segmentation.save", () => this.save());
    c.register("segmentation.tool", ({ tool, fill3d }: { tool: Tool; fill3d?: boolean }) => {
      if (!TOOLS.some((t) => t.id === tool)) return;
      if (fill3d !== undefined) this.fill3d = fill3d;
      this.setTool(tool);
    });
    c.register("segmentation.cycleTool", ({ step }: { step?: number }) => this.setTool(cycle(this.tool, step ?? 1)));
    c.register("segmentation.brushSize", ({ notches }: { notches?: number }) => this.brushSize(notches ?? 1));
    c.register("segmentation.newSegment", () => this.newSegment());
    c.register("segmentation.newOverlap", () => void this.newOverlap());
    c.register("segmentation.undo", () => this.undo(false));
    c.register("segmentation.redo", () => this.undo(true));
    c.register("segmentation.interpolate", () => this.interpolate());
    c.register("segmentation.lock", () => this.lock(this.value));
    c.register("segmentation.grow", () => this.morph("grow"));
    c.register("segmentation.shrink", () => this.morph("shrink"));
    c.register("segmentation.smooth", () => this.morph("smooth"));
    c.register("segmentation.separateParts", () => this.tidyPieces("separate"));
    c.register("segmentation.splitTouching", () => this.tidyPieces("split"));
    c.register("segmentation.keepLargest", () => this.tidyPieces("largest"));
    c.register("segmentation.removeSmall", () => this.tidyPieces("small"));
    c.register("segmentation.fillHoles", () => this.tidyPieces("holes"));
    c.register("segmentation.stopEditing", () => this.setEditing(false));
    c.register("segmentation.acceptPreview", () => this.acceptPreview());
    c.register("segmentation.cancelPreview", () => this.cancelPreview());
    // Each scene shows its own label volumes, as if it were a viewer of its
    // own: a layer removed (or another scene shown) ends editing the volume
    // it showed, and the scene's first volume becomes the current one.  A
    // label layer whose volume went with a reload comes back from the browser.
    // A label volume's layer selected in Layers is the volume shown here, unless another is being edited.
    let selected = ctx.workspace.selectedLayer();
    this.offs.push(
      ctx.workspace.onChanged(() => {
        const now = ctx.workspace.selectedLayer();
        if (now === selected) return;
        selected = now;
        const session = this.editing ? undefined : this.inScene().find((s) => s.layer === now);
        if (session !== undefined && session !== this.current) this.setCurrent(session);
        else this.changed();
      }),
      ctx.viewer.onLayersChanged(() => {
        const here = this.inScene();
        // A label layer renamed (or shown under another name in this scene): the session follows its store.
        const layers = this.ctx.viewer.layers();
        for (const s of here) {
          if (layers.some((l) => l.name === s.layer && l.sources.some((source) => source.includes(s.fileName)))) continue;
          const named = layers.find((l) => l.sources.some((source) => source.includes(s.fileName)))?.name;
          if (named !== undefined) s.layer = named;
        }
        // A label layer removed from the scene it was opened in: its volume is let go once kept.
        const scene = this.sceneId();
        for (const s of this.sessions) if (s.scene === scene && !here.includes(s)) void this.release(s);
        if (this.organ !== undefined && !here.includes(this.organ.session)) this.endOrgan();
        if (this.pending !== undefined && !here.includes(this.pending.session)) this.dropPreview();
        if (this.current !== undefined && !here.includes(this.current)) {
          this.current = here[0];
          if (this.current) this.value = this.rows()[0]?.value ?? 1;
          if (this.editing) this.setEditing(this.current !== undefined);
        } else if (this.current === undefined && here.length) {
          this.current = here[0];
          this.value = this.rows()[0]?.value ?? 1;
        }
        void this.masks.restore(this.restoreLost());
        for (const s of here) this.applyHidden(s);
        this.changed();
      }),
      // Groups and the segments hidden are in the workspace state: undo, redo and another scene change them.
      ctx.state.onChanged(() => {
        for (const s of this.inScene()) this.applyHidden(s);
        this.changed();
      }),
    );
    void this.masks.restore(this.restoreLost());
    void this.refreshKept();
  }

  private sceneId(): string | undefined {
    return this.ctx.workspace.scenes().find((s) => s.active)?.id;
  }

  /** Sessions being let go (their layer removed). */
  private readonly releasing = new Set<Session>();

  /**
   * A label layer removed (in Neuroglancer's layer list, say): its volume
   * and its undo history would otherwise stay in memory for the rest of the
   * visit (up to a gigabyte), shown nowhere.  Once everything is kept in
   * this browser it is closed; undoing the removal brings the layer back
   * from there (`restoreLost`).  Changes the browser could not keep keep it
   * open, and Activity says so.
   */
  private async release(session: Session): Promise<void> {
    if (this.releasing.has(session)) return;
    this.releasing.add(session);
    try {
      const gone = () => this.sessions.includes(session) && session.scene === this.sceneId() && !this.inScene().includes(session);
      // A moment first: a layer replaced or moved shows again at once.
      await new Promise((resolve) => setTimeout(resolve, RELEASE_WAIT));
      if (!gone()) return;
      const kept = await session.keepAll();
      if (!gone()) return;
      const changes = `${session.unsaved} unsaved change${session.unsaved === 1 ? "" : "s"}`;
      if (!kept) {
        this.ctx.log.error(`“${session.layer}” was removed, but this browser could not keep its ${session.unsaved > 0 ? changes : "label volume"} (its storage full?): it stays open in memory. Undo the removal and save it.`);
        return;
      }
      session.dispose();
      this.sessions.splice(this.sessions.indexOf(session), 1);
      // Undo brings the layer back: it is looked for again.
      this.sought.delete(session.id);
      if (this.current === session) this.current = this.inScene()[0];
      if (this.current === undefined && this.editing) this.setEditing(false);
      this.ctx.log.info(
        session.unsaved > 0
          ? `“${session.layer}” was removed: its label volume is closed, and its ${changes} kept in this browser. Undo brings the layer back, or open it from Kept in this browser in Segmentation.`
          : `“${session.layer}” was removed: its label volume is closed (kept in this browser: undo brings the layer back).`,
      );
      this.changed();
      void this.refreshKept();
    } finally {
      this.releasing.delete(session);
    }
  }

  /** The label volumes the active scene shows (a layer reads its store). */
  inScene(): Session[] {
    const sources = this.ctx.viewer.layers().flatMap((l) => l.sources);
    return this.sessions.filter((s) => sources.some((source) => source.includes(s.fileName)));
  }

  /** Calls back when anything shown changes. */
  onChanged(listener: () => void): Disposer {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  changed(): void {
    for (const l of this.listeners) l();
  }

  dispose(): void {
    this.offs.forEach((off) => off());
    // The keys that depend on painting are other plugins' again.
    for (const key of [EDITING, DRAWING, BRUSHING]) this.ctx.context.set(key, false);
    this.painter.dispose();
    this.previewOverlay.dispose();
    this.organ?.end();
    this.masks.dispose();
    this.surfaces.dispose();
    this.maps.dispose();
    this.classifier.dispose();
    this.sam.dispose();
    this.medsam2.dispose();
    this.sammed3d.dispose();
    for (const s of this.sessions) s.dispose();
    clearTimeout(this.countsTimer);
    clearTimeout(this.samTimer);
    this.saver.dispose();
    this.splitter.dispose();
  }

  // ------------------------------------------------------------ tools

  setTool(tool: Tool): void {
    if (draws(tool) && this.current === undefined) {
      this.ctx.ui.toast("Make a segmentation layer first (Segmentation panel).");
      this.ctx.ui.showPanel(SEGMENTATION_PANEL);
      return;
    }
    // The organ's mask stays while other tools are used: it took a while to make.
    if (tool !== this.tool && this.organ === undefined) this.dropPreview();
    this.tool = tool;
    this.job = jobOf(tool, this.job, this.organ !== undefined);
    if (this.job === "structure" && selects(tool)) this.lastSelect = tool;
    if (this.job === "paint" && draws(tool)) this.lastPaint = tool;
    if (draws(tool)) this.editing = true;
    this.apply();
  }

  /** Goes to a job, with the tool last used for it; the organ's mask waiting is asked about before another structure is picked out. */
  async setJob(job: Job): Promise<void> {
    if (this.current === undefined) return;
    if (job === "structure" && this.organ !== undefined) {
      this.organOwn = undefined;
      await this.askEndOrgan();
      if (this.organ !== undefined || this.current === undefined) return;
    }
    if (job === "organ") {
      if (this.organ !== undefined && this.organ.state !== "running") return this.setTool("ai");
      this.setTool("move");
      this.job = "organ";
      this.editing = true;
      this.apply();
    } else this.setTool(job === "structure" ? this.lastSelect : this.lastPaint);
  }

  /** The image a job starts on: the layer selected when it is one, else the first shown, else the first. */
  defaultImage(): string | undefined {
    const images = readableImages(this.ctx);
    const selected = this.ctx.workspace.selectedLayer();
    if (selected !== undefined && images.includes(selected)) return selected;
    const shown = this.ctx.viewer.layers().filter((l) => l.visible).map((l) => l.name);
    return images.find((n) => shown.includes(n)) ?? images[0];
  }

  /**
   * Starts a job on a layer with nothing else to choose: a label volume on
   * the level that suits it (an image's grid, empty; a segmentation's
   * labels as a copy, or edited in place when too large to copy), and the
   * job's tool.
   */
  async start(job: Job, layer: string): Promise<void> {
    if (this.starting) return;
    this.starting = true;
    this.changed();
    try {
      const store = storeOf(originalSource(layerSourceUrl(this.ctx.viewer.layerSpec(layer)), true), this.ctx.viewer.layerSpec(layer)) ?? layerStore(this.ctx, layer);
      if (store === undefined) throw new Error("this page cannot read it");
      const levels = await this.voxels.levels(store);
      const labels = this.ctx.viewer.layers().find((l) => l.name === layer)?.type === "segmentation";
      if (job === "organ") {
        if (!(await this.create({ layer, level: suggestedLevel(levels), type: "uint8", name: "Organ mask", copy: false }))) return;
        // Running from here on: the rest is the flow's.
        const running = this.maskOrgan();
        this.organOwn = this.current;
        void running;
        return;
      }
      const inPlace = labels && levels[0].size[0] * levels[0].size[1] * levels[0].size[2] > MAX_COPY;
      const name = labels ? `${layer} (edited)` : "Segmentation";
      if (!(await this.create({ layer, level: labels ? 0 : drawingLevel(levels), type: "uint8", name, copy: labels && !inPlace, inPlace }))) return;
      await this.setJob(job);
    } catch (e) {
      this.ctx.ui.toast(`Could not start on ${layer}: ${(e as Error).message}`, "error", { label: "Try again", run: () => void this.start(job, layer) });
    } finally {
      this.starting = false;
      this.changed();
    }
  }

  /** Shows or hides the tool bar; hidden, the views are Neuroglancer's again. */
  setEditing(on: boolean): void {
    if (on && this.current === undefined) on = false;
    this.editing = on;
    if (!on) {
      this.tool = "move";
      this.endOrgan();
      this.dropPreview();
    }
    else if (this.current) this.ctx.workspace.selectLayer(this.current.layer);
    this.apply();
  }

  /** Lets the model's worker go a while after Quick select is left (going back at once keeps it). */
  private samTimer: ReturnType<typeof setTimeout> | undefined;

  private releaseSamLater(): void {
    clearTimeout(this.samTimer);
    this.samTimer = undefined;
    if (this.organ !== undefined || (this.editing && selects(this.tool))) return;
    if (!this.sam.started && !this.medsam2.started && !this.sammed3d.started) return;
    this.samTimer = setTimeout(() => {
      this.samTimer = undefined;
      if (this.organ !== undefined || (this.editing && selects(this.tool))) return;
      this.sam.release();
      this.medsam2.release();
      this.sammed3d.release();
    }, SAM_RELEASE_WAIT);
  }

  /** Puts the tool and editing state into the painter and the context keys. */
  private apply(): void {
    this.releaseSamLater();
    const drawing = this.editing && draws(this.tool);
    this.painter.active = drawing;
    this.ctx.context.set(EDITING, this.editing);
    this.ctx.context.set(DRAWING, drawing);
    this.ctx.context.set(BRUSHING, drawing && brushes(this.tool));
    this.painter.refresh();
    this.changed();
  }

  brushSize(notches: number): void {
    this.setRadius(stepRadius(this.radius, notches, this.unit));
  }

  setRadius(radius: number): void {
    this.radius = radius;
    this.autoRadius = false;
    this.painter.refresh(`${radius} ${this.unit === "voxels" && radius === 1 ? "voxel" : this.unit}`);
    this.changed();
  }

  private noRangeTold = 0;

  /** Says (at most every few seconds) that the range limit is on but the image's values cannot be read. */
  private noRange(): void {
    if (Date.now() - this.noRangeTold < 4000) return;
    this.noRangeTold = Date.now();
    const ref = this.current?.reference?.layer;
    this.ctx.ui.toast(
      ref === undefined
        ? "“Only within the range” is on, but no image is chosen: choose one under Image values, or untick it."
        : `“Only within the range” is on, but ${ref}'s values cannot be read here (is it shown and loaded?). Nothing was painted.`,
      "error",
    );
  }

  /** Changes the brush's unit, keeping its size (5 voxels of 0.1 mm become 0.5 mm, not 5 mm). */
  setUnit(unit: "mm" | "µm" | "voxels"): void {
    if (unit === this.unit) return;
    const affine = this.current?.placement()?.voxelToMm ?? this.current?.volume.voxelToRas;
    const voxel = affine ? Math.min(...voxelEdges(affine)) : undefined;
    const mm = this.unit === "mm" ? this.radius : this.unit === "µm" ? this.radius / 1000 : voxel !== undefined ? this.radius * voxel : undefined;
    this.unit = unit;
    if (mm !== undefined && mm > 0) {
      const next = unit === "mm" ? mm : unit === "µm" ? mm * 1000 : voxel !== undefined ? mm / voxel : this.radius;
      this.radius = Number(next.toPrecision(3));
    }
    this.painter.refresh();
    this.changed();
  }

  setCurrent(session: Session): void {
    if (session !== this.current) {
      this.endOrgan();
      this.dropPreview();
    }
    this.current = session;
    this.value = this.rows()[0]?.value ?? 1;
    if (this.editing) this.ctx.workspace.selectLayer(session.layer);
    this.changed();
  }

  // ------------------------------------------------------------ segments

  /** The current volume's segments. */
  rows(): SegmentRow[] {
    const s = this.current;
    if (s === undefined) return [];
    const visible = this.visible(s);
    // Edited in place: the original's names for its segments met in the edits.
    const names = s.theirs.size ? new Map([...[...s.counts.keys()].filter((v) => s.theirs.has(v)).map((v) => [v, s.theirs.get(v)!] as const), ...s.labels]) : s.labels;
    const colour = s.colours();
    const rows = segmentRows(s.counts, names, colour, visible, s.volume.locked);
    if (!rows.some((r) => r.value === this.value)) {
      rows.push({ value: this.value, name: "", colour: colour(this.value), voxels: 0, visible: visible(this.value), locked: s.volume.locked.has(this.value) });
      rows.sort((a, b) => a.value - b.value);
    }
    return rows;
  }

  private segmentsState(session: Session): SegmentsState {
    return (this.ctx.viewer.layerSpec(session.layer) as SegmentsState | undefined) ?? {};
  }

  /** The segments a volume hides itself (one with more than LIST_MAX segments; see segments.ts). */
  private hiddenOf(session: Session): Set<number> {
    return new Set(this.ctx.state.get<SegmentationSaved>()?.hidden?.[session.id] ?? []);
  }

  /** Whether a volume's layer shows each segment: its own list, less those the plugin hides. */
  private visible(session: Session): (value: number) => boolean {
    const listed = visibility(this.segmentsState(session));
    const hidden = this.hiddenOf(session);
    return hidden.size === 0 ? listed : (v) => listed(v) && !hidden.has(v);
  }

  /** The segments a volume knows: painted, named or made, and the active one. */
  private known(session: Session, more: number[] = []): number[] {
    return [...new Set([...session.counts.keys(), ...session.labels.keys(), this.value, ...more])];
  }

  /**
   * Shows the segments a volume hides itself by showing its layer the
   * others, as a temporary set (not in the state); none hidden, the layer
   * shows its own.  Again after strokes (a new segment shows) and after
   * undo.
   */
  private applyHidden(session: Session): void {
    const hidden = this.hiddenOf(session);
    const applied = session.hiddenApplied;
    if (hidden.size === 0) {
      if (applied !== undefined) this.ctx.viewer.setTemporaryVisibleSegments(session.layer, undefined);
      session.hiddenApplied = undefined;
      return;
    }
    const listed = visibility(this.segmentsState(session));
    const shown = this.known(session).filter((v) => listed(v) && !hidden.has(v));
    const key = `${session.layer}|${shown.length}|${[...hidden].join(",")}|${session.counts.size}`;
    if (key === applied) return;
    session.hiddenApplied = key;
    this.ctx.viewer.setTemporaryVisibleSegments(session.layer, BigUint64Array.from(shown, (v) => BigInt(v)));
  }

  /** Paints with a segment from now on. */
  activate(value: number): void {
    const s = this.current;
    if (s === undefined) return;
    this.value = Math.max(1, Math.min(LABEL_MAX[s.volume.type], Math.round(value)));
    s.applyColours([this.value]);
    this.painter.refresh(s.labels.get(this.value)?.name || s.theirs.get(this.value)?.name || `Segment ${this.value}`);
    this.changed();
  }

  /** A new segment (one more than the largest used) becomes the active one. */
  /** The label volumes that lie over each other with this one, itself among them. */
  private overlapping(session: Session): Session[] {
    return session.overlap === undefined ? [session] : this.sessions.filter((s) => s.overlap === session.overlap);
  }

  /** The names of the volumes this one overlaps. */
  overlaps(session: Session): string[] {
    return this.overlapping(session).filter((s) => s !== session).map((s) => s.layer);
  }

  /** The numbers segments have, here and in the volumes this one overlaps; edited in place, the largest read from the original so far too. */
  private usedNumbers(session: Session): number[] {
    return this.overlapping(session).flatMap((s) => [...s.volume.counts().keys(), ...s.labels.keys(), ...(s.volume instanceof CowVolume ? [s.volume.largestSeen] : [])]);
  }

  /**
   * An empty label volume over the current one, on its grid, with a new
   * segment: what is painted there and what is here can hold the same
   * voxels.  Their segments' numbers go on from one to the other, and they
   * are saved together.
   */
  async newOverlap(): Promise<void> {
    const under = this.current;
    if (under === undefined || this.starting) return;
    if (this.organ !== undefined) {
      await this.askEndOrgan();
      if (this.organ !== undefined) return;
    }
    this.starting = true;
    try {
      const name = `${this.overlapping(under)[0].layer} (overlapping)`;
      const session = await Session.open(this.ctx, this.voxels, new LabelVolume(under.volume.size, under.volume.type, under.volume.voxelToRas, name), name);
      under.overlap ??= under.id;
      session.overlap = under.overlap;
      under.changed([]);
      session.setReference(under.reference);
      this.adopt(session);
      this.newSegment();
      // The format that holds them together.
      this.saveFormat = "zarr";
      this.ctx.log.info(`New segmentation layer “${session.layer}”, over “${under.layer}”: a voxel can be in a segment of each. They are saved together as OME-Zarr.`);
    } catch (e) {
      this.ctx.ui.toast(`Could not make the overlapping layer: ${(e as Error).message}`, "error");
    } finally {
      this.starting = false;
      this.changed();
    }
  }

  newSegment(): void {
    const s = this.current;
    if (s === undefined) return;
    s.counts = s.volume.counts();
    const v = nextSegment([...this.usedNumbers(s), this.value], LABEL_MAX[s.volume.type]);
    if (v === 0) {
      this.ctx.ui.toast(`Every value of a ${s.volume.type} label volume is used.`);
      return;
    }
    s.labels.set(v, { name: "", colour: s.colour(v) });
    s.changed([]);
    this.value = v;
    s.applyColours([v]);
    this.painter.refresh(`Segment ${v}`);
    this.show(s, v, true, true);
    this.changed();
  }

  rename(value: number, name: string): void {
    const s = this.current;
    if (s === undefined) return;
    s.labels.set(value, { name: name.trim(), colour: s.colour(value) });
    s.changed([]);
    this.changed();
  }

  /** Locks a segment, so that no tool changes it, or lets it go again. */
  lock(value: number, on = !this.current?.volume.locked.has(value)): void {
    const s = this.current;
    if (s === undefined) return;
    if (on) s.volume.locked.add(value);
    else s.volume.locked.delete(value);
    s.changed([]);
    this.changed();
  }

  /** Whether one of these segments is locked; and then says so. */
  private isLocked(session: Session, ...values: number[]): boolean {
    const locked = values.find((v) => session.volume.locked.has(v));
    if (locked !== undefined) this.ctx.ui.toast(`Segment ${locked} is locked: unlock it in the list of segments to change it.`);
    return locked !== undefined;
  }

  recolour(value: number, colour: string): void {
    const s = this.current;
    if (s === undefined) return;
    s.labels.set(value, { name: s.labels.get(value)?.name ?? "", colour });
    s.changed([]);
    s.applyColours([value]);
    this.changed();
  }

  /** Names segments as shown in a layer's own list (shown again there, with many segments). */
  private patchSegments(session: Session, values: number[], quiet: boolean): void {
    this.ctx.viewer.patchState(
      (ng) => {
        const layer = ((ng.layers as Record<string, unknown>[] | undefined) ?? []).find((l) => l.name === session.layer);
        if (layer === undefined) return;
        const ids = new Set(values.map(String));
        const list = ((layer.segments as string[] | undefined) ?? []).filter((s) => !ids.has(s.replace(/^!/, "")));
        // A list naming only these would hide the rest: the rest are named shown by having no list ("!id" only).
        layer.segments = list.some((s) => !s.startsWith("!")) ? [...list, ...ids] : list;
      },
      { quiet },
    );
  }

  /** Shows or hides a segment in its layer (Neuroglancer's visible segments). */
  show(session: Session, value: number, visible: boolean, quiet = false): void {
    this.showSegments(session, [value], visible, quiet);
  }

  /** Shows or hides several segments (a group) in its layer, as one change. */
  showSegments(session: Session, values: number[], visible: boolean, quiet = false): void {
    const now = this.visible(session);
    const change = values.filter((v) => now(v) !== visible);
    if (change.length === 0) return;
    const known = this.known(session, values);
    const hidden = this.hiddenOf(session);
    // Many segments: those hidden kept here, not every id in the layer's list (and in each undo step).
    if (hidden.size > 0 || known.length > LIST_MAX) {
      for (const v of change) {
        if (visible) hidden.delete(v);
        else hidden.add(v);
      }
      const saved = this.ctx.state.get<SegmentationSaved>() ?? {};
      const rest = { ...saved.hidden };
      if (hidden.size > 0) rest[session.id] = [...hidden].sort((a, b) => a - b);
      else delete rest[session.id];
      // Shown again where the layer's own list hides it: the list names it.
      const listed = visibility(this.segmentsState(session));
      const listShows = visible ? change.filter((v) => !listed(v)) : [];
      this.ctx.state.set<SegmentationSaved>({ ...saved, hidden: rest });
      this.applyHidden(session);
      if (listShows.length > 0) this.patchSegments(session, listShows, quiet);
      this.changed();
      return;
    }
    let state = this.segmentsState(session);
    for (const v of change) state = withVisibility(state, known, v, visible);
    const next = state as Required<SegmentsState>;
    this.ctx.viewer.patchState(
      (ng) => {
        const layer = ((ng.layers as Record<string, unknown>[] | undefined) ?? []).find((l) => l.name === session.layer);
        if (layer === undefined) return;
        layer.segments = next.segments;
        if (next.ignoreNullVisibleSet) delete layer.ignoreNullVisibleSet;
        else layer.ignoreNullVisibleSet = false;
      },
      { quiet },
    );
    this.changed();
  }

  // ------------------------------------------------------------ groups

  /** The current volume's segment groups (from the plugin's state for this scene). */
  groups(session = this.current): VolumeGroups {
    if (session === undefined) return readGroups(undefined);
    return readGroups(this.ctx.state.get<SegmentationSaved>()?.groups?.[session.id]);
  }

  private setGroups(session: Session, next: VolumeGroups): void {
    const saved = this.ctx.state.get<SegmentationSaved>() ?? {};
    this.ctx.state.set<SegmentationSaved>({ ...saved, groups: { ...saved.groups, [session.id]: next } });
    this.changed();
  }

  /** A new, empty group; returns its id. */
  newGroup(name?: string): string | undefined {
    const s = this.current;
    if (s === undefined) return undefined;
    const { next, id } = addGroup(this.groups(s), name);
    this.setGroups(s, next);
    return id;
  }

  renameGroup(id: string, name: string): void {
    const s = this.current;
    if (s) this.setGroups(s, editGroup(this.groups(s), id, { name }));
  }

  foldGroup(id: string, collapsed: boolean): void {
    const s = this.current;
    if (s) this.setGroups(s, editGroup(this.groups(s), id, { collapsed }));
  }

  /** Gives a group, and every segment in it, a colour. */
  recolourGroup(id: string, colour: string): void {
    const s = this.current;
    if (s === undefined) return;
    const values = members(this.groups(s), id, this.rows().map((r) => r.value));
    for (const v of values) s.labels.set(v, { name: s.labels.get(v)?.name ?? "", colour });
    s.changed([]);
    s.applyColours(values);
    this.setGroups(s, editGroup(this.groups(s), id, { colour }));
  }

  /** Takes a group away; its segments stay, in no group. */
  deleteGroup(id: string): void {
    const s = this.current;
    if (s) this.setGroups(s, removeGroup(this.groups(s), id));
  }

  /** Puts segments in a group (undefined: in none). */
  assignGroup(values: number[], id: string | undefined): void {
    const s = this.current;
    if (s) this.setGroups(s, assign(this.groups(s), values, id));
  }

  /** Shows or hides every segment of a group. */
  showGroup(id: string, visible: boolean): void {
    const s = this.current;
    if (s) this.showSegments(s, members(this.groups(s), id, this.rows().map((r) => r.value)), visible);
  }

  /** Moves the views to a segment: its voxel nearest its centre (edited in place, of its voxels in the edited chunks). */
  async goTo(value: number): Promise<void> {
    const s = this.current;
    const placed = s?.placement();
    if (s === undefined || placed === undefined) return;
    const v = s.volume;
    const release = v instanceof CowVolume ? await v.prepareKeys(v.keysWith(value)) : undefined;
    const voxel = v.centre(value);
    release?.();
    if (voxel === undefined) {
      this.ctx.ui.toast(v instanceof CowVolume ? `Segment ${value} is not in the edited chunks.` : `Segment ${value} is not painted.`);
      return;
    }
    const position = (this.ctx.viewer.getState() as { position?: number[] }).position ?? [];
    this.ctx.viewer.setPosition(toGlobal(placed, voxel, position));
  }

  /** Erases a segment everywhere (undoable). */
  async deleteSegment(value: number): Promise<void> {
    const s = this.current;
    if (s === undefined || this.isLocked(s, value)) return;
    const n = s.counts.get(value) ?? 0;
    const inPlace = s.volume instanceof CowVolume;
    if (n > 0 && !(await this.ctx.ui.confirm(`Delete segment ${value}: erase its ${n.toLocaleString()} voxels${inPlace ? " in the edited chunks (the original's elsewhere stay)" : ""}? (Undo brings them back.)`))) return;
    this.enqueue(async () => {
      const stroke = new Stroke(s.volume);
      const release = await s.volume.prepareKeys(s.volume.keys());
      relabel(stroke, value, 0);
      release();
      this.forgetLabel(s, stroke, value);
      if (this.groups(s).of[String(value)] !== undefined) this.assignGroup([value], undefined);
      s.changed([]);
      this.commit(stroke, s, 0);
      if (this.value === value) this.value = this.rows().find((r) => r.value !== value)?.value ?? 1;
      this.changed();
    });
  }

  /** Drops a segment's name and colour, which undoing `stroke` puts back (its group is a workspace step of its own). */
  private forgetLabel(s: Session, stroke: Stroke, value: number): void {
    const kept = s.labels.get(value);
    s.labels.delete(value);
    if (kept === undefined) return;
    stroke.onUndo = () => {
      s.labels.set(value, kept);
      s.changed([]);
    };
    stroke.onRedo = () => {
      s.labels.delete(value);
      s.changed([]);
    };
  }

  /** Gives a segment's voxels to the active segment (undoable). */
  merge(from: number, into = this.value): void {
    const s = this.current;
    if (s === undefined || from === into || this.isLocked(s, from, into)) return;
    this.enqueue(async () => {
      const stroke = new Stroke(s.volume);
      const release = await s.volume.prepareKeys(s.volume.keys());
      const n = relabel(stroke, from, into);
      release();
      this.forgetLabel(s, stroke, from);
      if (this.groups(s).of[String(from)] !== undefined) this.assignGroup([from], undefined);
      s.changed([]);
      this.ctx.ui.toast(`Merged segment ${from} into ${into}: ${n.toLocaleString()} voxels${s.volume instanceof CowVolume ? " in the edited chunks" : ""}.`);
      this.commit(stroke, s, into);
      this.changed();
    });
  }

  // ------------------------------------------------------------ volumes

  /**
   * Layers showing a label volume that is not in this page (the page was
   * reloaded): each is pointed at the volume as kept in the browser, if it
   * was; otherwise the log says it is gone.
   */
  private async restoreLost(): Promise<void> {
    const open = new Set(this.sessions.map((s) => s.id));
    const lost: { layer: string; id: string }[] = [];
    for (const l of this.ctx.viewer.layers()) {
      for (const source of l.sources) {
        const m = /\/([^/]+)\.ngplabels\/?$/.exec(source);
        if (m && !open.has(m[1]) && !this.sought.has(m[1])) lost.push({ layer: l.name, id: m[1] });
      }
    }
    if (lost.length === 0) return;
    for (const { id } of lost) this.sought.add(id);
    const keptNow = await kept();
    for (const { layer, id } of lost) {
      const info = keptNow.find((k) => k.id === id);
      if (info === undefined) {
        this.ctx.log.error(`The label volume of “${layer}” was in a page since closed, and not kept in this browser: it is gone. Remove the layer.`);
        continue;
      }
      try {
        await this.reopen(info, layer);
        this.ctx.log.info(`Brought back “${layer}” as kept in this browser (${new Date(info.time).toLocaleString()}).`);
      } catch (e) {
        this.ctx.log.error(`Could not bring back “${layer}”: ${(e as Error).message}`);
      }
    }
    void this.refreshKept();
  }

  /** A kept volume opened again: into a layer that shows it (`replace`), or as a new one. */
  async reopen(info: KeptInfo, replace?: string): Promise<void> {
    if (info.original !== undefined) return this.reopenInPlace(info, replace);
    const volume = await restore(info);
    volume.unread = info.unread === true;
    for (const v of info.locked ?? []) volume.locked.add(v);
    const session = await Session.open(this.ctx, this.voxels, volume, info.name, { id: info.id, replace });
    session.overlap = info.overlap;
    session.palette = info.palette;
    session.copyOf = info.copyOf;
    for (const [value, label] of info.labels) session.labels.set(value, label);
    if (info.reference && this.ctx.viewer.layers().some((l) => l.name === info.reference)) await this.chooseReference(session, info.reference);
    session.from = "brought back from this browser";
    this.adopt(session, replace === undefined);
    session.applyColours([...session.counts.keys(), ...session.labels.keys()]);
  }

  /** A segmentation edited in place, kept in this browser, opened again over its original (an error if that cannot be read). */
  private async reopenInPlace(info: KeptInfo, replace?: string): Promise<void> {
    const volume = await this.overOriginal(info.original!, info.name, info.size);
    volume.unread = info.unread === true;
    for (const v of info.locked ?? []) volume.locked.add(v);
    const session = await Session.open(this.ctx, this.voxels, volume, info.name, { id: info.id, replace });
    for (const [value, label] of info.labels) session.labels.set(value, label);
    session.overlap = info.overlap;
    await restoreInto(volume, info);
    await this.theirLabels(info.original!.layer, session);
    if (info.reference && this.ctx.viewer.layers().some((l) => l.name === info.reference)) await this.chooseReference(session, info.reference);
    session.from = "brought back from this browser";
    this.adopt(session, replace === undefined);
    session.applyColours([...session.labels.keys()]);
    session.refresh();
  }

  /**
   * A volume edited in place over an original: an error saying so if the
   * original cannot be read, or (`size`) is no longer the size it was.
   */
  private async overOriginal(original: Original, name: string, size?: number[]): Promise<CowVolume> {
    let levels: ImageLevel[];
    try {
      levels = await this.voxels.levels(original.store);
    } catch (e) {
      throw new Error(`its original, ${original.layer} (${withoutStep(original.store).store}), cannot be read: ${(e as Error).message}. It may have moved or be gone`);
    }
    if (size !== undefined && levels[0].size.some((n, k) => n !== size[k])) throw new Error(`its original, ${original.layer} (${withoutStep(original.store).store}), is now ${levels[0].size.join(" × ")} voxels, not ${size.join(" × ")}`);
    const volume: CowVolume = new CowVolume(levels, labelTypeOf(levels[0].type), original, async (level, lo, extent, signal) => {
      const unread = { count: 0 };
      const data = await this.voxels.labels(original.store, level, lo, extent, undefined, signal, unread);
      if (unread.count > 0) volume.unread = true;
      return data;
    }, name);
    return volume;
  }

  /**
   * Edited in place: the original's segment names and colours for the new
   * layer (its lookup table, or its layer's colours and colour seed), so
   * its segments look as they did.
   */
  private async theirLabels(layer: string, session: Session): Promise<void> {
    const hex = (c: number[]) => `#${c.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
    const lut = this.ctx.viewer.layers().some((l) => l.name === layer) ? this.ctx.viewer.lookupTables.of(layer) : undefined;
    if (lut !== undefined) {
      try {
        const table = await this.ctx.viewer.lookupTables.load(lut);
        for (const e of table.entries) session.theirs.set(Number(e.value), { name: e.name, colour: hex(e.colour) });
        await this.ctx.viewer.lookupTables.apply(session.layer, lut);
        return;
      } catch {
        // Without its table, its layer's colours below.
      }
    }
    const spec = this.ctx.viewer.layerSpec(layer) as { segmentColors?: Record<string, string>; colorSeed?: number; segmentDefaultColor?: string } | undefined;
    if (spec === undefined) return;
    for (const [id, colour] of Object.entries(spec.segmentColors ?? {})) session.theirs.set(Number(id), { name: "", colour });
    this.ctx.viewer.patchState(
      (ng) => {
        const own = ((ng.layers as Record<string, unknown>[] | undefined) ?? []).find((l) => l.name === session.layer);
        if (own === undefined) return;
        if (spec.segmentColors) own.segmentColors = { ...spec.segmentColors, ...((own.segmentColors as Record<string, string> | undefined) ?? {}) };
        if (spec.colorSeed !== undefined) own.colorSeed = spec.colorSeed;
        if (spec.segmentDefaultColor !== undefined) own.segmentDefaultColor = spec.segmentDefaultColor;
      },
      { quiet: true },
    );
  }

  async refreshKept(): Promise<void> {
    const open = new Set(this.sessions.map((s) => s.id));
    const [all, storage] = await Promise.all([kept(), storageUse()]);
    this.keptHere = all.filter((k) => !open.has(k.id));
    this.storage = storage;
    this.changed();
  }

  async discardKept(id: string): Promise<void> {
    await discard(id);
    await this.refreshKept();
  }

  /** Makes a new segmentation layer: a label volume on a layer's grid, empty or a copy of its labels. */
  async create(spec: NewLayer): Promise<boolean> {
    // An organ's mask waiting on another label volume is asked about first.
    if (this.organ !== undefined) {
      await this.askEndOrgan();
      if (this.organ !== undefined) return false;
    }
    // A label image has its size in millimetres: on an image without a unit it would not lie on it.
    const asked = askUnit(this.ctx.viewer, [spec.layer]);
    if (asked && !(await asked)) {
      this.ctx.ui.toast(`Not made: a label image needs the size of its voxels, and “${spec.layer}” has no unit. Give it under the layer's data source.`, "error");
      return false;
    }
    const store = storeOf(originalSource(layerSourceUrl(this.ctx.viewer.layerSpec(spec.layer)), true), this.ctx.viewer.layerSpec(spec.layer)) ?? layerStore(this.ctx, spec.layer);
    if (store === undefined) return false;
    try {
      if (spec.inPlace) return await this.editInPlace(spec, store);
      const levels = await this.voxels.levels(store);
      const index = Math.min(spec.level, levels.length - 1);
      const level = levels[index];
      const volume = new LabelVolume(level.size, spec.copy ? labelTypeOf(level.type) : spec.type, level.voxelToRas, spec.name);
      if (spec.copy) await this.copyInto(volume, store, index, `Copying ${spec.layer}`);
      const session = await Session.open(this.ctx, this.voxels, volume, spec.name);
      if (spec.copy) {
        session.copyOf = { layer: spec.layer, source: layerSourceUrl(this.ctx.viewer.layerSpec(spec.layer)), level: index, voxelSize: level.voxelSize };
        await this.copyLabels(spec.layer, session);
        await this.maps.find(spec.layer, session);
        this.ctx.viewer.setLayerVisible(spec.layer, false);
        await this.chooseReference(session, readableImages(this.ctx).find((l) => l !== session.layer));
        session.changed(volume.keys());
      } else if (this.ctx.viewer.layers().find((l) => l.name === spec.layer)?.type === "image") {
        session.setReference({ layer: spec.layer, store, level: index, levels });
      } else {
        await this.chooseReference(session, readableImages(this.ctx).find((l) => l !== session.layer));
      }
      this.adopt(session);
      this.ctx.log.info(
        spec.copy
          ? `New segmentation layer “${session.layer}”: a copy of ${spec.layer} (level ${index}, ${level.size.join(" × ")} voxels) to edit; ${spec.layer} is hidden and unchanged.`
          : `New segmentation layer “${session.layer}” on ${spec.layer}'s grid: ${level.size.join(" × ")} voxels.`,
      );
      return true;
    } catch (e) {
      this.ctx.ui.toast(`Could not make the segmentation layer: ${(e as Error).message}`, "error");
      return false;
    }
  }

  /**
   * Edits a segmentation layer in place: a volume over its finest level
   * whose chunks are read from it until edited (nothing is copied first).
   * The original is hidden and never written.
   */
  private async editInPlace(spec: NewLayer, store: string): Promise<boolean> {
    const original: Original = { store, layer: spec.layer, source: layerSourceUrl(this.ctx.viewer.layerSpec(spec.layer)) };
    const volume = await this.overOriginal(original, spec.name);
    const session = await Session.open(this.ctx, this.voxels, volume, spec.name);
    await this.theirLabels(spec.layer, session);
    await this.maps.find(spec.layer, session);
    this.ctx.viewer.setLayerVisible(spec.layer, false);
    await this.chooseReference(session, readableImages(this.ctx).find((l) => l !== session.layer));
    this.adopt(session);
    // Its description (with where the original is) kept at once; the active segment a new one, above the labels the original shows.
    await volume.survey().catch(() => 0);
    this.newSegment();
    const n = volume.size[0] * volume.size[1] * volume.size[2];
    this.ctx.log.info(
      `New segmentation layer “${session.layer}”: ${spec.layer} edited in place (${volume.size.join(" × ")} voxels, ${(n / 2 ** 30).toFixed(1)} G): its chunks are read from it as needed, and only those you change are kept, in this page and this browser. ${spec.layer} is hidden and unchanged.`,
    );
    return true;
  }

  /**
   * Reads a level of a layer's voxels into a volume, a block at a time (so
   * a large grid never sits in memory whole), as a job that can be
   * cancelled.
   */
  private async copyInto(volume: LabelVolume, store: string, level: number, title: string): Promise<void> {
    const size = volume.size;
    const n = size[0] * size[1] * size[2];
    if (n > MAX_COPY) throw new Error(`${size.join(" × ")} voxels is more than this can copy (${MAX_COPY / 2 ** 20} M): choose a coarser level`);
    const blocks: Vec3[] = [];
    for (let z = 0; z < size[2]; z += COPY_BLOCK[2]) for (let y = 0; y < size[1]; y += COPY_BLOCK[1]) for (let x = 0; x < size[0]; x += COPY_BLOCK[0]) blocks.push([x, y, z]);
    const max = LABEL_MAX[volume.type];
    const unread = { count: 0 };
    await this.ctx.jobs.run(title, async (job) => {
      for (let i = 0; i < blocks.length; ++i) {
        if (job.cancelled) throw new Error("cancelled");
        job.progress(i / blocks.length, `Reading block ${i + 1} of ${blocks.length}`);
        const lo = blocks[i];
        const extent = lo.map((v, k) => Math.min(COPY_BLOCK[k], size[k] - v)) as Vec3;
        // Exactly: 32-bit labels as they are, 64-bit ones narrowed to 32 bits (an error past them).
        const data = await this.voxels.labels(store, level, lo, extent, undefined, undefined, unread);
        const bad = badLabel(data, max);
        if (bad !== undefined) throw new Error(bad > max ? `label ${bad} is more than a ${volume.type} volume holds` : `${bad} is not a label (a whole number from 0)`);
        volume.addBlock(lo, extent, data);
      }
    });
    volume.unread = unread.count > 0;
  }

  /** A copied segmentation's names and colours: its lookup table's, or the colours its layer gives segments. */
  private async copyLabels(layer: string, session: Session): Promise<void> {
    const counts = (session.counts = session.volume.counts());
    const lut = this.ctx.viewer.lookupTables.of(layer);
    if (lut !== undefined) {
      try {
        const table = await this.ctx.viewer.lookupTables.load(lut);
        for (const e of table.entries) {
          const value = Number(e.value);
          if (!counts.has(value)) continue;
          session.labels.set(value, { name: e.name, colour: `#${e.colour.map((c) => c.toString(16).padStart(2, "0")).join("")}` });
        }
        return;
      } catch {
        // Without its table, its own colours below.
      }
    }
    const colours = (this.ctx.viewer.layerSpec(layer) as { segmentColors?: Record<string, string> } | undefined)?.segmentColors ?? {};
    for (const [id, colour] of Object.entries(colours)) if (counts.has(Number(id))) session.labels.set(Number(id), { name: "", colour });
  }

  private adopt(session: Session, edit = true): void {
    this.sessions.push(session);
    session.onEdited = (keys) => {
      this.masks.edited(session, keys);
      this.classifier.edited(session, keys);
    };
    session.scene = this.sceneId();
    this.current = session;
    // What the last save said was of another volume.
    this.saveStatus = undefined;
    session.counts = session.volume.counts();
    // Many segments (a copied segmentation): Neuroglancer's colours, not a colour each in the state.
    if (session.palette === undefined) session.palette = session.counts.size <= PALETTE_SEGMENTS;
    let first: number | undefined;
    for (const v of session.counts.keys()) if (first === undefined || v < first) first = v;
    this.value = first ?? 1;
    session.applyColours([...session.counts.keys(), this.value]);
    // A brush that shows at the scale of the whole grid: a twenty-fifth of its largest side across.
    if (this.autoRadius && this.unit === "voxels") this.radius = Math.max(2, Math.round(Math.max(...session.volume.size) / 50));
    if (edit) {
      // A new layer opens with the brush, as WebKnossos's volume layers do.
      this.editing = true;
      this.tool = "brush";
      this.job = "paint";
      this.ctx.workspace.selectLayer(session.layer);
    }
    this.apply();
  }

  pickNifti(): void {
    const input = el("input", { type: "file", accept: ".nii,.gz" }) as HTMLInputElement;
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      if (file) void this.openNifti(file);
    });
    input.click();
  }

  /** Opens a NIfTI label image to edit: read (as the platform serves it) into a volume in the page. */
  async openNifti(file: File): Promise<void> {
    const found = (await this.ctx.workspace.local.open(file, { derived: true }))[0];
    const store = found && storeOf(found.source);
    if (store === undefined) {
      this.ctx.ui.toast(`${file.name} is not a NIfTI image.`, "error");
      return;
    }
    try {
      const [level] = await this.voxels.levels(store);
      const name = file.name.replace(/\.nii(\.gz)?$/i, "");
      const volume = new LabelVolume(level.size, labelTypeOf(level.type), level.voxelToRas, name);
      await this.copyInto(volume, store, 0, `Opening ${file.name}`);
      const session = await Session.open(this.ctx, this.voxels, volume, name);
      await this.chooseReference(session, readableImages(this.ctx).find((l) => l !== session.layer));
      session.from = `opened from ${file.name}`;
      this.adopt(session);
      session.changed(volume.keys());
      this.ctx.log.info(`Opened ${file.name} to edit: ${level.size.join(" × ")} voxels, ${volume.type}.`);
    } catch (e) {
      this.ctx.ui.toast(`Could not open ${file.name}: ${(e as Error).message}`, "error");
    } finally {
      this.ctx.workspace.local.close(found.source);
    }
  }

  /** Shows an image only inside the active segment (0: any segment), and hides the label layer, which would cover it. */
  async maskImage(layer: string, value: number): Promise<void> {
    const session = this.current;
    if (session === undefined || this.masks.status !== undefined) return;
    try {
      await this.masks.apply(layer, session, value);
      this.setEditing(false);
      this.ctx.log.info(`“${layer}” is shown only inside ${value === 0 ? "every segment" : `segment ${value}`} of “${session.layer}” (now hidden). The image is not changed.`);
    } catch (e) {
      this.ctx.ui.toast(`Could not mask ${layer}: ${(e as Error).message}`, "error");
    }
  }

  /** Uses an image's values to limit the tools: its level with voxels nearest in size to the label volume's. */
  async chooseReference(session: Session, image: string | undefined): Promise<void> {
    // Of an image shown through a mask, the image itself.
    const store = image && (storeOf(originalSource(layerSourceUrl(this.ctx.viewer.layerSpec(image)), true), this.ctx.viewer.layerSpec(image)) ?? layerStore(this.ctx, image));
    if (!image || store === undefined) {
      session.setReference(undefined);
      return;
    }
    const levels = await this.voxels.levels(store);
    const own = voxelEdges(session.volume.voxelToRas).reduce((a, b) => a + b) / 3;
    let level = 0;
    levels.forEach((l, i) => {
      if (Math.abs(Math.log(l.voxelSize / own)) < Math.abs(Math.log(levels[level].voxelSize / own))) level = i;
    });
    session.setReference({ layer: image, store, level, levels });
    this.changed();
  }

  async close(session: Session): Promise<void> {
    if (session.unsaved > 0 && !(await this.ctx.ui.confirm(`Close “${session.layer}” without saving its last ${session.unsaved} change${session.unsaved === 1 ? "" : "s"}?`))) return;
    if (this.organ?.session === session) this.endOrgan();
    this.masks.closed(session);
    this.classifier.closed(session);
    session.dispose(true);
    this.sessions.splice(this.sessions.indexOf(session), 1);
    if (this.ctx.viewer.layers().some((l) => l.name === session.layer)) this.ctx.workspace.removeLayer(session.layer);
    if (this.current === session) this.current = this.inScene()[0];
    if (this.current === undefined) this.setEditing(false);
    this.changed();
  }

  // ------------------------------------------------------------ drawing

  /** Where a view point is in the label volume, and the section's normal there (2-D views). */
  private locate(p: ViewPoint): { voxel: Vec3; normal?: Vec3 } | undefined {
    const placed = this.current?.placement();
    if (placed === undefined) {
      this.ctx.ui.toast("The segmentation layer has not loaded yet.");
      return undefined;
    }
    const voxel = toVoxel(placed, p.global);
    // The depth's gradient over voxel indices: through the voxels' map to the global dimensions.
    const m = placed.voxelToGlobal;
    const normal = [0, 1, 2].map((k) => placed.dims.reduce((s, d, r) => s + (p.depthPerUnit.get(d) ?? 0) * m[4 * r + k], 0)) as Vec3;
    if (Math.hypot(...normal) === 0) return { voxel };
    this.axis = dominant(normal);
    // The section shown, exactly: the stroke must land in it, not the next.
    voxel[this.axis] = voxelIndex(voxel[this.axis]);
    return { voxel, normal };
  }

  /** The brush's shape in voxels. */
  private shapeQ() {
    const radius = this.unit === "µm" ? this.radius / 1000 : this.radius;
    return ballShape(radius, this.unit === "voxels" ? "voxels" : "mm", this.current?.placement()?.voxelToMm ?? this.current?.volume.voxelToRas);
  }

  private ring(p: ViewPoint): number | undefined {
    if (!brushes(this.tool) || this.current === undefined) return undefined;
    if (this.shape === "patch") void this.outline(p);
    const sp = spaceOf(this.ctx);
    // Pixels per millimetre in the view's plane.
    let perMm = 0;
    for (const [d, px] of p.pixelsPerUnit) if (px > 0 && sp.units[d] === "m") perMm = Math.max(perMm, px / mmOf(sp.scales[d], "m"));
    if (!(perMm > 0)) return undefined;
    const edges = voxelEdges(this.current.placement()?.voxelToMm ?? this.current.volume.voxelToRas);
    const mm = this.unit === "mm" ? this.radius : this.unit === "µm" ? this.radius / 1000 : this.radius * Math.min(...edges);
    return mm * perMm;
  }

  /**
   * Has the chunks a tool reaches (a box of voxels) ready: edited in place,
   * the original's are read first.  Resolves the function that lets them
   * go, or undefined (and says why) when the box holds more chunks than a
   * tool reads at once.
   */
  private async ready(session: Session, lo: Vec3, hi: Vec3, what: string): Promise<(() => void) | undefined> {
    const v = session.volume;
    if (!(v instanceof CowVolume)) return () => {};
    const n = v.chunksIn(lo, hi);
    const max = reachChunks(v);
    if (n > max) {
      this.ctx.ui.toast(`${what} reaches ${n.toLocaleString()} chunks of 64³ voxels; edited in place, a tool reads at most ${max} of the original's at once. Make it smaller.`);
      return undefined;
    }
    try {
      return await v.prepare(lo, hi);
    } catch (e) {
      this.ctx.ui.toast(`Could not read ${v.original.layer} there: ${(e as Error).message}`, "error");
      return undefined;
    }
  }

  private enqueue(work: () => Promise<void> | void): void {
    this.queue = this.queue.then(work).catch((e) => {
      this.ctx.log.error(`Drawing: ${(e as Error).message}`);
    });
  }

  /**
   * A stroke of the brush or eraser, its settings taken when it starts:
   * its dabs may wait for the image's values after the button is let go.
   */
  private begin(session: Session): Brushing {
    const erase = this.tool === "erase";
    return {
      session,
      stroke: new Stroke(session.volume),
      q: this.shapeQ(),
      paint: erase ? { value: 0, only: this.eraseOnly ? this.value : undefined } : { value: this.value, only: this.overwrite === "empty" ? 0 : undefined },
      // On with no image chosen: each dab finds no values, paints nothing, and says so.
      range: this.limit ? [this.low, this.high] : undefined,
      disc: this.shape === "disc",
      patch: this.shape === "patch",
    };
  }

  /** The superpixel at a point of a section (across the axis nearest `normal`), about as wide as the brush. */
  private patchAt(session: Session, at: Vec3, normal: Vec3 | undefined, reach: Vec3): Promise<Mask | undefined> {
    const axis = normal === undefined ? this.axis : normal.map(Math.abs).indexOf(Math.max(...normal.map(Math.abs)));
    return session.superpixels.at(at.map(voxelIndex) as Vec3, axis, reach.map((r) => 2 * r) as Vec3);
  }

  /** The superpixel under the pointer, which a click would paint: drawn round before it is. */
  private under: { session: Session; mask: Mask; q: string } | undefined;
  private outlining = false;

  /** Finds the superpixel under the pointer, if it is another than the last (one at a time: a move meanwhile is caught up with by the next). */
  private async outline(p: ViewPoint): Promise<void> {
    const session = this.current;
    if (this.outlining || session?.placement() === undefined || session.reference === undefined) return;
    const where = this.locate(p);
    if (where === undefined) return;
    const shape = this.shapeQ();
    const q = shape.join();
    if (this.under?.session === session && this.under.q === q && holds(this.under.mask, where.voxel.map(voxelIndex) as Vec3)) return;
    this.outlining = true;
    try {
      const mask = await this.patchAt(session, where.voxel, where.normal, ballReach(shape));
      this.under = mask && { session, mask, q };
      this.previewOverlay.draw();
    } catch {
      // The image cannot be read there: painting says so.
    } finally {
      this.outlining = false;
    }
  }

  private async dab(b: Brushing, at: Vec3, normal: Vec3 | undefined): Promise<void> {
    const reach = ballReach(b.q);
    const paint: Paint = { ...b.paint };
    let lo = at.map((v, k) => Math.floor(v - reach[k]) - 1) as Vec3;
    let hi = at.map((v, k) => Math.ceil(v + reach[k]) + 2) as Vec3;
    let patch: Mask | undefined;
    if (b.patch) {
      // Still over the one just painted.
      if (b.painted !== undefined && holds(b.painted, at.map(voxelIndex) as Vec3)) return;
      patch = await this.patchAt(b.session, at, normal, reach);
      if (patch === undefined) return b.session.reference === undefined ? this.noRange() : undefined;
      [lo, hi] = [patch.lo, patch.lo.map((v, k) => v + patch!.size[k]) as Vec3];
    }
    if (b.range !== undefined) {
      const block = await b.session.imageBlock(lo, hi);
      // Asked to keep within a range whose values cannot be read: paint nothing rather than everything.
      if (block === undefined) return this.noRange();
      paint.where = inRange(block, b.range[0], b.range[1]);
    }
    const release = await this.ready(b.session, lo, hi, "The brush");
    if (release === undefined) return;
    try {
      if (patch !== undefined) {
        paintVoxels(b.stroke, patch, paint);
        b.painted = patch;
      }
      else paintBall(b.stroke, at, b.q, paint, b.disc ? normal : undefined);
    } finally {
      release();
    }
    if (b.stroke.flush().length) b.session.refresh(true);
  }

  private down(p: ViewPoint, e?: MouseEvent): void {
    const session = this.current;
    const where = session && this.locate(p);
    if (session === undefined || where === undefined) return;
    const { voxel, normal } = where;
    // Alt+click with a painting tool takes the segment under the pointer, as a paint program's dropper.
    const dropper = e?.altKey === true && !selects(this.tool);
    switch (dropper ? "pick" : this.tool) {
      case "brush":
      case "erase": {
        const brushing = (this.brushing = this.begin(session));
        this.last = voxel;
        this.lastNormal = normal;
        this.enqueue(() => this.dab(brushing, voxel, normal));
        break;
      }
      case "pick": {
        const at = voxel.map(voxelIndex) as Vec3;
        const pick = (v: number) => {
          if (v > 0) this.activate(v);
          else this.ctx.ui.toast("No segment there (0).");
        };
        if (!(session.volume instanceof CowVolume)) pick(session.volume.get(...at));
        else {
          // Edited in place: the chunk may have to be read first.
          this.enqueue(async () => {
            const release = await this.ready(session, at, at.map((v) => v + 1) as Vec3, "Pick");
            if (release === undefined) return;
            const v = session.volume.get(...at);
            release();
            pick(v);
          });
        }
        break;
      }
      case "fill": {
        const threeD = this.fill3d || normal === undefined;
        this.enqueue(() => this.fill(voxel, threeD ? undefined : normal));
        break;
      }
      case "quick":
      case "ai":
        // Shift or Alt: a click on what is not wanted (for a method that refines).
        this.quickStart = { voxel, axis: normal ? dominant(normal) : undefined, negative: e?.shiftKey === true || e?.altKey === true };
        this.quickEnd = voxel;
        break;
      case "lasso": {
        if (normal === undefined) return;
        const axis = dominant(normal);
        const [u, w] = [0, 1, 2].filter((k) => k !== axis);
        this.lasso = { session, axis, index: voxelIndex(voxel[axis]), points: [[voxel[u], voxel[w]]] };
        break;
      }
    }
  }

  /**
   * Grows, shrinks or smooths the active segment by `morphAmount` mm (morphology.ts), in 3-D or in the section in
   * view along the last view's axis; one undo step. Growing and smoothing paint over what Paint over allows.
   */
  morph(op: MorphOp): void {
    const session = this.current;
    const placed = session?.placement();
    if (session === undefined || this.isLocked(session, this.value)) return;
    const value = this.value;
    const amount = this.morphAmount;
    const only = this.overwrite === "empty" ? 0 : undefined;
    const axis = this.morphScope === "section" ? this.axis : undefined;
    let index: number | undefined;
    if (axis !== undefined) {
      if (placed === undefined) return;
      const position = (this.ctx.viewer.getState() as { position?: number[] }).position ?? [];
      index = voxelIndex(toVoxel(placed, position)[axis]);
    }
    const verb = { grow: "Grew", shrink: "Shrank", smooth: "Smoothed" }[op];
    this.enqueue(async () => {
      const v = session.volume;
      const own = v instanceof CowVolume ? await v.prepareKeys(v.keysWith(value)) : undefined;
      const painted = v.paintedBox(value);
      own?.();
      if (painted === undefined) {
        this.ctx.ui.toast(`Segment ${value} is not drawn yet.`);
        return;
      }
      const box = { lo: [...painted.lo] as Vec3, hi: [...painted.hi] as Vec3 };
      if (axis !== undefined && index !== undefined) {
        if (index < box.lo[axis] || index >= box.hi[axis]) {
          this.ctx.ui.toast(`Segment ${value} is not in this section (${"xyz"[axis]} = ${index}).`);
          return;
        }
        box.lo[axis] = index;
        box.hi[axis] = index + 1;
      }
      const spacing = voxelEdges(v.voxelToRas);
      const reach = halo(op, amount, spacing, axis);
      if (Math.max(...reach) > MAX_HALO) {
        this.ctx.ui.toast(`${amount} mm is ${Math.max(...reach)} voxels here; at most ${MAX_HALO - 1} at once (${op === "smooth" ? "3σ" : "the distance"}): use a smaller amount, or several steps.`);
        return;
      }
      const t0 = performance.now();
      // Every tile's changes first (no tile reads what another wrote), then written as one stroke.
      const changes: { tile: MorphTile; add: Uint32Array; remove: Uint32Array }[] = [];
      const list = tiles(op, box, reach, v.size as Vec3, axis);
      for (let t = 0; t < list.length; ++t) {
        const tile = list[t];
        const release = await this.ready(session, tile.read.lo, tile.read.hi, { grow: "Growing it", shrink: "Shrinking it", smooth: "Smoothing it" }[op]);
        if (release === undefined) return;
        let mask: Uint8Array;
        try {
          mask = readMask(v, value, tile.read.lo, tile.read.hi);
        } finally {
          release();
        }
        if (!mask.includes(1)) continue;
        const n = tile.read.hi.map((x, k) => x - tile.read.lo[k]) as Vec3;
        const after = morphTile(op, mask, n, tile.read.lo, tile.core, amount, spacing, axis);
        const cn = tile.core.hi.map((x, k) => x - tile.core.lo[k]);
        const off = tile.core.lo.map((x, k) => x - tile.read.lo[k]);
        const add: number[] = [];
        const remove: number[] = [];
        let o = 0;
        for (let z = 0; z < cn[2]; ++z)
          for (let y = 0; y < cn[1]; ++y)
            for (let x = 0; x < cn[0]; ++x, ++o) {
              const was = mask[off[0] + x + n[0] * (off[1] + y + n[1] * (off[2] + z))];
              if (after[o] && !was) add.push(o);
              else if (!after[o] && was) remove.push(o);
            }
        if (add.length || remove.length) changes.push({ tile, add: Uint32Array.from(add), remove: Uint32Array.from(remove) });
        // Room for the page between tiles.
        if (t % 4 === 3) await new Promise((r) => setTimeout(r, 0));
      }
      const stroke = new Stroke(v);
      for (const { tile, add, remove } of changes) {
        const release = await this.ready(session, tile.core.lo, tile.core.hi, `${verb} it`);
        if (release === undefined) return;
        try {
          const cn = tile.core.hi.map((x, k) => x - tile.core.lo[k]);
          const at = (o: number): Vec3 => [tile.core.lo[0] + (o % cn[0]), tile.core.lo[1] + (Math.floor(o / cn[0]) % cn[1]), tile.core.lo[2] + Math.floor(o / (cn[0] * cn[1]))];
          for (const o of add) {
            const p = at(o);
            if (only === undefined || v.get(...p) === only) stroke.set(...p, value);
          }
          for (const o of remove) stroke.set(...at(o), 0);
        } finally {
          release();
        }
      }
      const where = axis === undefined ? "in 3-D" : `in section ${"xyz"[axis]} = ${index}`;
      const added = changes.reduce((n, c) => n + c.add.length, 0);
      const removed = changes.reduce((n, c) => n + c.remove.length, 0);
      this.ctx.ui.toast(
        stroke.changes
          ? `${verb} segment ${value} by ${amount} mm ${where}: ${added.toLocaleString()} voxels in, ${removed.toLocaleString()} out (${((performance.now() - t0) / 1000).toFixed(1)} s).`
          : `Segment ${value} is unchanged by ${amount} mm ${where}${op === "grow" && only === 0 ? " (Paint over: empty voxels only)" : ""}.`,
      );
      this.commit(stroke, session, value);
    });
  }

  /** The active segment made the voxels its probability map gives at least `border`, over the whole volume. */
  borderFromMap(border: number): void {
    const session = this.current;
    if (session === undefined || this.isLocked(session, this.value)) return;
    const { value } = this;
    const only = this.overwrite === "empty" ? 0 : undefined;
    this.enqueue(async () => {
      const v = session.volume;
      const size = v.size as Vec3;
      try {
        const map = await this.maps.reader(session, value);
        if (map === undefined) return;
        const stroke = new Stroke(v);
        const side = 128;
        const total = size.map((n) => Math.ceil(n / side)).reduce((a, b) => a * b, 1);
        let [done, into, out] = [0, 0, 0];
        for (let z = 0; z < size[2]; z += side) {
          for (let y = 0; y < size[1]; y += side) {
            for (let x = 0; x < size[0]; x += side) {
              const lo: Vec3 = [x, y, z];
              const n = lo.map((l, k) => Math.min(side, size[k] - l)) as Vec3;
              const p = await map.block(lo, n);
              const release = await this.ready(session, lo, lo.map((l, k) => l + n[k]) as Vec3, "Its border");
              if (release === undefined) return;
              try {
                for (let k = 0, i = 0; k < n[2]; ++k) {
                  for (let j = 0; j < n[1]; ++j) {
                    for (let h = 0; h < n[0]; ++h, ++i) {
                      const now = v.get(x + h, y + j, z + k);
                      if (p[i] >= border) {
                        if (now !== value && (only === undefined || now === only) && stroke.set(x + h, y + j, z + k, value)) ++into;
                      } else if (now === value && stroke.set(x + h, y + j, z + k, 0)) ++out;
                    }
                  }
                }
              } finally {
                release();
              }
              this.maps.status = `Setting its border: ${Math.round((100 * ++done) / total)} %`;
              this.changed();
            }
          }
        }
        this.ctx.ui.toast(stroke.changes ? `Segment ${value} is where its map is ${border} or more: ${into.toLocaleString()} voxels in, ${out.toLocaleString()} out.${map.unread.count ? ` ${incomplete(map.unread.count)}` : ""}` : `Segment ${value} already is where its map is ${border} or more.`);
        this.commit(stroke, session, value);
      } catch (e) {
        this.ctx.ui.toast(`Could not set the border: ${(e as Error).message}`, "error");
      } finally {
        this.maps.status = undefined;
        this.changed();
      }
    });
  }

  /** The active segment cut by what was drawn over a view: the smaller side, or what is inside, a segment of its own. */
  private cut(panel: ViewPanelInfo, points: Point[]): void {
    const session = this.current;
    const placed = session?.placement();
    if (session === undefined || placed === undefined) return;
    const [a, b] = [points[0], points[points.length - 1]];
    if (this.cutBy === "line" ? Math.hypot(b.x - a.x, b.y - a.y) < 4 : points.length < 3) {
      this.ctx.ui.toast(this.cutBy === "line" ? "Drag across the segment to cut it." : "Draw round the part to cut out: hold the button down and come back near the start.");
      return;
    }
    const position = (this.ctx.viewer.getState() as { position?: number[] }).position ?? [];
    // The view as it is now: it may be turned before the cut is done.
    const project = panel.projection?.() ?? ((g: ArrayLike<number>) => panel.project(g));
    const shows = (x: number, y: number, z: number) => project(toGlobal(placed, [x, y, z], position));
    this.tidyPieces("cut", { shows, drawn: this.cutBy === "line" ? { line: [a, b] } : { outline: points } });
  }

  /**
   * The active segment's pieces (pieces.ts), in 3-D or in the section in view: each a segment of its own, the
   * largest kept as it is (`separate`); all but the largest taken away (`largest`), or those under `smallPiece`
   * voxels (`small`); every object in it a segment, those that touch cut apart where the segment is narrower
   * between them by `morphAmount` mm (`split`, split.ts); or what it closes in painted (`holes`), over what Paint over allows. One undoable stroke.
   */
  tidyPieces(what: "separate" | "split" | "cut" | "largest" | "small" | "holes", by?: { shows: (x: number, y: number, z: number) => Point | undefined; drawn: Drawn }): void {
    const session = this.current;
    if (session === undefined || this.isLocked(session, this.value)) return;
    const { value, smallPiece: least, morphAmount: neck } = this;
    const only = this.overwrite === "empty" ? 0 : undefined;
    const axis = this.morphScope === "section" && what !== "cut" ? this.axis : undefined;
    const placed = session.placement();
    const position = (this.ctx.viewer.getState() as { position?: number[] }).position ?? [];
    const here = placed && toVoxel(placed, position).map(voxelIndex);
    if (axis !== undefined && here === undefined) return;
    this.enqueue(async () => {
      const v = session.volume;
      const say = (text: string) => this.ctx.ui.toast(text);
      const section = axis === undefined ? undefined : { axis, index: here![axis] };
      const inPlace = v instanceof CowVolume;
      const ready = inPlace ? (keys: number[]) => v.prepareKeys(keys) : undefined;
      let keys: number[] | undefined = v.keys();
      if (inPlace) {
        // The original is not read whole: the segment is followed from where it was edited, and from the middle of the views.
        const from = v.keysWith(value);
        if (here !== undefined && v.inside(here[0], here[1], here[2])) from.push(v.key(here[0] >> 6, here[1] >> 6, here[2] >> 6));
        keys = await follow(v, value, from, ready!, MAX_FOLLOWED, section);
        if (keys === undefined) return say(`Segment ${value} goes on past ${MAX_FOLLOWED.toLocaleString()} chunks of 64³ voxels, more than is followed in a volume edited in place.${axis === undefined ? " Choose This section to do one section." : ""}`);
      }
      const runs = await Runs.read(v, value, keys, section, ready);
      const where = section === undefined ? "" : ` in section ${"xyz"[section.axis]} = ${section.index}`;
      if (runs.count === 0) return say(inPlace ? `Segment ${value} is not in the middle of the views, and not edited${where}: go to it first.` : `Segment ${value} is not drawn${where || " yet"}.`);
      const stroke = new Stroke(v);
      let done: string;
      /** Names and colours the new segments. */
      let give: (() => void) | undefined;
      if (what === "holes") {
        const holes = runs.holes();
        if (holes.count === 0) return say(`Segment ${value} closes in no hole${where}.`);
        await runs.paint(v, holes.runs, (x, y, z) => (only === undefined || v.get(x, y, z) === only) && stroke.set(x, y, z, value), ready);
        done = `Filled ${plural(holes.count, "hole")} of segment ${value}${where}: ${plural(stroke.changes, "voxel")}${only === 0 ? " (empty ones only)" : ""}.`;
      } else {
        if (what === "split" && runs.voxels > 2e6) say(`Splitting segment ${value}…`);
        const objects = what === "split" ? await this.splitter.objects(runs, v.size, voxelEdges(v.voxelToRas), neck, section)  : by !== undefined ? cut(runs, by.shows, by.drawn) : undefined;
        const { sizes, of } = objects ?? runs.pieces();
        if (what === "cut" && sizes.includes(0)) return say(`The cut does not go through segment ${value}, the active one.`);
        if (sizes.length === 1 && what === "split") return say(`Segment ${value} is one object${where}: nothing in it is narrower than what it joins by ${neck} mm. Try a smaller distance.`);
        if (sizes.length === 1 && what !== "small") return say(`Segment ${value} is in one piece${where}.`);
        // What each piece becomes: undefined, as it is.
        const to: (number | undefined)[] = [];
        if (what === "separate" || what === "split" || what === "cut") {
          if (sizes.length > MAX_PARTS) return say(`Segment ${value} is in ${sizes.length.toLocaleString()} pieces${where}: remove the small ones first (at most ${MAX_PARTS.toLocaleString()} become segments).`);
          const numbers = nextSegments([...this.usedNumbers(session), value], LABEL_MAX[v.type], sizes.length - 1);
          if (numbers === undefined) return say(`A ${v.type} label volume has no numbers left for ${plural(sizes.length - 1, "more segment")}: remove small pieces first.`);
          const name = session.labels.get(value)?.name ?? "";
          const added = new Map<number, { name: string; colour: string }>();
          // Past what is named and coloured one by one, Neuroglancer's own colours (`Session.palette`).
          const many = sizes.length > PALETTE_SEGMENTS;
          numbers.forEach((next, i) => {
            to[i + 1] = next;
            if (many) return;
            added.set(next, { name: name && `${name} ${i + 2}`, colour: session.colour(next) });
          });
          give = () => {
            if (many) session.palette = false;
            for (const [n, label] of added) session.labels.set(n, label);
            session.changed([]);
            session.applyColours([...added.keys()]);
          };
          stroke.onRedo = give;
          stroke.onUndo = () => {
            for (const n of added.keys()) session.labels.delete(n);
            session.changed([]);
          };
        } else for (let i = 0; i < sizes.length; ++i) if (what === "largest" ? i > 0 : sizes[i] < least) to[i] = 0;
        const gone = to.reduce<number>((n, t) => n + (t === undefined ? 0 : 1), 0);
        if (gone === 0) return say(`Segment ${value} has no piece under ${plural(least, "voxel")}${where}.`);
        const moved: Run[] = [];
        const becomes: number[] = [];
        for (let i = 0; i < of.length; ++i) {
          const t = to[of[i]];
          if (t === undefined) continue;
          moved.push(objects?.runs[i] ?? runs.run(i));
          becomes.push(t);
        }
        await runs.paint(v, moved, (x, y, z, i) => stroke.set(x, y, z, becomes[i]), ready);
        give?.();
        done =
          what === "cut"
            ? `Cut segment ${value} in two: ${plural(sizes[0], "voxel")} stay, ${plural(sizes[1], "voxel")} are segment ${to[1]}.`
            : what === "separate" || what === "split"
            ? `Segment ${value} is ${sizes.length.toLocaleString()} segments now${where}: it keeps the largest, ${plural(sizes[0], "voxel")}.`
            : `Removed ${plural(gone, "piece")} of segment ${value}${where}: ${plural(stroke.changes, "voxel")}. ${gone < sizes.length ? `${plural(sizes.length - gone, "piece")} left.` : "Nothing of it is left."}`;
      }
      say(done);
      this.commit(stroke, session, value);
    });
  }

  /** Fills the sections between those where the active segment is drawn, along the last view's axis. */
  interpolate(): void {
    const session = this.current;
    if (session === undefined || this.isLocked(session, this.value)) return;
    const value = this.value;
    const axis = this.axis;
    const only = this.overwrite === "empty" ? 0 : undefined;
    this.enqueue(async () => {
      const v = session.volume;
      // Edited in place: the sections drawn are those in the edited chunks.
      const own = v instanceof CowVolume ? await v.prepareKeys(v.keysWith(value)) : undefined;
      const box = v.paintedBox(value);
      own?.();
      if (box === undefined) {
        this.ctx.ui.toast(`Segment ${value} is not drawn yet.`);
        return;
      }
      const release = await this.ready(session, box.lo, box.hi, "Interpolating it");
      if (release === undefined) return;
      const stroke = new Stroke(session.volume);
      let sections: number;
      try {
        sections = interpolate(stroke, value, axis, box, only);
      } finally {
        release();
      }
      this.ctx.ui.toast(
        sections
          ? `Filled ${sections} section${sections === 1 ? "" : "s"} of segment ${value} between those drawn: ${stroke.changes.toLocaleString()} voxels${only === 0 ? " (empty ones only)" : ""}.`
          : `Segment ${value} has no gaps between drawn sections along ${"xyz"[axis]}: draw it in two sections a few apart.`,
      );
      this.commit(stroke, session, value);
    });
  }

  private drag(p: ViewPoint): void {
    if (this.tool === "lasso") {
      const lasso = this.lasso;
      const where = lasso && this.locate(p);
      if (lasso === undefined || where === undefined) return;
      const [u, w] = [0, 1, 2].filter((k) => k !== lasso.axis);
      const [lu, lw] = lasso.points[lasso.points.length - 1];
      // A point a quarter voxel or more from the last: enough for the outline, not one per pixel.
      if (Math.hypot(where.voxel[u] - lu, where.voxel[w] - lw) >= 0.25) lasso.points.push([where.voxel[u], where.voxel[w]]);
      return;
    }
    if (selects(this.tool)) {
      const where = this.locate(p);
      if (where) this.quickEnd = where.voxel;
      return;
    }
    const brushing = this.brushing;
    if (brushing === undefined || this.last === undefined) return;
    const where = this.locate(p);
    if (where === undefined) return;
    const from = this.last;
    this.last = where.voxel;
    const normal = where.normal ?? this.lastNormal;
    for (const at of dabsBetween(from, where.voxel, brushing.q)) this.enqueue(() => this.dab(brushing, at, normal));
  }

  private up(): void {
    if (this.lasso !== undefined) {
      const lasso = this.lasso;
      this.lasso = undefined;
      this.enqueue(() => this.fillLasso(lasso));
      return;
    }
    if (selects(this.tool) && this.quickStart !== undefined) {
      const start = this.quickStart;
      const end = this.quickEnd ?? start.voxel;
      this.quickStart = undefined;
      this.enqueue(() => this.runQuick(start, end));
      return;
    }
    const brushing = this.brushing;
    this.brushing = undefined;
    this.last = undefined;
    if (brushing !== undefined) this.enqueue(() => this.commit(brushing.stroke, brushing.session, brushing.paint.value));
  }

  /** Ends a stroke: kept for undo, shown, counted. */
  private commit(stroke: Stroke, session = this.current, value = this.value): void {
    stroke.finish();
    // Nothing done, and why.
    if (session !== undefined && stroke.changes === 0 && stroke.refused > 0 && !this.isLocked(session, value)) this.ctx.ui.toast("Nothing changed: what is there is locked.");
    if (session === undefined || stroke.changes === 0) return;
    if (value > 0) {
      // Before the stroke is timed: a change of the user's still settling is recorded first, as its own step.
      session.applyColours([value]);
      // A segment painted shows, even where others are hidden.
      this.show(session, value, true, true);
    }
    // Undo keeps 512 MB of strokes: past it the oldest go, said once (undo would otherwise just stop).
    if (session.history.push(stroke) > 0 && !session.undoLimitTold) {
      session.undoLimitTold = true;
      this.ctx.log.info(`“${session.layer}”: undo keeps the last ${fmtBytes(session.history.limit)} of strokes; the oldest can no longer be undone. Save to keep a copy.`);
    }
    session.changed(stroke.keys());
    session.unsaved++;
    session.refresh();
    this.recount();
  }

  /**
   * Paints inside the lasso's outline, in its section: the active segment
   * over what Paint over allows (or 0, erasing, as Erase allows), within the
   * image's range when the brush is limited to it.
   */
  private async fillLasso(lasso: { session: Session; axis: number; index: number; points: [number, number][] }): Promise<void> {
    const { session, axis, index, points } = lasso;
    if (points.length < 3) {
      this.ctx.ui.toast("Draw round what to fill: hold the button down and come back near the start.");
      return;
    }
    const paint: Paint = this.lassoErase ? { value: 0, only: this.eraseOnly ? this.value : undefined } : { value: this.value, only: this.overwrite === "empty" ? 0 : undefined };
    // The outline's box in its section.
    const [u, w] = [0, 1, 2].filter((k) => k !== axis);
    const lo: Vec3 = [0, 0, 0];
    const hi: Vec3 = [0, 0, 0];
    lo[axis] = index;
    hi[axis] = index + 1;
    // A loop, not Math.min over a spread: a long outline has many points.
    let [u0, u1, w0, w1] = [Infinity, -Infinity, Infinity, -Infinity];
    for (const [pu, pw] of points) {
      u0 = Math.min(u0, pu);
      u1 = Math.max(u1, pu);
      w0 = Math.min(w0, pw);
      w1 = Math.max(w1, pw);
    }
    lo[u] = Math.floor(u0);
    hi[u] = Math.ceil(u1) + 1;
    lo[w] = Math.floor(w0);
    hi[w] = Math.ceil(w1) + 1;
    if (this.limit) {
      const block = await session.imageBox(lo, hi);
      if (block === undefined) return this.noRange();
      paint.where = inRange(block, this.low, this.high);
    }
    const release = await this.ready(session, lo, hi, "The outline");
    if (release === undefined) return;
    const stroke = new Stroke(session.volume);
    let n: number;
    try {
      n = fillOutline(stroke, axis, index, points, paint);
    } finally {
      release();
    }
    if (n === 0) this.ctx.ui.toast(this.lassoErase ? "Nothing to erase inside the outline." : "Nothing painted: the outline holds no voxel it may paint (Paint over, the image's range).");
    this.commit(stroke, session, paint.value);
  }

  private async fill(seed: Vec3, normal: Vec3 | undefined): Promise<void> {
    const session = this.current;
    if (session === undefined) return;
    const s = seed.map(voxelIndex) as Vec3;
    const size = session.volume.size;
    const axis = normal ? dominant(normal) : undefined;
    let lo: Vec3;
    let hi: Vec3;
    if (axis !== undefined) {
      lo = [0, 0, 0];
      hi = [...size] as Vec3;
      lo[axis] = s[axis];
      hi[axis] = s[axis] + 1;
    } else {
      lo = s.map((v) => v - this.reach) as Vec3;
      hi = s.map((v) => v + this.reach + 1) as Vec3;
    }
    // Edited in place, a fill reads the original's chunks it may reach first: at most a tool's worth round the click.
    let capped = false;
    if (session.volume instanceof CowVolume) {
      const v = session.volume;
      const clamp = (b: Vec3) => b.map((x, k) => Math.max(0, Math.min(size[k], x))) as Vec3;
      ({ lo, hi, capped } = capBox(s, clamp(lo), clamp(hi), reachChunks(v), (a, b) => v.chunksIn(a, b)));
    }
    const release = await this.ready(session, lo, hi, "The fill");
    if (release === undefined) return;
    try {
      await this.fillIn(session, s, axis, lo, hi, capped);
    } finally {
      release();
    }
  }

  private async fillIn(session: Session, s: Vec3, axis: number | undefined, lo: Vec3, hi: Vec3, capped: boolean): Promise<void> {
    let inside = sameLabel(session.volume, s);
    if (this.fillBy === "image") {
      if (session.reference === undefined) {
        this.ctx.ui.toast("Choose an image for the intensity range first.");
        return;
      }
      const block = await session.imageBox(lo, hi);
      if (block === undefined) return;
      inside = inRange(block, this.low, this.high);
    }
    const stroke = new Stroke(session.volume);
    const result = floodFill(stroke, s, inside, { value: this.value, only: this.overwrite === "empty" ? 0 : undefined }, { axis, box: { lo, hi }, maxVoxels: 64 * 2 ** 20 });
    if (result.reached === 0) this.ctx.ui.toast(this.fillBy === "image" ? `The value clicked is outside ${fmt(this.low)} to ${fmt(this.high)}.` : "Nothing to fill there.");
    else if (result.limited) this.ctx.ui.toast(`The fill stopped at its limit of ${result.reached.toLocaleString()} voxels.`);
    else if (capped && result.edge) this.ctx.ui.toast(`The fill stopped at the edge of the ${[0, 1, 2].map((k) => hi[k] - lo[k]).join(" × ")} voxels round the click it may read at once (edited in place, it reads the original's chunks first). Fill again beyond it to go on.`);
    this.commit(stroke, session);
  }

  /** The method chosen (the first if it has gone). */
  quickMethod(): QuickSelectMethod {
    const list = this.quickMethods();
    const want = this.tool === "ai" ? this.aiMethod : this.method;
    return list.find((m) => m.id === want) ?? list[0] ?? this.quickSelect.methods()[0];
  }

  /** The methods the tool offers: the models for AI segment, the others (Threshold, and plugins') for Quick select. */
  quickMethods(): QuickSelectMethod[] {
    const ai = this.tool === "ai";
    return this.quickSelect.methods().filter((m) => (m.ai === true) === ai);
  }

  /** Chooses the tool's method. */
  chooseMethod(id: string): void {
    if (this.tool === "ai") this.aiMethod = id;
    else this.method = id;
    this.changed();
  }

  /** Every way to pick out a structure: the models, then the others. */
  ways(): QuickSelectMethod[] {
    const order = Object.keys(WAYS);
    const at = (m: QuickSelectMethod) => (order.includes(m.id) ? order.indexOf(m.id) : order.length);
    return [...this.quickSelect.methods()].sort((a, b) => at(a) - at(b));
  }

  /** The way used (or, while another tool is on, gone back to). */
  way(): QuickSelectMethod {
    const want = this.lastSelect === "quick" ? this.method : this.aiMethod;
    return this.ways().find((m) => m.id === want) ?? this.ways()[0];
  }

  chooseWay(id: string): void {
    const m = this.ways().find((x) => x.id === id);
    if (m === undefined) return;
    this.dropPreview();
    if (m.ai === true) this.aiMethod = id;
    else this.method = id;
    this.setTool(m.ai === true ? "ai" : "quick");
  }

  /** What a method may know of the volume's image beyond the block it is handed. */
  private quickExtras(session: Session): Pick<QuickSelectRequest, "read" | "source" | "context" | "progress" | "grid"> {
    const r = session.reference;
    const affine = session.referenceAffine();
    return {
      read: (lo, hi, signal) => session.imageBox(lo, hi, signal),
      grid: r === undefined ? undefined : { levels: session.referenceLevels(), labelToRas: session.volume.voxelToRas, read: (level, gridToLabel, size, signal) => session.imageGrid(level, gridToLabel, size, signal) },
      source:
        r === undefined
          ? undefined
          : {
              key: `${r.store}|${r.level}|${affine ? Array.from(affine, (v) => +v.toFixed(6)).join(",") : ""}`,
              window: layerWindow(this.ctx.viewer.layerSpec(r.layer)),
              spacing: voxelEdges(session.volume.voxelToRas),
              size: [...session.volume.size] as Vec3,
            },
      context: this.quickContext,
      progress: (text, fraction) => {
        this.quickStatus = { text, fraction };
        this.changed();
      },
    };
  }

  private async runQuick(start: { voxel: Vec3; axis?: number; negative: boolean }, end: Vec3): Promise<void> {
    const session = this.current;
    if (session === undefined) return;
    const method = this.quickMethod();
    const a = start.voxel.map(voxelIndex) as Vec3;
    const b = end.map(voxelIndex) as Vec3;
    const moved = Math.max(...a.map((v, k) => Math.abs(v - b[k]))) >= 2;
    if (this.organ !== undefined) {
      if (start.axis === undefined) this.ctx.ui.toast("Mark the organ's mask in a 2-D view.");
      else await this.organ.mark(start.axis, a, b, moved, start.negative);
      return;
    }
    let prompt: Prompt;
    let lo: Vec3;
    let hi: Vec3;
    if (moved && start.axis !== undefined && method.prompts.includes("box")) {
      lo = a.map((v, k) => Math.min(v, b[k])) as Vec3;
      hi = a.map((v, k) => Math.max(v, b[k]) + 1) as Vec3;
      lo[start.axis] = a[start.axis];
      hi[start.axis] = a[start.axis] + 1;
      prompt = { kind: "box", lo, hi };
    } else if (method.prompts.includes("point")) {
      // The region a click may grow into: 64 voxels around, in the section in a 2-D view.
      lo = a.map((v) => v - 64) as Vec3;
      hi = a.map((v) => v + 65) as Vec3;
      if (start.axis !== undefined) {
        lo[start.axis] = a[start.axis];
        hi[start.axis] = a[start.axis] + 1;
      }
      prompt = { kind: "point", at: a };
    } else {
      this.ctx.ui.toast(`${method.title} takes a box: drag one in a 2-D view.`);
      return;
    }
    // A method that refines: a box starts the section's prompt again; a click adds to it (wanted, or not with Shift or Alt).
    let prompts: QuickSelectRequest["prompts"];
    if (method.refines && start.axis !== undefined) {
      const axis = start.axis;
      const index = a[axis];
      const q = this.quickPrompts;
      // A 3-D method's clicks add up whichever section they are in.
      const same = q !== undefined && q.session === session && q.method === method.id && (method.volumetric === true || (q.axis === axis && q.index === index));
      if (prompt.kind === "box") this.quickPrompts = { session, method: method.id, axis, index, box: { lo, hi }, points: [] };
      else if (same) q.points.push({ at: a, positive: !start.negative });
      else if (start.negative) {
        this.ctx.ui.toast("Shift+click or Alt+click marks what is not wanted: first click on what is, or draw a box round it.");
        return;
      } else this.quickPrompts = { session, method: method.id, axis, index, points: [{ at: a, positive: true }] };
      const p = this.quickPrompts!;
      prompts = { box: p.box, points: p.points.map((x) => ({ ...x })) };
      this.previewOverlay.draw();
    }
    // Enter or Escape from here on (while the image is read, or the mask computed) says now what to do with it.
    this.decided = undefined;
    const abort = (this.quickAbort = new AbortController());
    let image: ImageBlock | undefined;
    try {
      image = await session.imageBox(lo, hi, abort.signal);
    } catch (e) {
      if (!abort.signal.aborted) this.ctx.ui.toast(`${method.title}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (abort.signal.aborted || this.decided === "cancel" || image === undefined) {
      if (this.quickAbort === abort) this.quickAbort = undefined;
      if (this.decided === "cancel") this.decided = undefined;
      else if (image === undefined && !abort.signal.aborted) this.ctx.ui.toast("Quick select reads an image: choose one under “Image values”.");
      return;
    }
    this.ctx.context.set(SELECTING, true);
    let mask: Mask;
    try {
      // Escape (or Stop) ends the wait at once, even while the model downloads: the strokes queued behind it go on.
      mask = await untilAborted(method.run({ prompt, image, axis: start.axis, tolerance: this.tolerance, prompts, ...this.quickExtras(session) }, abort.signal), abort.signal);
    } catch (e) {
      if (!abort.signal.aborted) this.methodFailed(method, e);
      this.quickPrompts = undefined;
      this.previewOverlay.draw();
      return;
    } finally {
      this.ctx.context.set(SELECTING, false);
      if (this.quickAbort === abort) this.quickAbort = undefined;
      this.quickStatus = undefined;
      this.changed();
    }
    const decided = this.decided;
    this.decided = undefined;
    if (decided === "cancel") return;
    // The scene or the label volume changed while the mask was worked out: it belongs to neither.
    if (this.current !== session) return;
    const voxels = maskCount(mask);
    if (voxels === 0) {
      this.ctx.ui.toast("Quick select found nothing there.");
      return;
    }
    if (mask.note !== undefined) this.ctx.ui.toast(mask.note);
    if (this.quickMode === "paint" || decided === "accept") {
      this.quickPrompts = undefined;
      await this.paintMask(session, mask);
      this.previewOverlay.draw();
      return;
    }
    // Shown first: Enter (or Accept) paints it, Escape (or Cancel) drops it; a new prompt replaces it.
    this.pending = { session, mask, voxels, axis: start.axis };
    this.ctx.context.set(PREVIEWING, true);
    this.previewOverlay.draw();
    this.changed();
  }

  /** Says why a method gave nothing: a model that could not be had in plain words (Activity has the whole), else what it said. */
  private methodFailed(method: QuickSelectMethod, e: unknown): void {
    const said = e instanceof Error ? e.message : String(e);
    const model = [this.sam, this.medsam2, this.sammed3d].find((m) => m.state === "failed" && m.error === said);
    if (model === undefined) return this.ctx.ui.toast(`${method.title}: ${said}`);
    const text = modelProblem(method.title.replace(/^AI (3-D )?\((.*)\)$/, "$2"), said);
    this.ctx.ui.toast(text, "error");
    this.ctx.log.error(`${text} (${said})`);
  }

  /** Whether the mask proposed lies in one section of a 2-D view, so it can be spread to the next. */
  canSpread(): boolean {
    if (this.organ !== undefined) return false;
    const p = this.pending;
    return p !== undefined && p.axis !== undefined && p.mask.size[p.axis] === 1 && this.quickMethod().prompts.includes("box");
  }

  /**
   * Spreads the mask proposed, in one section, to `n` sections each way:
   * each section's prompt is the box round the mask in the section before
   * (a tenth larger each side), with the method chosen; it stops where the
   * mask comes back empty, or four times smaller or larger than the one
   * before.  The masks are proposed together, so Enter paints them as one
   * stroke (one undo).
   */
  spread(n = this.spreadCount): void {
    const p = this.pending;
    if (p === undefined || !this.canSpread()) {
      this.ctx.ui.toast("Following starts from one section: pick it out in a 2-D view first.");
      return;
    }
    this.enqueue(() => this.runSpread(p, n));
  }

  private async runSpread(p: NonNullable<Editor["pending"]>, n: number): Promise<void> {
    const { session } = p;
    const axis = p.axis!;
    const method = this.quickMethod();
    const [ua, wa] = sectionAxes(axis);
    const size = session.volume.size;
    const base = p.mask.lo[axis];
    const masks: Mask[] = [p.mask];
    const abort = (this.quickAbort = this.following = new AbortController());
    this.ctx.context.set(SELECTING, true);
    const extras = this.quickExtras(session);
    let done = 0;
    try {
      if (method.propagate !== undefined) {
        // A method that tracks (MedSAM2): from the prompts that made the mask, else a box round it.
        const q = this.quickPrompts;
        const own = q !== undefined && q.session === session && q.method === method.id && q.axis === axis && q.index === base ? { box: q.box, points: q.points.map((x) => ({ ...x })) } : undefined;
        const bounds = sectionBounds(p.mask, axis);
        if (own === undefined && bounds === undefined) return;
        let prompts = own;
        if (prompts === undefined) {
          const lo = [0, 0, 0] as Vec3;
          const hi = [0, 0, 0] as Vec3;
          lo[axis] = base;
          hi[axis] = base + 1;
          [lo[ua], lo[wa]] = bounds!.lo;
          [hi[ua], hi[wa]] = bounds!.hi;
          prompts = { box: { lo, hi }, points: [] };
        }
        const prompt: Prompt = prompts.box ? { kind: "box", lo: prompts.box.lo, hi: prompts.box.hi } : { kind: "point", at: prompts.points[0].at };
        const tracked = await untilAborted(method.propagate({ prompt, axis, tolerance: this.tolerance, prompts, ...extras }, n, abort.signal), abort.signal);
        if (abort.signal.aborted || this.pending !== p) return;
        masks.push(...tracked);
      } else for (const dir of [-1, 1]) {
        let before = p.mask;
        let count = p.voxels;
        for (let k = 1; k <= n; ++k) {
          const index = base + dir * k;
          if (index < 0 || index >= size[axis]) break;
          const bounds = sectionBounds(before, axis);
          if (bounds === undefined) break;
          const lo = [0, 0, 0] as Vec3;
          const hi = [0, 0, 0] as Vec3;
          lo[axis] = index;
          hi[axis] = index + 1;
          for (const [i, ax] of [[0, ua], [1, wa]] as const) {
            const pad = Math.max(1, Math.round(0.1 * (bounds.hi[i] - bounds.lo[i])));
            lo[ax] = Math.max(0, bounds.lo[i] - pad);
            hi[ax] = Math.min(size[ax], bounds.hi[i] + pad);
          }
          ++done;
          const step = `Following: section ${index} (${done} of up to ${2 * n})`;
          this.quickStatus = { text: `${step}…`, fraction: done / (2 * n) };
          this.changed();
          const image = await session.imageBox(lo, hi, abort.signal);
          if (image === undefined || abort.signal.aborted || this.pending !== p) return;
          const progress = (text: string, fraction?: number) => {
            this.quickStatus = { text: `${step}: ${text}`, fraction: fraction ?? done / (2 * n) };
            this.changed();
          };
          const mask = await untilAborted(method.run({ prompt: { kind: "box", lo, hi }, image, axis, tolerance: this.tolerance, prompts: { box: { lo, hi }, points: [] }, ...extras, progress }, abort.signal), abort.signal);
          if (abort.signal.aborted || this.pending !== p) return;
          const voxels = maskCount(mask);
          if (voxels === 0 || voxels * 4 < count || voxels > 4 * count) break;
          masks.push(mask);
          before = mask;
          count = voxels;
        }
      }
    } catch (e) {
      if (!abort.signal.aborted) this.methodFailed(method, e);
      return;
    } finally {
      this.ctx.context.set(SELECTING, false);
      if (this.quickAbort === abort) this.quickAbort = undefined;
      if (this.following === abort) this.following = undefined;
      this.quickStatus = undefined;
      this.changed();
    }
    if (this.pending !== p) return;
    const mask = stackMasks(masks)!;
    const voxels = maskCount(mask);
    this.pending = { session, mask, voxels };
    const first = mask.lo[axis];
    const last = first + mask.size[axis] - 1;
    this.ctx.ui.toast(
      masks.length > 1
        ? `Followed over ${masks.length} sections (${first} to ${last} along ${"xyz"[axis]}), ${voxels.toLocaleString()} voxels: Enter paints them as one stroke.`
        : "Nothing was found in the next sections.",
    );
    this.previewOverlay.draw();
    this.changed();
  }

  // ------------------------------------------------------------ the organ

  /** Masks the organ the current label volume's image shows. */
  async maskOrgan(): Promise<void> {
    if (this.organ !== undefined) return;
    const session = this.current;
    if (session === undefined) return;
    if (session.reference === undefined) {
      this.ctx.ui.toast("Finding the organ needs an image: choose one under “Image values”.");
      return;
    }
    this.dropPreview();
    const organ = new OrganFlow(this.ctx, session, this.sam, {
      propose: (s, mask) => this.propose(s, mask),
      frame: (s, mask) => this.frame(s, mask),
      marking: () => {
        this.tool = "ai";
        this.job = "organ";
        this.editing = true;
        this.apply();
      },
      changed: () => {
        this.previewOverlay.draw();
        this.changed();
      },
    });
    this.organ = organ;
    // Nothing to draw while it works: the views are the person's to look round.
    this.tool = "move";
    this.job = "organ";
    this.editing = true;
    this.apply();
    await this.runOrgan(organ);
  }

  /** Tries again after the model could not be had. */
  async retryOrgan(): Promise<void> {
    if (this.organ?.state === "failed") await this.runOrgan(this.organ, [...this.organ.boxes]);
  }

  /** Stops what the organ's mask is doing: a correction goes back to the mask as it was; before there is a mask, all of it ends. */
  stopOrgan(): void {
    const organ = this.organ;
    if (organ === undefined) return;
    if (organ.made && organ.state === "running") organ.stopStep();
    else this.dropOrgan();
  }

  /** Ends the organ's mask, and takes away the label volume made for it if nothing is in it. */
  private dropOrgan(): void {
    const own = this.organOwn;
    this.endOrgan();
    if (own !== undefined && this.sessions.includes(own) && own.unsaved === 0 && own.volume.chunkCount === 0) void this.close(own);
  }

  /** Runs again from the boxes drawn. */
  async runOrganBoxes(): Promise<void> {
    if (this.organ?.state === "boxes") await this.runOrgan(this.organ, [...this.organ.boxes]);
  }

  private async runOrgan(organ: OrganFlow, boxes: OrganFlow["boxes"] = []): Promise<void> {
    try {
      await organ.run(boxes);
    } catch (e) {
      if (this.organ !== organ) return;
      this.ctx.ui.toast(`Finding the organ: ${(e as Error).message}`, "error", { label: "Try again", run: () => void this.runOrgan(organ, boxes) });
      this.ctx.log.error(`Finding the organ: ${(e as Error).message}`);
      // Nothing found to start from: boxes can still say where it is.
      organ.state = "boxes";
      organ.status = undefined;
      organ.askBoxes();
    }
  }

  private propose(session: Session, mask: Mask | undefined): void {
    this.pending = mask && { session, mask, voxels: maskCount(mask) };
    this.ctx.context.set(PREVIEWING, mask !== undefined);
    this.previewOverlay.draw();
    this.changed();
  }

  /** Moves the sections to a mask's middle and zooms out to show all of it, where it does not fit in a 2-D view. */
  private frame(session: Session, mask: Mask): void {
    const placed = session.placement();
    const position = (this.ctx.viewer.getState() as { position?: number[] }).position;
    if (placed === undefined || position === undefined) return;
    let out = 0;
    for (const panel of this.ctx.viewer.panels()) {
      if (panel.kind !== "2d") continue;
      const { width, height } = panel.element.getBoundingClientRect();
      const corners = [0, 1, 2, 3, 4, 5, 6, 7].map((c) => panel.project(toGlobal(placed, mask.lo.map((v, k) => v + ((c >> k) & 1) * mask.size[k]) as Vec3, position)));
      if (corners.some((c) => c === undefined) || !(width > 0 && height > 0)) continue;
      const span = (of: "x" | "y") => Math.max(...corners.map((c) => c![of])) - Math.min(...corners.map((c) => c![of]));
      out = Math.max(out, (1.1 * span("x")) / width, (1.1 * span("y")) / height);
    }
    if (out < 1.3) return;
    this.ctx.viewer.patchState(
      (ng) => {
        ng.crossSectionScale = ((ng.crossSectionScale as number | undefined) ?? 1) * out;
      },
      { quiet: true },
    );
    this.ctx.viewer.setPosition(toGlobal(placed, mask.lo.map((v, k) => v + mask.size[k] / 2) as Vec3, position), { quiet: true });
  }

  /** Drops the organ's mask and stops working on it. */
  endOrgan(): void {
    const organ = this.organ;
    if (organ === undefined) return;
    this.organ = undefined;
    this.organOwn = undefined;
    organ.end();
    this.clearPreview();
    this.releaseSamLater();
  }

  private async askEndOrgan(): Promise<void> {
    const organ = this.organ;
    if (organ === undefined) return;
    if (this.pending !== undefined && !(await this.ctx.ui.confirm("Drop the organ's mask? Making it again takes as long as before."))) return;
    if (this.organ === organ) this.dropOrgan();
  }

  private acceptOrgan(organ: OrganFlow): void {
    const p = this.pending;
    if (organ.state !== "review" || p === undefined) return;
    const value = this.value;
    this.endOrgan();
    if (this.rows().find((r) => r.value === value)?.name === "") this.rename(value, "Organ");
    this.enqueue(() => this.paintMask(p.session, p.mask));
    this.tool = "move";
    this.apply();
  }

  /** Paints quick select's proposed mask with the active segment (as Paint over says). */
  acceptPreview(): void {
    if (this.organ !== undefined) return this.acceptOrgan(this.organ);
    const p = this.pending;
    if (p === undefined) {
      // Still computing: painted as soon as it comes.
      this.decided = "accept";
      return;
    }
    this.clearPreview();
    this.enqueue(() => this.paintMask(p.session, p.mask));
  }

  /** Drops quick select's proposed mask (and stops what it is computing; while a structure is followed through the sections, only that is stopped). */
  cancelPreview(): void {
    if (this.organ !== undefined) return void this.askEndOrgan();
    // The section it started from stays proposed.
    if (this.following !== undefined) this.following.abort();
    else this.dropPreview();
  }

  /** Drops the proposed mask and whatever is under way. */
  private dropPreview(): void {
    this.quickAbort?.abort();
    if (this.pending !== undefined) this.clearPreview();
    else {
      this.decided = "cancel";
      if (this.quickPrompts !== undefined) {
        this.quickPrompts = undefined;
        this.previewOverlay.draw();
      }
    }
  }

  /** What Enter or Escape asked for while quick select was computing. */
  private decided: "accept" | "cancel" | undefined;

  private clearPreview(): void {
    this.pending = undefined;
    this.quickPrompts = undefined;
    this.ctx.context.set(PREVIEWING, false);
    this.previewOverlay.draw();
    this.changed();
  }

  /** Paints a mask with the active segment, as one stroke. */
  private async paintMask(session: Session, mask: Mask): Promise<void> {
    const release = await this.ready(session, mask.lo as Vec3, mask.lo.map((v, k) => v + mask.size[k]) as Vec3, "The mask");
    if (release === undefined) return;
    try {
      this.paintMaskNow(session, mask);
    } finally {
      release();
    }
  }

  private paintMaskNow(session: Session, mask: Mask): void {
    const stroke = new Stroke(session.volume);
    const only = this.overwrite === "empty" ? 0 : undefined;
    let i = 0;
    for (let z = 0; z < mask.size[2]; ++z) {
      for (let y = 0; y < mask.size[1]; ++y) {
        for (let x = 0; x < mask.size[0]; ++x, ++i) {
          if (!mask.data[i]) continue;
          const X = mask.lo[0] + x;
          const Y = mask.lo[1] + y;
          const Z = mask.lo[2] + z;
          if (!session.volume.inside(X, Y, Z)) continue;
          if (only !== undefined && session.volume.get(X, Y, Z) !== only) continue;
          stroke.set(X, Y, Z, this.value);
        }
      }
    }
    if (stroke.changes === 0) this.ctx.ui.toast("Nothing to paint: the mask is painted already (or only over empty voxels, as Paint over says).");
    this.commit(stroke, session);
  }

  /**
   * What undo (or redo) takes now: the current volume's last stroke or the
   * workspace's last change, whichever came last (for redo, the one undone
   * first), so the two undo as one history (`chooseUndo`).
   */
  undoTarget(redo: boolean): { kind: "stroke" } | { kind: "workspace"; label: string } | undefined {
    const h = this.current?.history;
    const steps = this.ctx.workspace.undoSteps();
    const workspace = redo ? steps.redo : steps.undo;
    const which = chooseUndo(redo ? h?.redoTime : h?.undoTime, workspace?.time, redo);
    return which === "workspace" ? { kind: "workspace", label: workspace!.label } : which && { kind: "stroke" };
  }

  undo(redo: boolean): void {
    const session = this.current;
    // After strokes still being drawn are kept.
    this.enqueue(async () => {
      const target = this.undoTarget(redo);
      if (target?.kind === "workspace" || session === undefined) {
        if (target === undefined || (await this.ctx.commands.invoke(redo ? "edit.redo" : "edit.undo")) === undefined) this.ctx.ui.toast(redo ? "Nothing to redo." : "Nothing to undo.");
        this.changed();
        return;
      }
      const keys = redo ? session.history.redo() : session.history.undo();
      if (keys.length === 0) {
        this.ctx.ui.toast(redo ? "Nothing to redo." : "Nothing to undo.");
        return;
      }
      session.changed(keys);
      session.unsaved += 1;
      session.refresh();
      this.recount();
    });
  }

  /** Counts the segments a little after strokes stop. */
  private recount(): void {
    this.changed();
    clearTimeout(this.countsTimer);
    this.countsTimer = setTimeout(() => {
      if (this.current) {
        this.current.counts = this.current.volume.counts();
        // A segment painted for the first time shows, past the segments hidden.
        this.applyHidden(this.current);
      }
      this.changed();
    }, 300);
  }

  /** Sets the range to the value under the pointer, ± the tolerance of the image's range near it. */
  async rangeFromCursor(): Promise<void> {
    const session = this.current;
    const placed = session?.placement();
    const cursor = this.ctx.viewer.cursor();
    if (session === undefined || placed === undefined || session.reference === undefined) {
      this.ctx.ui.toast("Choose an image for its values first.");
      return;
    }
    const position = cursor.active ? cursor.position : ((this.ctx.viewer.getState() as { position?: number[] }).position ?? []);
    const v = toVoxel(placed, position).map(voxelIndex) as Vec3;
    const around = await session.imageBox(v.map((x) => x - 8) as Vec3, v.map((x) => x + 9) as Vec3);
    if (around === undefined) return;
    const centre = v.map((x, k) => x - around.lo[k]);
    const value = around.data[centre[0] + around.size[0] * (centre[1] + around.size[1] * centre[2])];
    if (!Number.isFinite(value)) {
      this.ctx.ui.toast("The pointer is outside the image.");
      return;
    }
    let lo = Infinity;
    let hi = -Infinity;
    for (const x of around.data) {
      if (x < lo) lo = x;
      if (x > hi) hi = x;
    }
    const t = Math.max(this.tolerance * (hi - lo), 1e-6);
    this.low = Number((value - t).toPrecision(4));
    this.high = Number((value + t).toPrecision(4));
    this.changed();
  }

  // --------------------------------------------------------------- save

  /** A save under way (one at a time: two would write the same files). */
  private saving = false;

  async save(): Promise<void> {
    const session = this.current;
    if (session === undefined) {
      this.ctx.ui.toast("No label volume to save.");
      return;
    }
    if (this.saving) {
      this.ctx.ui.toast("A save is under way: wait for it to finish.");
      return;
    }
    this.saving = true;
    try {
      await this.saveSession(session);
    } catch (e) {
      // A file picker that failed (not one closed), or a folder that could not be made.
      this.saveFailed(`Could not save: ${(e as Error).message}`);
    } finally {
      this.saving = false;
    }
  }

  /** Changes counted as saved: those made before the save began (strokes made during it are still unsaved); and where to. */
  private markSaved(session: Session, before: number, where: string): void {
    session.savedTo = { name: where, time: Date.now() };
    session.unsaved = Math.max(0, session.unsaved - before);
  }

  /** The record of a label volume saved now: what it was drawn over, and is a copy or an edit of. */
  private record(session: Session, settings: Record<string, unknown>): Promise<ResultRecord> {
    const { reference: over, copyOf, volume } = session;
    const original = volume instanceof CowVolume ? volume.original : undefined;
    const images: ImageUse[] = [];
    if (original !== undefined) images.push({ layer: original.layer, source: original.source ?? original.store, level: 0, voxelSize: voxelSizeOf(volume.voxelToRas) });
    if (copyOf !== undefined) images.push(copyOf);
    if (over !== undefined) images.push({ layer: over.layer, level: over.level, voxelSize: over.levels[over.level]?.voxelSize });
    return makeRecord(this.ctx, {
      tool: "Segmentation",
      settings: { layer: session.layer, segments: [...session.counts.keys()].filter((v) => v > 0).length, voxel_size_mm: voxelSizeOf(volume.voxelToRas), ...(session.from === undefined ? {} : { labels: session.from }), ...settings },
      images,
    });
  }

  private async saveSession(session: Session): Promise<void> {
    const volume = session.volume;
    if (volume instanceof CowVolume) return this.saveEdited(session, volume);
    const format = this.formatFor(session);
    if (format === "dicom" || format === "outlines") return this.saveDicom(session, format);
    const zarr = format === "zarr";
    // Those that overlap go together, if the format holds them and none is edited in place (its original is not read whole here).
    const set = this.overlapping(session);
    const together = zarr && set.every((s) => !(s.volume instanceof CowVolume)) ? set : [session];
    const left = set.filter((s) => !together.includes(s)).map((s) => `“${s.layer}”`);
    const box = this.saveCrop ? together.reduce<Box | undefined>((b, s) => boxRound(b, s.volume.paintedBox()), undefined) : undefined;
    if (this.saveCrop && box === undefined) {
      this.ctx.ui.toast("Nothing is painted yet.");
      return;
    }
    const out = box ? cropped(volume, box) : volume;
    if (!zarr && niftiBytes(out) > MAX_NIFTI) {
      this.ctx.ui.toast("Too large for one NIfTI file: save only the painted box, or as OME-Zarr (which writes only what is painted).", "error");
      this.ctx.ui.showPanel(SEGMENTATION_PANEL);
      return;
    }
    const base = fileName(together[0].layer) + (box ? "_box" : "");
    const suffix = zarr ? ".ome.zarr" : ".nii.gz";
    const picker = window as unknown as FilePicker;
    let file: FileSystemFileHandle | undefined;
    let folder: FileSystemDirectoryHandle | undefined;
    // Where to, asked first: a picker needs the click that asked for it.
    try {
      if (zarr && picker.showDirectoryPicker) folder = await picker.showDirectoryPicker({ id: "ngplatform-save", mode: "readwrite" });
      else if (!zarr && picker.showSaveFilePicker) file = await picker.showSaveFilePicker({ id: "ngplatform-save", suggestedName: base + suffix, types: [{ description: "NIfTI", accept: { "application/octet-stream": [suffix] } }] });
    } catch (e) {
      if ((e as DOMException).name === "AbortError") return;
      throw e;
    }
    const description = `${session.layer}, labels drawn in ngplatform`;
    const before = together.map((s) => s.unsaved);
    this.saveProgress("Writing…");
    try {
      const record = await this.record(session, box ? { saved: "the painted box", from_voxel: box.lo, size: out.size } : { saved: "the whole volume", size: out.size });
      // A segmentation's probability maps go with it.
      const { maps, left: without } = zarr && together.length === 1 ? this.maps.saving(session, out.size) : { maps: [], left: [] };
      const attributes = recordAttributes(record, maps.length ? { maps } : {});
      let where: string;
      const progress = (done: number, total: number) => this.saveProgress(`Writing: ${Math.round((100 * done) / total)}%`);
      // Compressed in the save worker, and written as made: a large volume is never whole in memory twice.
      const gzip = (bytes: Uint8Array) => this.saver.gzip(bytes);
      const store = (write: (path: string, bytes: Uint8Array) => Promise<void>) =>
        together.length > 1
          ? overlapZarr(together.map((s) => ({ name: fileName(s.layer), volume: box ? cropped(s.volume, box) : s.volume, labels: this.savedLabels(s) })), description, progress, { gzip, attributes, write })
          : omeZarr(out, description, progress, this.savedLabels(session), { gzip, attributes, write });
      if (zarr && folder) {
        const name = base + suffix;
        const root = await folder.getDirectoryHandle(name, { create: true });
        const written: string[] = [];
        const write = (path: string, bytes: Uint8Array) => {
          written.push(path);
          return writeFile(root, path, bytes);
        };
        await store(write);
        for (const map of maps) await this.maps.write(session, map, out, box?.lo ?? [0, 0, 0], write);
        // What an earlier save into the folder left, and this one did not write, goes.
        await pruneStore(root, written);
        where = `${folder.name}/${name}`;
      } else if (zarr) {
        // No folder to write into (outside Chrome and Edge): a zip, built in memory.
        const files = new Map<string, Uint8Array>();
        const write = async (path: string, bytes: Uint8Array) => void files.set(path, bytes);
        await store(write);
        for (const map of maps) await this.maps.write(session, map, out, box?.lo ?? [0, 0, 0], write);
        where = await writeFolder(files, undefined, base + suffix);
      } else {
        const stream = await this.saver.stream(file);
        try {
          await niftiParts(out, makerText("Segmentation"), (part) => stream.write(part), progress);
          const blob = await stream.close();
          if (file) where = file.name;
          else {
            downloadBlob(blob!, base + suffix);
            where = base + suffix;
          }
          void saveRecord(this.ctx, record, where);
        } catch (e) {
          await stream.abort();
          throw e;
        }
      }
      together.forEach((s, i) => this.markSaved(s, before[i], where));
      const apart = left.length ? ` It does not hold ${left.join(", ")}, which overlap${left.length === 1 ? "s" : ""} it: save ${set.some((s) => s.volume instanceof CowVolume) ? "each on its own" : "as OME-Zarr to keep them together"}.` : "";
      this.saved(`Saved ${together.map((s) => s.layer).join(" and ")} as ${where}${box ? `: the painted box, ${out.size.join(" × ")} from voxel ${box.lo.join(", ")}` : ""}.${apart}${maps.length ? ` With ${maps.length === 1 ? "its probability map" : `${maps.length} probability maps`}.` : ""}${without.length ? ` Without the map${without.length === 1 ? "" : "s"} ${without.map((n) => `“${n}”`).join(", ")}: too large, or not in the scene.` : ""}${this.guessed(session.layer)}`);
    } catch (e) {
      this.saveFailed(`Could not save: ${(e as Error).message}`);
    }
  }

  /** Whether the image the labels are drawn on is a DICOM scan opened from this computer (its labels can then be saved as DICOM). */
  onDicom(session: Session): boolean {
    return session.reference !== undefined && /\/(@\w+\.dicom|[^/]+\.(dcm|dicom|ima))\/?$/i.test(session.reference.store.replace(/[|?#].*$/, ""));
  }

  /** The format chosen, or NIfTI where it is a DICOM one and the labels are drawn on something else. */
  formatFor(session: Session): SaveFormat {
    return (this.saveFormat === "dicom" || this.saveFormat === "outlines") && !this.onDicom(session) ? "nii.gz" : this.saveFormat;
  }

  /** Saves labels drawn on a DICOM scan, and those that overlap them, as a DICOM segmentation or outlines. */
  private async saveDicom(session: Session, kind: "dicom" | "outlines"): Promise<void> {
    if (!this.onDicom(session)) {
      this.ctx.ui.toast("A DICOM file has to name the scan it was drawn on: choose a DICOM scan as the image, or save as NIfTI.", "error");
      return;
    }
    const together = this.overlapping(session).filter((s) => !(s.volume instanceof CowVolume));
    const name = `${fileName(together[0].layer)}${kind === "outlines" ? "_outlines" : "_seg"}.dcm`;
    const picker = window as unknown as FilePicker;
    let file: FileSystemFileHandle | undefined;
    try {
      if (picker.showSaveFilePicker) file = await picker.showSaveFilePicker({ id: "ngplatform-save", suggestedName: name, types: [{ description: "DICOM", accept: { "application/dicom": [".dcm"] } }] });
    } catch (e) {
      if ((e as DOMException).name === "AbortError") return;
      throw e;
    }
    const before = together.map((s) => s.unsaved);
    this.saveProgress("Writing…");
    try {
      const source = (await this.ctx.workspace.local.send(session.reference!.store.replace(/[|?#].*$/, ""), { dicom: "source" })) as DicomSource | undefined;
      if (source === undefined) throw new Error("the image they were drawn on is no DICOM scan");
      const { dicomOf } = await import("./save_dicom.js");
      const { made, report } = await dicomOf(source, together.map((s) => ({ volume: s.volume, labels: this.savedLabels(s).filter((l) => (s.volume.counts().get(l.value) ?? 0) > 0), values: (lo, hi) => s.imageBox(lo, hi) })), {
        kind: kind === "outlines" ? "outlines" : "segmentation", description: session.layer, report: this.saveReport, progress: (text) => this.saveProgress(text),
      });
      const record = await this.record(session, { saved: kind === "outlines" ? "DICOM outlines" : "a DICOM segmentation", size: session.volume.size });
      let where = file?.name ?? name;
      if (file !== undefined) {
        const stream = await file.createWritable();
        await stream.write(made.file);
        await stream.close();
      } else downloadBlob(made.file, name);
      if (report !== undefined) {
        const second = where.replace(/(\.dcm)?$/i, "_report.dcm");
        downloadBlob(report.file, second);
        where += ` and ${second}`;
      }
      void saveRecord(this.ctx, record, file?.name ?? name);
      together.forEach((s, i) => this.markSaved(s, before[i], where));
      this.saved(`Saved ${together.map((s) => s.layer).join(" and ")} as ${where}.${this.guessed(session.layer)}`);
    } catch (e) {
      this.saveFailed(`Could not save: ${(e as Error).message}`);
    }
  }

  /**
   * The segments' names, colours and groups, as saved.  A volume coloured
   * by Neuroglancer's hash (many segments, or edited in place) saves only
   * the colours given by hand or by the original: the hash gives the rest
   * again, and 100k of them would make the store's zarr.json megabytes.
   */
  private savedLabels(session: Session): SavedLabel[] {
    const groups = this.groups(session);
    const colour = session.colours();
    const hashed = session.volume instanceof CowVolume || session.palette === false;
    const own = (value: number) => session.labels.get(value)?.colour ?? session.theirs.get(value)?.colour;
    return [...new Set([...session.counts.keys(), ...session.labels.keys()])]
      .filter((v) => v > 0)
      .sort((a, b) => a - b)
      .map((value) => ({ value, name: session.labels.get(value)?.name || session.theirs.get(value)?.name || undefined, colour: hashed ? own(value) : colour(value), group: groupOf(groups, value)?.name }));
  }

  /**
   * Saves a segmentation edited in place: its edits only (an OME-Zarr of
   * the edited chunks naming the original), or the whole volume (an
   * OME-Zarr written into a folder as a job: the original's chunks copied
   * a block at a time, the edited ones as edited).
   */
  private async saveEdited(session: Session, volume: CowVolume): Promise<void> {
    const whole = this.saveInPlace === "whole";
    const picker = window as unknown as FilePicker;
    if (whole && !picker.showDirectoryPicker) {
      this.ctx.ui.toast("Saving the whole volume writes a folder, which this browser cannot (Chrome and Edge can): save the edits only.", "error");
      return;
    }
    const name = `${fileName(session.layer)}${whole ? "" : "_edits"}.ome.zarr`;
    let folder: FileSystemDirectoryHandle | undefined;
    try {
      if (picker.showDirectoryPicker) folder = await picker.showDirectoryPicker({ id: "ngplatform-save", mode: "readwrite" });
    } catch (e) {
      if ((e as DOMException).name === "AbortError") return;
      throw e;
    }
    const original = volume.original;
    const description = whole ? `${session.layer}: ${original.layer} edited in ngplatform` : `${session.layer}: edits of ${original.layer} (${cleanAddress(original.store)}) made in ngplatform`;
    const labels = this.savedLabels(session);
    const before = session.unsaved;
    if (!whole) {
      this.saveProgress("Writing the edits…");
      try {
        const record = await this.record(session, { saved: "the edited chunks only", chunks: volume.chunkCount });
        const files = await editsZarr(volume, description, (done, total) => this.saveProgress(`Writing the edits: ${Math.round((100 * done) / total)}%`), labels, record);
        const where = await writeFolder(files, folder, name);
        this.markSaved(session, before, where);
        this.saved(`Saved the edits of ${session.layer} as ${where}: ${volume.chunkCount} chunks of 64³ over ${original.layer} (${withoutStep(original.store).store}).`);
      } catch (e) {
        this.saveFailed(`Could not save: ${(e as Error).message}`);
      }
      return;
    }
    const root = await folder!.getDirectoryHandle(name, { create: true });
    const where = `${folder!.name}/${name}`;
    this.saveProgress(`Writing the whole volume into ${where} (in Activity)…`);
    try {
      const n = await this.ctx.jobs.run(`Saving ${session.layer}`, async (job) => {
        const written: string[] = [];
        const attributes = recordAttributes(await this.record(session, { saved: "the whole volume", chunks_edited: volume.chunkCount, size: volume.size }));
        const n = await writeWhole(
          volume,
          (path, bytes) => {
            written.push(path);
            return writeFile(root, path, bytes);
          },
          {
            description,
            labels,
            attributes,
            progress: (done, total) => job.progress(done / total, `Block ${done} of ${total}`),
            cancelled: () => job.cancelled,
            gzip: (bytes) => this.saver.gzip(bytes),
          },
        );
        // Chunks all 0 are not written: remove what an earlier save left in their place.
        await pruneStore(root, written);
        return n;
      });
      this.markSaved(session, before, where);
      this.saved(`Saved ${session.layer} (the whole volume) as ${where}: ${n.toLocaleString()} chunks.${this.guessed(session.layer)}`);
    } catch (e) {
      this.saveFailed(`Could not save the whole volume: ${(e as Error).message}`);
    }
  }

  /** Asks for a saved edits folder (Save → Edits only) and opens it over its original. */
  pickEdits(): void {
    const input = el("input", { type: "file" }) as HTMLInputElement;
    input.webkitdirectory = true;
    input.addEventListener("change", () => {
      if (input.files?.length) void this.openEdits([...input.files]);
    });
    input.click();
  }

  /**
   * Opens saved edits (the files of an edits-only OME-Zarr folder, with
   * their paths) over their original again, as a segmentation edited in
   * place; says so if the original cannot be read.
   */
  async openEdits(files: File[]): Promise<boolean> {
    // Paths within the folder: "x_edits.ome.zarr/0/c/1/2/3" → "0/c/1/2/3".
    const byPath = new Map<string, Blob>();
    for (const f of files) byPath.set((f.webkitRelativePath || f.name).split("/").slice(f.webkitRelativePath ? 1 : 0).join("/"), f);
    const folder = files[0]?.webkitRelativePath.split("/")[0] || "the folder";
    try {
      const over = await readOverlap(byPath);
      if (over !== undefined) return await this.openOverlap(over, folder);
      const saved = await readEdits(byPath);
      const name = folder.replace(/(_edits)?\.ome\.zarr$/i, "") || `${saved.note.original.layer} (edited)`;
      // Its address was saved without what opens it: a layer showing it now has its sign-in.
      const { store } = saved.note.original;
      const shown = this.ctx.viewer.layers().map((l) => layerStore(this.ctx, l.name)).find((s) => s !== undefined && cleanAddress(s) === store);
      const volume = await this.overOriginal({ ...saved.note.original, store: shown ?? store }, name, saved.note.size);
      if (volume.type !== saved.note.type) throw new Error(`its original now holds ${volume.type} labels, the edits ${saved.note.type}`);
      for (const c of saved.chunks) volume.putChunk(volume.key(...c.at), c.data);
      const session = await Session.open(this.ctx, this.voxels, volume, name);
      for (const l of saved.labels) if (l.name || l.colour) session.labels.set(l.value, { name: l.name ?? "", colour: l.colour ?? session.colour(l.value) });
      await this.theirLabels(saved.note.original.layer, session);
      await this.chooseReference(session, readableImages(this.ctx).find((l) => l !== session.layer));
      session.from = `opened from ${folder}`;
      this.adopt(session);
      session.changed(volume.keys());
      session.applyColours([...session.labels.keys()]);
      session.refresh();
      this.ctx.log.info(`Opened ${folder}: ${saved.chunks.length} edited chunks over ${saved.note.original.layer} (${saved.note.original.store}).`);
      return true;
    } catch (e) {
      this.ctx.ui.toast(`Could not open ${folder}: ${(e as Error).message}`, "error");
      return false;
    }
  }

  /** Label volumes saved together, each opened as a layer again, over each other as they were. */
  private async openOverlap(saved: NonNullable<Awaited<ReturnType<typeof readOverlap>>>, folder: string): Promise<boolean> {
    let overlap: string | undefined;
    for (const { name, volume, labels } of saved) {
      const session = await Session.open(this.ctx, this.voxels, volume, name);
      overlap ??= session.id;
      session.overlap = overlap;
      for (const l of labels) if (l.name || l.colour) session.labels.set(l.value, { name: l.name ?? "", colour: l.colour ?? session.colour(l.value) });
      await this.chooseReference(session, readableImages(this.ctx).find((l) => l !== session.layer));
      session.from = `opened from ${folder}`;
      this.adopt(session);
      session.changed(volume.keys());
      session.applyColours([...session.labels.keys()]);
      session.refresh();
    }
    this.saveFormat = "zarr";
    this.ctx.log.info(`Opened ${folder}: ${saved.length} label volumes that overlap.`);
    this.changed();
    return true;
  }

  private saveProgress(text: string): void {
    const now = performance.now();
    const shown = this.saveStatus?.kind === "progress" ? this.saveStatus.text : undefined;
    this.saveStatus = { kind: "progress", text };
    // Drawn again at most every SAVE_PROGRESS_MS: each draw lists the segments, and with 100k of them,
    // drawn for every chunk, an OME-Zarr's save took three times as long.  (A new step, not a new percentage, at once.)
    if (text === shown) return;
    const percent = (t: string | undefined) => t?.replace(/\d+%$/, "%");
    if (percent(text) === percent(shown) && now - this.saveDrawn < SAVE_PROGRESS_MS) return;
    this.saveDrawn = now;
    this.changed();
  }

  /** When the save's progress was last drawn. */
  private saveDrawn = -Infinity;

  /** A save done: said in a toast and in Activity; the status line clears. */
  /** What a saved label image's voxel size is worth, when nobody has given its unit. */
  private guessed(layer: string): string {
    return this.ctx.viewer.hasUnit?.([layer]) === false || this.ctx.viewer.hasUnit?.() === false ? ` ${UNKNOWN_SIZE}` : "";
  }

  private saved(text: string): void {
    this.saveStatus = undefined;
    this.ctx.ui.toast(text);
    this.ctx.log.info(text);
    this.changed();
  }

  /**
   * A save failed: said in the panel's status line (its Save card opened),
   * in a toast (the tool bar and the command save with the panel hidden) and in
   * Activity.
   */
  private saveFailed(text: string): void {
    this.saveStatus = { kind: "error", text };
    this.ctx.ui.toast(text, "error");
    this.ctx.log.error(text);
    this.changed();
  }
}

/** The smallest box round both (either may be none). */
function boxRound(a: Box | undefined, b: Box | undefined): Box | undefined {
  if (a === undefined || b === undefined) return a ?? b;
  return { lo: a.lo.map((v, k) => Math.min(v, b.lo[k])) as Vec3, hi: a.hi.map((v, k) => Math.max(v, b.hi[k])) as Vec3 };
}

interface Brushing {
  session: Session;
  stroke: Stroke;
  q: number[];
  paint: Paint;
  /** The image range it is limited to. */
  range: [number, number] | undefined;
  disc: boolean;
  /** Superpixels rather than its own shape; and the last painted. */
  patch: boolean;
  painted?: Mask;
}

/**
 * Files by path written into `name` in a folder (what an earlier save left
 * there removed), or (no folder) downloaded as `name`.zip; resolves where.
 */
async function writeFolder(files: Map<string, Uint8Array>, folder: FileSystemDirectoryHandle | undefined, name: string): Promise<string> {
  if (folder) {
    await writeStore(await folder.getDirectoryHandle(name, { create: true }), files);
    return `${folder.name}/${name}`;
  }
  downloadBlob(zipFiles(new Map([...files].map(([p, b]) => [`${name}/${p}`, b]))), `${name}.zip`);
  return `${name}.zip`;
}

/** The voxel axis a normal is closest to. */
function dominant(n: Vec3): number {
  const a = n.map(Math.abs);
  return a.indexOf(Math.max(...a));
}

/** The first value of a block that is not a label a volume holding up to `max` takes; NaN (outside the image) is none. */
export function badLabel(data: ArrayLike<number>, max: number): number | undefined {
  for (let j = 0; j < data.length; ++j) {
    const v = data[j];
    if (v !== v) continue;
    if (v < 0 || v > max || v !== Math.floor(v)) return v;
  }
  return undefined;
}

/** The label type that holds a stored type's values: 8 and 16 bits as they are, anything else in 32. */
export function labelTypeOf(stored: string): LabelType {
  return /^u?int8$/.test(stored) ? "uint8" : /^u?int16$/.test(stored) ? "uint16" : "uint32";
}

export function fmtBytes(n: number): string {
  return n >= 2 ** 30 ? `${fmt(n / 2 ** 30, 3)} GB` : n >= 2 ** 20 ? `${fmt(n / 2 ** 20, 3)} MB` : `${Math.round(n / 1024)} KB`;
}

export type { ImageLevel, Reference };

/** `p`, or an AbortError as soon as `signal` aborts (the work behind `p` may finish later, unheeded). */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}
