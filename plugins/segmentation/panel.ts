/**
 * The Segmentation panel.  With no label volume it asks what the person
 * wants to do (the whole organ, a structure, painting) and starts it on an
 * image; then it shows whether what is painted is saved, that job's part
 * (the tool bar over the views, ./toolbar.ts, has its tools), and the
 * segments.  The rest (the grid and files, tidying, the image's values,
 * copies kept in this browser) is in closed cards.
 *
 * The panel is drawn once: its cards and status line stay, and each part's
 * body is drawn again only when what it shows changes (a `region()` keyed
 * by it), so a change to the segments does not redraw the tool's settings.
 */
import type { Disposer, PlatformContext } from "@ngplatform/sdk";
import { button, card, checkbox, downloadBlob, el, emptyState, field, icon, info, numberInput, region, safeFileName, select, statusLine } from "@ngplatform/sdk/dom";
import { incomplete } from "@ngplatform/sdk/pieces";
import { makeRecord, saveRecord } from "@ngplatform/sdk/record";
import { voxelEdges, voxelVolume } from "../annotations/geometry.js";
import { fmt, physical } from "../annotations/ui.js";
import { layerStore, readableImages, type Voxels } from "../annotations/voxels.js";
import { type Editor, fmtBytes, type ImageLevel, labelTypeOf, MAX_COPY, MAX_NIFTI, type SaveFormat } from "./editor.js";
import { REACHES, readTaught, taughtFile } from "./classifier.js";
import { CowVolume } from "./cow_volume.js";
import { icon as drawnIcon, iconButton } from "./icons.js";
import { age, type KeptInfo, keptBytes } from "./keep.js";
import { LABEL_MAX, type LabelType } from "./label_volume.js";
import { MOBILE_SAM, MODEL_BYTES, ORT_VERSION, type Provider, type SamModel } from "./sam_model.js";
import { BOXES, LEAST_BOXES } from "./organ_flow.js";
import { AGREEMENT } from "./organ_mask.js";
import { modelProblem } from "./model_files.js";
import { MEDSAM2, type MedSam2Model, medsam2Base } from "./medsam2_model.js";
import { niftiBytes } from "./save.js";
import { groupOf, grouped } from "./segment_groups.js";
import { type SegmentRow, segmentName } from "./segments.js";
import { MESH_FORMATS, type MeshFormat, SMOOTHING } from "./segment_surface.js";
import type { Session } from "./session.js";
import { edges } from "./toolbar.js";
import { brushes, type Job, JOBS, PAINT_TOOLS, type Tool, wayName, WAYS } from "./tools.js";
import { SAMMED3D, type SamMed3dModel, sammed3dBase } from "./sammed3d_model.js";

/** Past this many items (rows and group heads) the segment list draws only those in view. */
export const VIRTUAL_MIN = 200;
/** Each item's height in a list drawn in view only (style.ts gives it), the list's at most, and the rows drawn past each end. */
const ROW_HEIGHT = 27;
const LIST_HEIGHT = 320;
const OVERSCAN = 8;

const ORGAN_INFO = `A 3-D mask of everything that is not background, from ${MOBILE_SAM.name} (${MOBILE_SAM.licence}, ${(MODEL_BYTES / 1e6).toFixed(1)} MB, downloaded on first use and kept in this browser), run in this page. It looks at 24 sections in each of the three directions of a coarse level and puts their masks together. The mask is worked out at about 1/200 of the image's length whatever the label volume's level: a finer level gives a smoother edge, not a more exact one. It takes tissue to be brighter than what surrounds it.`;

const MASK_INFO = `Shows an image only inside a segment, as Freeview does: in the sections, and in renders made in this browser. The rest is hidden, not deleted: untick it to see the whole image again. The image keeps its name, colours and render settings, and the mask follows later edits of the segment. It can be any image that lies in the same place, not only the one drawn on.`;

const MAP_INFO = "An image of how likely each voxel is to be this segment, from 0 to 1 (or any other scale): from Compare labels, a network or an atlas. It stays with the segment: it moves when the labels are moved, is remembered in the link, and is saved with them as OME-Zarr. It can set the segment's border, and set it again elsewhere.";

const CLASSIFY_INFO = "Paint a little of each thing with a segment of its own, and a little of what is around them with another. A classifier (a random forest) learns what each looks like: how bright, how steep, how grainy, at several sizes. Its answer shows over the sections in view: paint more where it is wrong. The result is a new segmentation; your examples stay as they are.";

const SURFACE_INFO = "The active segment as a closed surface of triangles: a layer of its own in the 3-D view, or a file for 3D Slicer, Blender, MeshLab or a 3-D printer. It holds the same volume as the segment's voxels, however much it is smoothed, and no point is moved by more than about half a voxel. It does not follow later edits: make it again.";

/** A volume in the unit that suits its size: cm³ from 1 cm³ up. */
export const volumeText = (mm3: number): string => (mm3 >= 1000 ? `${fmt(mm3 / 1000)} cm³` : physical(mm3, 3));

const plural = (n: number, of: string) => `${n.toLocaleString()} ${of}${n === 1 ? "" : "s"}`;

/** A hash of the segment rows (value, name, colour, voxels, shown, locked): the list is drawn again when it changes. */
export function rowsHash(rows: { value: number; name: string; colour: string; voxels: number; visible: boolean; locked?: boolean }[]): number {
  let h = 0x811c9dc5;
  const mix = (n: number) => (h = Math.imul(h ^ n, 0x01000193) >>> 0);
  for (const r of rows) {
    mix(r.value);
    mix(r.voxels);
    mix((r.visible ? 1 : 0) + (r.locked ? 2 : 0));
    for (let i = 0; i < r.name.length; ++i) mix(r.name.charCodeAt(i));
    for (let i = 0; i < r.colour.length; ++i) mix(r.colour.charCodeAt(i));
  }
  return h;
}

const IN_PLACE_INFO =
  "Edited in place, the segmentation is read at its finest level as it is shown or drawn on, a chunk of 64³ voxels at a time; a chunk is copied when you first change it, and only changed chunks are kept (in this page up to 512 MB, then in this browser's storage). The original is hidden and never written. Save writes the edits alone (an OME-Zarr that names the original) or the whole volume.";

export class Panel {
  // The New form's choices.
  private newLayer = "";
  private newLevel = 0;
  private newType: LabelType = "uint8";
  private newName = "";
  /** A segmentation's new layer starts as a copy of its labels, edits it in place, or starts empty. */
  private newStart: "copy" | "inPlace" | "empty" = "copy";
  private showForm = false;
  /** A layer being made (a copy can take a while): Create stays off until it is. */
  private creating = false;
  /** A segment row is being dragged (onto a group): the list waits to be redrawn. */
  private dragging = false;
  private levels: { store: string; levels: ImageLevel[] } | undefined;
  /** The image a job starts on (undefined: the editor's own choice), and the segmentation to correct. */
  private startOn: string | undefined;
  private startSelected: string | undefined;
  private correct: string | undefined;

  constructor(
    private readonly ctx: PlatformContext,
    private readonly editor: Editor,
    private readonly voxels: Voxels,
  ) {}

  render(host: HTMLElement): Disposer {
    void this.editor.refreshKept();
    const e = this.editor;
    const status = statusLine();
    const start = region(() => this.start());
    const head = region(() => (e.current ? this.head(e.current) : []), { class: "sg-head" });
    const saveBody = region(() => (e.current ? this.saveRow(e.current) : []));
    const workBody = region(() => (e.current ? this.work(e.current) : []));
    const newBody = region(() => this.newForm());
    const maskBody = region(() => this.mask());
    const mapBody = region(() => (e.current ? this.map(e.current) : []));
    const surfaceBody = region(() => (e.current ? this.surface(e.current) : []));
    const classifyBody = region(() => (e.current ? this.classify(e.current) : []));
    const segmentsBody = region(() => (e.current ? this.segmentList(e.current) : []));
    const tidyBody = region(() => (e.current ? this.tidy(e.current) : []));
    const valuesBody = region(() => (e.current ? this.intensity(e.current) : []));
    const keptBody = region(() => this.keptList());
    const newCard = card("segmentation.other", "Choose the grid, or open a file", {}, newBody);
    const segmentsCard = card("segmentation.segments", "Segments", { open: true, badge: " " }, segmentsBody);
    const maskCard = card("segmentation.mask", "Use as a mask", { open: true, badge: " ", info: MASK_INFO }, maskBody);
    const surfaceCard = card("segmentation.surface", "3-D surface", { info: SURFACE_INFO }, surfaceBody);
    const classifyCard = card("segmentation.classify", "Classify the rest", { info: CLASSIFY_INFO }, classifyBody);
    const mapCard = card("segmentation.map", "Probability map", { info: MAP_INFO }, mapBody);
    const tidyCard = card("segmentation.tidy", "Tidy up", {}, tidyBody);
    const valuesCard = card("segmentation.values", "Image values", { info: "Limits what is painted to a range of the image's values." }, valuesBody);
    const keptCard = card("segmentation.kept", "Kept in this browser", { badge: " ", info: "Copies of label volumes as drawn, kept by this browser so a reload or a closed tab does not lose them. They are not saved files: save a volume to keep it." }, keptBody);
    host.append(el("div", { class: "sg" }, head, status, saveBody, start, newCard, workBody, segmentsCard, classifyCard, surfaceCard, mapCard, maskCard, tidyCard, valuesCard, keptCard));
    const badge = (c: HTMLElement, text: string) => (c.querySelector(".card-badge")!.textContent = text);

    const draw = () => {
      const s = e.current;
      const { images, segmentations } = this.choices();
      start.hidden = s !== undefined && !this.showForm;
      if (!start.hidden) start.update([images, segmentations, this.startOn, this.correct, e.defaultImage(), e.starting, s?.fileName, e.sam.kept > 0]);
      newCard.hidden = start.hidden;
      if (!newCard.hidden) newBody.update(this.newKey());
      head.update(s && [s.fileName, s.layer, e.inScene().map((x) => [x.fileName, x.layer]), e.editing, s.volume.size, s.volume.type, s.volume instanceof CowVolume ? s.volume.original.layer : ""]);
      const masked = e.masks.list();
      maskCard.hidden = masked.length === 0 && (s === undefined || s.volume.chunkCount === 0 || images.length === 0);
      badge(maskCard, masked.length ? String(masked.length) : "");
      if (!maskCard.hidden) maskBody.update([s?.fileName, s?.layer, e.value, s?.labels.get(e.value)?.name, s && [s.counts.size, (s.counts.get(e.value) ?? 0) > 0], images, this.maskAll, e.masks.status, masked]);
      for (const c of [saveBody, workBody, segmentsCard, valuesCard]) c.hidden = s === undefined;
      tidyCard.hidden = s === undefined || s.volume.chunkCount === 0;
      mapCard.hidden = s === undefined;
      classifyCard.hidden = s === undefined || s.volume instanceof CowVolume;
      surfaceCard.hidden = tidyCard.hidden && !(s?.volume instanceof CowVolume);
      if (s !== undefined) {
        const rows = e.rows();
        badge(segmentsCard, String(rows.length));
        const v = s.volume;
        saveBody.update([s.fileName, v instanceof CowVolume, e.saveInPlace, e.saveFormat, e.saveReport, e.onDicom(s), e.saveCrop, niftiBytes(v) > MAX_NIFTI, v.chunkCount, s.unsaved, s.keptHere, s.savedTo, s.savedTo && Math.floor(Date.now() / 60_000), s.from, e.saveStatus?.kind]);
        workBody.update(this.workKey(s, rows.find((r) => r.value === e.value)));
        // A hash of the rows, not the rows: with 100k segments their text alone is megabytes.
        segmentsBody.update([s.fileName, rowsHash(rows), rows.length, e.value, e.groups(s), s.volume.type, e.overlaps(s)]);
        mapBody.update([s.fileName, e.value, s.labels.get(e.value)?.name, e.maps.of(s, e.value), e.maps.images(), e.maps.border, e.maps.status]);
        const c = e.classifier;
        classifyBody.update([s.fileName, c.live === s, c.reach, c.flat, c.maps, c.background(s), c.status, c.far, c.opened, c.running !== undefined, c.why(s), c.taught !== undefined && c.taught.of === s.id && c.taught.counts, c.labels(s).map((v) => [v, s.labels.get(v)?.name])]);
        const { smooth, format, busy, said } = e.surfaces;
        surfaceBody.update([s.fileName, e.value, s.labels.get(e.value)?.name, e.surfaces.state(s, e.value), smooth, format, busy, said]);
        tidyBody.update([s.fileName, e.value, e.morphAmount, e.morphScope, e.smallPiece]);
        valuesBody.update([s.fileName, s.reference?.layer, s.reference?.level, readableImages(this.ctx), e.limit, e.low, e.high]);
      }
      keptCard.hidden = e.keptHere.length === 0;
      badge(keptCard, e.keptHere.length ? fmtBytes(e.keptHere.reduce((n, k) => n + keptBytes(k), 0)) : "");
      keptBody.update([e.keptHere.map((k) => [k.id, k.name, k.time, k.chunks]), e.storage, Math.floor(Date.now() / 60_000)]);
      // Progress and errors only: a save under way, or why the last one failed.
      const report = e.saveStatus;
      if (report === undefined) status.clear();
      else if (report.kind === "progress") status.progress(report.text);
      else status.error(report.text, { label: "Save again", run: () => void e.save() });
    };
    let queued = false;
    // Drawn at most once a frame, and not while a field in it is being typed in.
    const update = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        const active = document.activeElement as HTMLInputElement | null;
        if (active?.tagName === "INPUT" && active.type === "text" && host.contains(active)) {
          active.addEventListener("blur", () => update(), { once: true });
          return;
        }
        // Not while a segment is dragged onto a group: the row dragged must stay.
        if (this.dragging) {
          document.addEventListener("dragend", () => update(), { once: true });
          return;
        }
        draw();
      });
    };
    draw();
    const off = this.editor.onChanged(update);
    return () => off();
  }

  private head(session: Session): Node[] {
    const e = this.editor;
    const volume = session.volume;
    const edges = voxelEdges(session.placement()?.voxelToMm ?? volume.voxelToRas);
    const editing = e.editing;
    return [
      el(
        "div",
        { class: "row" },
        e.inScene().length > 1
          ? select(e.inScene().map((s) => [s.fileName, s.layer]), session.fileName, (v) => {
              const s = e.inScene().find((x) => x.fileName === v);
              if (s) e.setCurrent(s);
            }, "Label volume")
          : el("strong", {}, session.layer),
        el("span", { class: "spacer" }),
        button(editing ? "Done" : "Edit", () => e.setEditing(!editing), editing ? "Stop editing: hide the tool bar, the views are as usual" : "Go on editing: show the tool bar over the views"),
        button("New…", () => {
          this.showForm = !this.showForm;
          e.changed();
        }, "Start another one beside it"),
        button("Close", () => void e.close(session), "Remove it from the scene"),
      ),
      el("span", { class: "readout", title: `Labels are ${volume.type}: up to ${LABEL_MAX[volume.type].toLocaleString()} segments` }, `${volume.size.join(" × ")} voxels of ${edges.map((x) => physical(x)).join(" × ")}${volume instanceof CowVolume ? ` · ${volume.original.layer} edited in place` : ""}`),
    ];
  }

  // --------------------------------------------------------------- start

  /** What do you want to do: each choice starts at once, on the image named. */
  private start(): HTMLElement {
    const e = this.editor;
    const { images, segmentations } = this.choices();
    const cancel = e.current
      ? button("Cancel", () => {
          this.showForm = false;
          e.changed();
        })
      : null;
    if (images.length === 0 && segmentations.length === 0) {
      return el("div", { class: "stack" }, emptyState("Open an image first: then find an organ in it, pick out a structure, or paint.", { label: "Open data…", run: () => void this.ctx.commands.invoke("dataset.add") }), cancel);
    }
    // Picked here, it stays until another layer is selected.
    if (this.startOn !== undefined && this.ctx.workspace.selectedLayer() !== this.startSelected) this.startOn = undefined;
    const chosen = this.startOn !== undefined && images.includes(this.startOn) ? this.startOn : undefined;
    const usual = e.defaultImage();
    const image = chosen ?? (usual !== undefined && images.includes(usual) ? usual : images[0]);
    const go = (job: Job, layer: string) => {
      this.showForm = false;
      void e.start(job, layer);
    };
    const choice = (name: string, title: string, hint: string, run: () => void) => {
      const b = el("button", { type: "button", class: "sg-choice", onclick: run }, drawnIcon(name), el("span", {}, el("span", { class: "sg-choice-title" }, title), el("span", { class: "hint" }, hint)));
      b.disabled = e.starting;
      return b;
    };
    const selected = this.ctx.workspace.selectedLayer();
    const correct = this.correct !== undefined && segmentations.includes(this.correct) ? this.correct : (segmentations.find((s) => s === selected) ?? segmentations[0]);
    return el(
      "div",
      { class: "stack" },
      el("div", { class: "row" }, el("span", { class: "sg-ask" }, "What do you want to do?"), el("span", { class: "spacer" }), e.starting ? el("span", { class: "muted", role: "status" }, "Starting…") : null, cancel),
      images.length > 0
        ? field("In", select(images.map((n) => [n, n]), image, (v) => {
            this.startOn = v;
            this.startSelected = this.ctx.workspace.selectedLayer();
            e.changed();
          }, "Image"))
        : null,
      image === undefined
        ? null
        : el(
            "div",
            { class: "sg-choices" },
            ...JOBS.map((j) => choice(j.id === "organ" ? "organ" : j.id === "structure" ? "quick" : "brush", j.title, `${j.hint}.${j.id === "organ" && e.sam.kept === 0 ? ` The first time, its model (${Math.round(MODEL_BYTES / 1e6)} MB) is downloaded.` : ""}`, () => go(j.id, image))),
          ),
      correct === undefined
        ? null
        : el(
            "div",
            { class: "sg-choices" },
            choice("erase", segmentations.length > 1 ? "Correct labels" : `Correct ${correct}`, "Paint on a copy of its labels; the original is not changed.", () => go("paint", correct)),
            segmentations.length > 1
              ? select(segmentations.map((n) => [n, n]), correct, (v) => {
                  this.correct = v;
                  e.changed();
                }, "Labels to correct")
              : null,
          ),
    );
  }

  // ----------------------------------------------------------------- new

  /** The layers a new segmentation layer can be made on (not those edited already). */
  private choices(): { images: string[]; segmentations: string[] } {
    const open = new Set(this.editor.inScene().map((s) => s.layer));
    return {
      images: readableImages(this.ctx).filter((n) => !open.has(n)),
      segmentations: readableImages(this.ctx, ["segmentation"]).filter((n) => !open.has(n)),
    };
  }

  /** What the New form shows depends on. */
  private newKey(): unknown {
    const { images, segmentations } = this.choices();
    return [images, segmentations, this.newLayer, this.newLevel, this.newType, this.newStart, this.levels?.store, this.levels?.levels.length, this.creating, this.editor.current !== undefined];
  }

  private newForm(): HTMLElement {
    const e = this.editor;
    const { images, segmentations } = this.choices();
    const layers = [...images, ...segmentations];
    if (!layers.includes(this.newLayer)) {
      this.newLayer = layers[0] ?? "";
      this.newLevel = 0;
    }
    const isSegmentation = segmentations.includes(this.newLayer);
    const store = this.newLayer ? layerStore(this.ctx, this.newLayer) : undefined;
    if (store !== undefined && this.levels?.store !== store) {
      this.levels = { store, levels: [] };
      void this.voxels.levels(store).then(
        (l) => {
          this.levels = { store, levels: l };
          e.changed();
        },
        () => {},
      );
    }
    const levels = this.levels?.store === store ? (this.levels?.levels ?? []) : [];
    const voxelsAt = (l: ImageLevel | undefined) => (l ? l.size[0] * l.size[1] * l.size[2] : 0);
    // Too large to copy: edited in place instead.
    const tooLarge = isSegmentation && this.newStart === "copy" && voxelsAt(levels[this.newLevel]) > MAX_COPY;
    const inPlace = isSegmentation && (this.newStart === "inPlace" || tooLarge);
    const copy = isSegmentation && this.newStart === "copy" && !tooLarge;
    const type = (copy || inPlace) && levels[inPlace ? 0 : this.newLevel] ? labelTypeOf(levels[inPlace ? 0 : this.newLevel].type) : this.newType;
    const known = this.ctx.viewer.hasUnit?.([this.newLayer]) ?? true;
    const voxelText = (l: ImageLevel) => (known ? `, ${physical(l.voxelSize)}` : "");
    const levelLabel = (l: ImageLevel, i: number) => {
      const n = l.size[0] * l.size[1] * l.size[2];
      const bytes = n * (type === "uint8" ? 1 : type === "uint16" ? 2 : 4);
      return `${i}: ${l.size.join(" × ")}${voxelText(l)} (${isSegmentation && this.newStart === "copy" ? (n > MAX_COPY ? "too large to copy: edited in place" : `${fmtBytes(bytes)} at most`) : `${fmtBytes(bytes)} if all painted`})`;
    };
    const defaultName = copy || inPlace ? `${this.newLayer} (edited)` : "Segmentation";
    const name = el("input", { class: "text-input", type: "text", value: this.newName, placeholder: defaultName, "aria-label": "Name" }) as HTMLInputElement;
    name.addEventListener("change", () => (this.newName = name.value.trim()));
    const create = button(inPlace ? "Edit in place" : copy ? "Copy and edit" : "Create", () => {
      if (this.creating) return;
      this.creating = true;
      create.disabled = true;
      void e
        .create({ layer: this.newLayer, level: inPlace ? 0 : this.newLevel, type: this.newType, name: this.newName || defaultName, copy, inPlace })
        .then(
          (made) => {
            if (made) {
              this.showForm = false;
              this.newName = "";
            }
          },
          (err) => this.ctx.ui.toast(`Could not make the layer: ${(err as Error).message}`, "error"),
        )
        .finally(() => {
          this.creating = false;
          e.changed();
        });
    }, inPlace ? "Edit this segmentation at its finest level without copying it" : copy ? "A copy of this segmentation's labels at this level, to edit (the original is hidden and not changed)" : "An empty label volume on this layer's grid", "btn primary small");
    create.disabled = this.creating || !this.newLayer || levels.length === 0;
    const opens = [
      button("Open NIfTI…", () => e.pickNifti(), "Edit a label image from this computer (.nii, .nii.gz)"),
      button("Open saved…", () => e.pickEdits(), "An OME-Zarr folder saved here: segments that overlap, or edits of a segmentation (Save → Edits only), opened over the original again"),
    ];
    if (layers.length === 0) return el("div", { class: "row" }, ...opens);
    return el(
      "div",
      { class: "stack" },
      el(
        "div",
        { class: "grid-2" },
        field("On the grid of", select(layers.map((n) => [n, segmentations.includes(n) ? `${n} (segmentation)` : n]), this.newLayer, (v) => {
          this.newLayer = v;
          this.newLevel = 0;
          e.changed();
        }, "Layer")),
        field("Name", name),
        inPlace && !tooLarge
          ? field("Level", el("span", { class: "readout" }, levels[0] ? `0: ${levels[0].size.join(" × ")}${voxelText(levels[0])} (the finest)` : "…"))
          : field("Level", select(levels.map((l, i) => [String(i), levelLabel(l, i)]), String(this.newLevel), (v) => {
              this.newLevel = Number(v);
              e.changed();
            }, "Level")),
        isSegmentation
          ? field("Start", select([["copy", "A copy of its labels"], ["inPlace", "Edit it in place (nothing copied)"], ["empty", "Empty"]], this.newStart, (v) => {
              this.newStart = v as "copy" | "inPlace" | "empty";
              e.changed();
            }, "Start"), { info: IN_PLACE_INFO })
          : null,
        copy || inPlace
          ? null
          : field("Labels", select([["uint8", "8-bit (to 255)"], ["uint16", "16-bit (to 65,535)"], ["uint32", "32-bit"]], this.newType, (v) => {
              this.newType = v as LabelType;
              e.changed();
            }, "Type")),
      ),
      tooLarge ? el("p", { class: "hint" }, `Level ${this.newLevel} is too large to copy (${levels[this.newLevel].size.join(" × ")} voxels): edited in place at the finest level.`) : null,
      el("div", { class: "row" }, create, ...opens),
    );
  }

  // -------------------------------------------------------- use as a mask

  /** Whether every segment is the mask (else the active one). */
  private maskAll = false;

  /** Use as a mask: each image, ticked when it is shown only inside the segment. */
  private mask(): HTMLElement {
    const e = this.editor;
    const s = e.current;
    const nameOf = (value: number) => (value === 0 ? "every segment" : `segment ${value}`);
    const masked = e.masks.list();
    const own = s?.labels.get(e.value)?.name;
    const value = this.maskAll ? 0 : e.value;
    const some = s !== undefined && (this.maskAll ? s.counts.size > 0 : (s.counts.get(e.value) ?? 0) > 0);
    const names = [...new Set([...(s === undefined ? [] : this.choices().images), ...masked.map((m) => m.layer)])];
    const rows = names.map((name) => {
      const m = masked.find((x) => x.layer === name);
      const other = m !== undefined && (m.value !== value || m.labels !== s?.layer);
      return el(
        "div",
        { class: "row" },
        checkbox(name, m !== undefined, (on) => void (on ? e.maskImage(name, value) : e.masks.remove(name)), { disabled: e.masks.status !== undefined || (m === undefined && !some) }),
        el("span", { class: "spacer" }),
        // Masked by another segment than the one chosen now: which.
        other ? el("span", { class: "muted" }, `inside ${nameOf(m.value)}${m.labels === undefined || m.labels === s?.layer ? "" : ` of ${m.labels}`}`) : null,
      );
    });
    return el(
      "div",
      { class: "stack" },
      s === undefined
        ? null
        : field("Show only what is inside", select([["one", own ? `${own} (segment ${e.value})` : `Segment ${e.value}`], ["all", "Any segment"]], this.maskAll ? "all" : "one", (v) => {
            this.maskAll = v === "all";
            e.changed();
          }, "Inside")),
      el("div", {}, ...rows),
      e.masks.status !== undefined ? el("span", { class: "muted", role: "status" }, e.masks.status) : some || s === undefined ? null : el("p", { class: "hint" }, `Nothing is painted with segment ${e.value} yet.`),
    );
  }

  // ---------------------------------------------------------------- kept

  /** The copies kept in this browser and not open: each with its size and age, to open again or remove. */
  private keptList(): HTMLElement {
    const e = this.editor;
    const remove = async (k: KeptInfo) => {
      if (!(await this.ctx.ui.confirm(`Remove the copy of “${k.name}” kept in this browser (${fmtBytes(keptBytes(k))})? What is not saved in it is lost.`))) return;
      await e.discardKept(k.id);
    };
    const removeAll = async () => {
      const total = e.keptHere.reduce((n, k) => n + keptBytes(k), 0);
      if (!(await this.ctx.ui.confirm(`Remove all ${e.keptHere.length} copies kept in this browser (${fmtBytes(total)})? What is not saved in them is lost.`))) return;
      for (const k of e.keptHere) await e.discardKept(k.id);
    };
    const { usage, quota, persisted } = e.storage;
    return el(
      "div",
      { class: "stack" },
      el(
        "div",
        { class: "list sg-kept" },
        ...e.keptHere.map((k) =>
          el(
            "div",
            { class: "row sg-kept-row" },
            el("div", { class: "sg-kept-name" }, el("span", {}, k.name), el("span", { class: "readout" }, `${k.size.join(" × ")}${k.original ? `, edits of ${k.original.layer}` : ""} · ${fmtBytes(keptBytes(k))} · ${age(k.time)}`)),
            button("Open", () => void e.reopen(k).then(() => e.refreshKept(), (err) => this.ctx.ui.toast(`Could not open it: ${(err as Error).message}`, "error")), "Open it again as a new layer"),
            button("Remove…", () => void remove(k), "Remove it from this browser"),
          ),
        ),
      ),
      el(
        "div",
        { class: "row" },
        usage !== undefined && quota !== undefined ? el("span", { class: "readout" }, `This site uses ${fmtBytes(usage)} of ${fmtBytes(quota)}${persisted === false ? "; may be cleared when space is short" : ""}`) : null,
        el("span", { class: "spacer" }),
        e.keptHere.length > 1 ? button("Remove all…", () => void removeAll(), "Remove every copy kept in this browser") : null,
      ),
    );
  }

  // --------------------------------------------------------------- save

  /** Whether what is painted is saved, and where; the format, and Save. */
  private saveRow(session: Session): HTMLElement {
    const e = this.editor;
    const volume = session.volume;
    const inPlace = volume instanceof CowVolume;
    const n = session.unsaved;
    const to = session.savedTo;
    const here = session.keptHere ? "kept in this browser" : "this browser could not keep a copy";
    const text =
      to !== undefined
        ? n === 0
          ? `Saved as ${to.name}, ${age(to.time)}`
          : `${plural(n, "change")} since it was saved as ${to.name}; ${here}`
        : volume.chunkCount === 0
          ? "Nothing painted yet"
          : session.from !== undefined
            ? n === 0
              ? `${session.from[0].toUpperCase()}${session.from.slice(1)}; not changed since`
              : `${plural(n, "change")} since it was ${session.from}; ${here}`
            : `Not saved to a file yet; ${here}`;
    const pending = volume.chunkCount > 0 && (to === undefined || n > 0);
    const big = !inPlace && niftiBytes(volume) > MAX_NIFTI;
    const format = e.formatFor(session);
    const dicom = format === "dicom" || format === "outlines";
    const how = inPlace
      ? select([["edits", "Edits only (OME-Zarr)"], ["whole", "The whole volume (OME-Zarr)"]], e.saveInPlace, (v) => {
          e.saveInPlace = v as "edits" | "whole";
          e.changed();
        }, "Save as")
      : select([["nii.gz", "NIfTI (.nii.gz)"], ["zarr", "OME-Zarr folder"], ...(e.onDicom(session) ? ([["dicom", "DICOM segmentation (.dcm)"], ["outlines", "DICOM outlines (RT structure set)"]] as [string, string][]) : [])], format, (v) => {
          e.saveFormat = v as SaveFormat;
          e.changed();
        }, "Save as");
    const save = button("Save…", () => void e.save(), "Save to this computer", pending ? "btn primary small" : "btn outline small");
    save.disabled = e.saveStatus?.kind === "progress";
    return el(
      "div",
      { class: "sg-saving" },
      el("div", { class: "row" }, el("span", { class: `sg-saved${pending ? " sg-pending" : ""}`, role: "status" }, text)),
      volume.chunkCount === 0
        ? null
        : el(
            "div",
            { class: "row sg-save" },
            how,
            save,
            inPlace ? info(`Edits only: the edited chunks, in an OME-Zarr that names ${volume.original.layer}; Open saved… puts them back over it. The whole volume: every chunk, into a folder, as a job in Activity (edits made while it runs may or may not be in it).`, "About saving") : null,
          ),
      !inPlace && format === "dicom" && volume.chunkCount > 0
        ? checkbox("With a report of the measures", e.saveReport, (v) => {
            e.saveReport = v;
            e.changed();
          }, { info: "A second DICOM file: each segment's volume, and the mean, spread, smallest and largest of the scan's values in it." })
        : null,
      // (A DICOM file leaves out the empty slices itself, and lies on the scan's own.)
      inPlace || volume.chunkCount === 0 || dicom
        ? null
        : checkbox("Only the painted box", e.saveCrop, (v) => {
            e.saveCrop = v;
            e.changed();
          }, { info: "Saves the smallest box that holds everything painted, in its place, instead of the whole grid." }),
      big && format === "nii.gz" && !e.saveCrop && volume.chunkCount > 0 ? el("p", { class: "hint error" }, "Too large for one NIfTI: tick Only the painted box, or save as OME-Zarr.") : null,
    );
  }

  // ------------------------------------------------------------ segments

  /** So many voxels as a volume; as voxels while the image they are on has no unit. */
  private volume(voxels: number, voxelMm3: number): string {
    return (this.ctx.viewer.hasUnit?.() ?? true) ? volumeText(voxels * voxelMm3) : plural(voxels, "voxel");
  }

  private segmentList(session: Session): HTMLElement {
    const e = this.editor;
    const voxelMm3 = voxelVolume(session.placement()?.voxelToMm ?? session.volume.voxelToRas);
    const rows = e.rows();
    const vg = e.groups(session);
    const table = el("div", { class: "sg-segments", role: "list" });
    /** A segment dragged onto a group's head joins it ("No group": leaves its group). */
    const dropTarget = (target: HTMLElement, id: string | undefined) => {
      target.addEventListener("dragover", (ev) => {
        if (!ev.dataTransfer?.types.includes("application/x-ngp-segment")) return;
        ev.preventDefault();
        target.classList.add("sg-drop");
      });
      target.addEventListener("dragleave", () => target.classList.remove("sg-drop"));
      target.addEventListener("drop", (ev) => {
        target.classList.remove("sg-drop");
        const value = Number(ev.dataTransfer?.getData("application/x-ngp-segment"));
        if (!(value > 0)) return;
        ev.preventDefault();
        e.assignGroup([value], id);
      });
    };
    const head = (group: (typeof vg.groups)[number] | undefined, count: number, shown: number) => {
      if (group === undefined) {
        const h = el("div", { class: "sg-group-head sg-ungrouped", role: "listitem", title: "Segments in no group: drag one here to take it out of its group" }, el("span", { class: "sg-caret" }), el("span", { class: "sg-name faint" }, "No group"), el("span", { class: "sg-count" }, String(count)));
        dropTarget(h, undefined);
        return h;
      }
      const colour = el("input", { type: "color", class: "colour-input", value: group.colour, title: "The group's colour: given to every segment in it", "aria-label": `Colour of group ${group.name}` }) as HTMLInputElement;
      colour.addEventListener("change", () => e.recolourGroup(group.id, colour.value));
      const name = el("input", { class: "text-input sg-name", type: "text", value: group.name, "aria-label": `Name of group ${group.name}` }) as HTMLInputElement;
      name.addEventListener("change", () => e.renameGroup(group.id, name.value));
      name.addEventListener("keydown", (k) => {
        if (k.key === "Enter") name.blur();
      });
      const visible = shown > 0;
      const eye = iconButton(visible ? "eye" : "eyeOff", visible ? "Hide the group" : "Show the group", () => e.showGroup(group.id, !visible), visible);
      eye.disabled = count === 0;
      const h = el(
        "div",
        { class: "sg-group-head", role: "listitem", "data-group": group.id, title: "A group of segments: drag segments here to add them" },
        el("button", { type: "button", class: "sg-caret", title: group.collapsed ? "Show its segments" : "Fold its segments away", "aria-expanded": String(!group.collapsed), onclick: () => e.foldGroup(group.id, !group.collapsed) }, icon(group.collapsed ? "chevron-right" : "chevron-down")),
        eye,
        colour,
        name,
        el("span", { class: "sg-count", title: `${count} segment${count === 1 ? "" : "s"}` }, String(count)),
        el("span", { class: "sg-actions" }, iconButton("trash", "Delete the group (its segments stay, in no group)", () => e.deleteGroup(group.id))),
      );
      dropTarget(h, group.id);
      return h;
    };
    const segmentRow = (r: (typeof rows)[number], grouped: boolean) => {
      const active = r.value === e.value;
      const colour = el("input", { type: "color", class: "colour-input", value: r.colour, title: "Colour", "aria-label": `Colour of segment ${r.value}` }) as HTMLInputElement;
      colour.addEventListener("change", () => e.recolour(r.value, colour.value));
      let name: Node;
      if (active) {
        const input = el("input", { class: "text-input sg-name", type: "text", value: r.name, placeholder: `Segment ${r.value}`, "aria-label": "Name of the active segment" }) as HTMLInputElement;
        input.addEventListener("change", () => e.rename(r.value, input.value));
        input.addEventListener("keydown", (k) => {
          if (k.key === "Enter") input.blur();
        });
        name = input;
      } else {
        name = el("span", { class: "sg-name" }, segmentName(r));
      }
      const row = el(
        "div",
        { class: `sg-segment${active ? " sg-active" : ""}${grouped ? " sg-in-group" : ""}`, role: "listitem", draggable: "true", title: active ? "The active segment: tools paint it" : "Click to paint with it; drag onto a group to put it there" },
        iconButton(r.visible ? "eye" : "eyeOff", r.visible ? "Hide" : "Show", () => e.show(session, r.value, !r.visible), r.visible),
        colour,
        el("span", { class: "sg-id" }, String(r.value)),
        name,
        el("span", { class: "sg-count", title: this.volume(r.voxels, voxelMm3) }, r.voxels.toLocaleString()),
        el(
          "span",
          { class: `sg-actions${r.locked ? " sg-locked" : ""}` },
          iconButton(r.locked ? "lock" : "lockOpen", r.locked ? "Locked: no tool changes it. Unlock" : "Lock: no tool changes it", () => e.lock(r.value), r.locked),
          iconButton("goto", "Go to", () => e.goTo(r.value)),
          active ? null : iconButton("merge", `Merge into segment ${e.value} (the active one)`, () => e.merge(r.value)),
          iconButton("trash", "Delete: erase its voxels", () => void e.deleteSegment(r.value)),
        ),
      );
      row.addEventListener("click", (ev) => {
        if ((ev.target as Element).closest("button, input")) return;
        e.activate(r.value);
      });
      row.addEventListener("dragstart", (ev) => {
        ev.dataTransfer?.setData("application/x-ngp-segment", String(r.value));
        if (ev.dataTransfer) ev.dataTransfer.effectAllowed = "move";
        this.dragging = true;
      });
      row.addEventListener("dragend", () => (this.dragging = false));
      return row;
    };
    // The list's items in order: group heads and segment rows.
    const items: (() => HTMLElement)[] = [];
    // The active segment's place among them (after the group heads above it).
    let activeItem = -1;
    const add = (r: (typeof rows)[number], grouped: boolean) => {
      if (r.value === e.value) activeItem = items.length;
      items.push(() => segmentRow(r, grouped));
    };
    if (vg.groups.length === 0) {
      for (const r of rows) add(r, false);
    } else {
      for (const section of grouped(vg, rows)) {
        const shown = section.rows.filter((r) => r.visible).length;
        items.push(() => head(section.group, section.rows.length, shown));
        if (!section.group?.collapsed) for (const r of section.rows) add(r, true);
      }
    }
    if (items.length <= VIRTUAL_MIN) {
      for (const make of items) table.append(make());
    } else {
      this.virtualList(table, items, activeItem, e.value);
    }
    return el(
      "div",
      { class: "stack" },
      el(
        "div",
        { class: "row" },
        button("+ New segment", () => e.newSegment(), "One more than the largest id used (C)"),
        button("+ New group", () => e.newGroup(), "A named group of segments: drag segments onto it"),
        button("+ Overlapping", () => void e.newOverlap(), "A new segment that may hold voxels these hold too: in a layer of its own over this one, on the same grid, saved with it"),
      ),
      table,
      e.overlaps(session).length ? el("p", { class: "hint" }, `Lies over ${e.overlaps(session).map((n) => `“${n}”`).join(", ")}, whose segments are its own: choose it at the top. They can hold the same voxels.`) : null,
      session.volume.unread ? el("p", { class: "hint" }, incomplete(true)) : null,
      vg.groups.length
        ? field(`Group of segment ${e.value}`, select([["", "No group"], ...vg.groups.map((g): [string, string] => [g.id, g.name])], groupOf(vg, e.value)?.id ?? "", (v) => e.assignGroup([e.value], v || undefined), "Group of the active segment"))
        : null,
    );
  }

  /** The active segment's probability map, and its border by it. */
  private map(session: Session): HTMLElement {
    const e = this.editor;
    const { maps } = e;
    const kept = maps.of(session, e.value);
    const row = e.rows().find((r) => r.value === e.value);
    const options: [string, string][] = [["", "None"], ...maps.images().map((l): [string, string] => [l, l])];
    if (kept?.gone) options.push([kept.layer, `${kept.layer} (not in the scene)`]);
    const set = button("Set the border", () => e.borderFromMap(maps.border), "Make the segment the voxels whose value in the map is this or more; undo puts it back");
    set.disabled = kept === undefined || kept.gone || maps.status !== undefined;
    return el(
      "div",
      { class: "stack" },
      el("span", { class: "faint" }, row === undefined ? `Segment ${e.value}` : segmentName(row)),
      field("Map", select(options, kept?.layer ?? "", (v) => {
        maps.set(session, e.value, v || undefined);
        e.changed();
      }, "The segment's probability map")),
      kept === undefined
        ? null
        : el(
            "div",
            { class: "row" },
            field("Border at", numberInput(maps.border, (v) => {
              if (!Number.isFinite(v)) return;
              maps.border = v;
              e.changed();
            }, { step: 0.05, "aria-label": "Border at" })),
            set,
          ),
      maps.status ? el("p", { class: "hint", role: "status" }, maps.status) : null,
    );
  }

  /** What is painted taken as examples: the answer in the views, and the whole volume classified. */
  private classify(session: Session): HTMLElement {
    const e = this.editor;
    const { classifier: c } = e;
    const why = c.why(session);
    if (why !== undefined) return el("p", { class: "hint" }, why);
    const labels = c.labels(session);
    const name = (v: number) => session.labels.get(v)?.name || `Segment ${v}`;
    const [running, opened, few] = [c.running !== undefined, c.opened !== undefined, labels.length < 2];
    const live = c.live === session;
    const file = el("input", { type: "file", accept: ".json", hidden: true, "aria-label": "A saved classifier" }) as HTMLInputElement;
    file.addEventListener("change", () => {
      const chosen = file.files?.[0];
      if (chosen === undefined) return;
      void chosen.text().then((t) => c.use(session, readTaught(t), chosen.name)).catch((err: Error) => this.ctx.ui.toast(`Could not use ${chosen.name}: ${err.message}.`, "error"));
    });
    const all = button("Classify the whole volume", () => void c.everything(session), "Makes a new segmentation of every voxel's class", "btn primary small");
    all.disabled = few && !opened;
    const save = button("Save classifier…", () => {
      const taught = c.toSave(session);
      if (taught === undefined) return;
      const name = `${safeFileName(session.layer, "segmentation")}_classifier.json`;
      downloadBlob(new Blob([taughtFile(taught)], { type: "application/json" }), name);
      const image = session.reference?.layer;
      void saveRecord(this.ctx, makeRecord(this.ctx, { tool: "Segmentation: classifier", settings: { labels: session.layer, sizes: taught.sizes, flat: taught.flat, voxel_um: taught.voxel_um }, images: image === undefined ? undefined : [{ layer: image }] }), name);
    }, "What was learnt, as a file: for another image here, or for an image of any size with the block runner");
    save.disabled = c.toSave(session) === undefined;
    const size = c.otherSize(session);
    const counts = c.taught !== undefined && c.taught.of === session.id && !opened ? c.taught.counts : [];
    return el(
      "div",
      { class: "stack" },
      opened
        ? el("p", { class: "hint" }, `Classified by ${c.opened}, not by what is painted here.${size ? ` It was taught on voxels of ${fmt(size[0])} µm and these are ${fmt(size[1])} µm: expect mistakes.` : ""}`)
        : few
          ? el("p", { class: "hint" }, labels.length === 0 ? "Paint a little of one thing, then of another with a new segment." : `Only ${name(labels[0])} is painted: paint something else with a new segment, what is around it, say.`)
          : null,
      checkbox("Show the answer as I paint", live, (on) => c.show(on ? session : undefined)),
      opened ? null : field("Looks", select(REACHES.map((r) => [r.id, r.label]), c.reach, (v) => c.set({ reach: v }), "How far round a voxel it looks"), { info: "The broader, the more it can tell by texture and shape, and the longer it takes." }),
      opened || session.volume.size[2] === 1 ? null : checkbox("Each section by itself", c.flat, (on) => c.set({ flat: on })),
      field("Leave empty", select([["", "Nothing"], ...labels.map((v): [string, string] => [String(v), name(v)])], String(c.background(session) ?? ""), (v) => c.setBackground(session, v === "" ? undefined : Number(v)), "The class left empty in the result"), { info: "The class that is only what is around the others: its voxels get no segment in the result." }),
      checkbox("With a map of how likely each class is", c.maps, (on) => {
        c.maps = on;
        e.changed();
      }),
      el("div", { class: "row" }, running ? button("Stop", () => c.running?.abort()) : all),
      el("div", { class: "row" }, save, opened ? button("Use my examples", () => c.letGoOfFile()) : button("Use a saved one…", () => file.click(), "A classifier saved before, here or on another image"), file),
      c.status ? el("p", { class: "hint", role: "status" }, c.status) : null,
      c.made !== undefined && c.made !== session.layer && !live && !running ? el("p", { class: "hint", role: "status" }, `Made “${c.made}”. To correct it by hand, choose it at the top of this panel.`) : null,
      live && c.far && !c.status ? el("p", { class: "hint" }, "Only the middle of the view is classified: move closer to see it all.") : null,
      counts.length > 0 && !c.status ? el("p", { class: "hint" }, `Learnt from ${labels.filter((_, i) => counts[i] > 0).map((v, i) => `${plural(counts[i], "voxel")} of ${name(v)}`).join(", ")}.`) : null,
    );
  }

  /** The active segment's surface: shown in the 3-D view, or saved as a mesh. */
  private surface(session: Session): HTMLElement {
    const e = this.editor;
    const { surfaces: s } = e;
    const row = e.rows().find((r) => r.value === e.value);
    const name = row === undefined ? `Segment ${e.value}` : segmentName(row);
    const state = s.state(session, e.value);
    const busy = s.busy !== undefined;
    const show = button(state === "old" ? "Update in 3-D" : "Show in 3-D", () => void s.show(session, e.value, name, row?.colour ?? "#ffffff"), state === "old" ? "The labels, or the smoothing, changed since its surface was made: make it again" : "Make its surface and add it to the scene, as a layer of its own");
    show.disabled = busy || state === "shown";
    const save = button("Save…", () => void s.save(session, e.value, name), "Save its surface as a mesh file, in RAS millimetres");
    save.disabled = busy;
    const status = statusLine();
    if (s.busy !== undefined) status.progress(s.busy);
    else if (s.said?.failed) status.error(s.said.text);
    return el(
      "div",
      { class: "stack" },
      el("span", { class: "faint" }, name),
      field(
        "Smoothing",
        select(SMOOTHING, String(s.smooth), (v) => {
          s.smooth = Number(v);
          e.changed();
        }, "Smoothing of the surface"),
      ),
      el("div", { class: "row" }, show),
      el(
        "div",
        { class: "row" },
        select(MESH_FORMATS, s.format, (v) => {
          s.format = v as MeshFormat;
          e.changed();
        }, "Mesh file format"),
        save,
      ),
      status,
      !busy && s.said && !s.said.failed ? el("p", { class: "hint", role: "status" }, s.said.text) : null,
    );
  }

  /** The active segment filled between sections, grown, shrunk or smoothed; its pieces and holes. */
  private tidy(session: Session): HTMLElement {
    const e = this.editor;
    const voxel = Math.min(...voxelEdges(session.volume.voxelToRas));
    // Cells and other small things in µm.
    const [unit, per] = voxel < 0.01 ? ["µm", 1000] : ["mm", 1];
    const where = e.morphScope === "section" ? `in the section in view (across the view last drawn in)` : "in 3-D";
    return el(
      "div",
      { class: "stack sg-refine" },
      el("span", { class: "faint" }, `Segment ${e.value}`),
      el("div", { class: "row" }, button("Fill between sections", () => e.interpolate(), "Paint the sections between two where the segment is drawn, across the view last drawn in (V)")),
      el(
        "div",
        { class: "row" },
        button("Grow", () => e.morph("grow"), `Dilate: add every voxel within the distance of segment ${e.value}, ${where}; paints over what Paint over allows`),
        button("Shrink", () => e.morph("shrink"), `Erode: remove every voxel of segment ${e.value} within the distance of its edge, ${where}`),
        button("Smooth", () => e.morph("smooth"), `Round corners and remove specks and pinholes smaller than about the distance (a Gaussian of that σ), ${where}`),
      ),
      el(
        "div",
        { class: "row" },
        field(
          `By (${unit})`,
          numberInput(+(e.morphAmount * per).toPrecision(6), (v) => {
            if (!(v > 0)) return;
            e.morphAmount = v / per;
            e.changed();
          }, { min: (voxel * per) / 4, step: +((voxel * per) / 2).toPrecision(2), "aria-label": `Grow, shrink, smooth or split by (${unit})` }),
        ),
        field(
          "Where",
          select([["3d", "3-D"], ["section", "This section"]], e.morphScope, (v) => {
            e.morphScope = v as "3d" | "section";
            e.changed();
          }, "In 3-D, or in the section in view only"),
        ),
        el("span", { class: "faint" }, `${+(e.morphAmount / voxel).toFixed(1)} voxels`),
      ),
      el(
        "div",
        { class: "row" },
        button("Fill holes", () => e.tidyPieces("holes"), `Paint what segment ${e.value} closes in on every side, ${where}; paints over what Paint over allows`),
        button("Keep largest", () => e.tidyPieces("largest"), `Remove every piece of segment ${e.value} but the largest, ${where}`),
        button("Separate", () => e.tidyPieces("separate"), `Make each piece of segment ${e.value} a segment of its own, ${where}; the largest keeps its number. Voxels hang together through their faces`),
        button("Split touching", () => e.tidyPieces("split"), `Make each object in segment ${e.value} a segment of its own, ${where}: those that touch are cut apart where the segment is narrower between them, by the distance given or more`),
      ),
      el(
        "div",
        { class: "row" },
        button("Remove small", () => e.tidyPieces("small"), `Remove the pieces of segment ${e.value} with fewer voxels than this, ${where}`),
        field(
          "Under (voxels)",
          numberInput(e.smallPiece, (v) => {
            if (!(v >= 1)) return;
            e.smallPiece = Math.round(v);
            e.changed();
          }, { min: 1, step: 1, "aria-label": "Remove pieces of fewer voxels than" }),
        ),
      ),
    );
  }

  /** Where the long segment list was scrolled to (it is drawn again as segments change). */
  private listScroll = 0;
  /** The active segment when the long list was last drawn: the list goes to it only when it changes. */
  private listActive: number | undefined;

  /**
   * A long list drawn in view only: every item the same height, a spacer
   * as tall as all of them, and the rows in view (and a few each side)
   * drawn again as it scrolls.
   */
  private virtualList(table: HTMLElement, items: (() => HTMLElement)[], active: number, value: number): void {
    table.classList.add("sg-virtual");
    const spacer = el("div", { class: "sg-virtual-space", style: `height: ${items.length * ROW_HEIGHT}px` });
    const view = el("div", { class: "sg-virtual-window" });
    spacer.append(view);
    table.append(spacer);
    let drawn = "";
    const draw = () => {
      const top = table.scrollTop || 0;
      this.listScroll = top;
      const height = table.clientHeight || LIST_HEIGHT;
      const first = Math.max(0, Math.floor(top / ROW_HEIGHT) - OVERSCAN);
      const last = Math.min(items.length, Math.ceil((top + height) / ROW_HEIGHT) + OVERSCAN);
      const key = `${first}-${last}`;
      if (key === drawn) return;
      drawn = key;
      view.style.transform = `translateY(${first * ROW_HEIGHT}px)`;
      view.replaceChildren(...items.slice(first, last).map((make) => make()));
    };
    let queued = false;
    table.addEventListener("scroll", () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        draw();
      });
    });
    // Where it was; at the active segment when another one has become active and is out of view
    // (not when a row elsewhere is hidden, recoloured or renamed: the list stays where it was scrolled).
    let top = this.listScroll;
    const moved = value !== this.listActive;
    this.listActive = value;
    if (moved && active >= 0 && (active * ROW_HEIGHT < top || (active + 1) * ROW_HEIGHT > top + LIST_HEIGHT)) top = Math.max(0, active * ROW_HEIGHT - LIST_HEIGHT / 2);
    table.scrollTop = top;
    draw();
    // Once in the page its height is known: the rows in view drawn again for it.
    requestAnimationFrame(() => {
      table.scrollTop = top;
      draw();
    });
  }

  // ----------------------------------------------------------- the job

  /** What the job's part shows depends on. */
  private workKey(s: Session, active: SegmentRow | undefined): unknown {
    const e = this.editor;
    const o = e.organ;
    const model = (m: SamModel | MedSam2Model | SamMed3dModel) => [m.state, m.progress, m.kept, m.error, m.running, m.threads, m.encodeMs, m.decodeMs, m.provider];
    const shared = [s.fileName, s.layer, s.reference?.layer, e.job, e.editing, e.tool, active, e.value, e.pending?.voxels];
    if (e.job === "organ") return [shared, o && [o.state, o.status, o.keep, o.agreement, o.marked, o.boxes.length, o.problem, o.made], e.masks.list(), e.masks.status, e.sam.kept > 0];
    if (e.job === "structure") return [shared, e.ways().map((m) => m.id), e.way().id, e.quickMode, e.quickContext, e.quickStatus, e.tolerance, e.overwrite, e.spreadCount, e.canSpread(), model(e.sam), model(e.medsam2), model(e.sammed3d)];
    return [shared, e.radius, e.unit, e.shape, e.overwrite, e.eraseOnly, e.lassoErase, e.fill3d, e.fillBy, e.reach];
  }

  private work(session: Session): HTMLElement {
    const e = this.editor;
    const jobs = el("div", { class: "segmented sg-tabs", role: "group", "aria-label": "What to do" });
    for (const j of JOBS) jobs.append(el("button", { type: "button", title: `${j.title}: ${j.hint}`, "aria-pressed": String(e.job === j.id), onclick: () => void e.setJob(j.id) }, j.short));
    return el("div", { class: "stack sg-work" }, jobs, this.activeRow(session), e.job === "organ" ? this.organ(session) : e.job === "structure" ? this.structure() : this.paint());
  }

  /** The segment painted: its colour, name and volume, and a new one. */
  private activeRow(session: Session): HTMLElement {
    const e = this.editor;
    const row = e.rows().find((r) => r.value === e.value);
    const voxels = row?.voxels ?? 0;
    const voxelMm3 = voxelVolume(session.placement()?.voxelToMm ?? session.volume.voxelToRas);
    const colour = el("input", { type: "color", class: "colour-input", value: row?.colour ?? session.colour(e.value), title: "Its colour", "aria-label": "Colour of the segment painted" }) as HTMLInputElement;
    colour.addEventListener("change", () => e.recolour(e.value, colour.value));
    const name = el("input", { class: "text-input sg-name", type: "text", value: row?.name ?? "", placeholder: `Segment ${e.value}`, title: "Its name", "aria-label": "Name of the segment painted" }) as HTMLInputElement;
    name.addEventListener("change", () => e.rename(e.value, name.value));
    name.addEventListener("keydown", (k) => {
      if (k.key === "Enter") name.blur();
    });
    return el(
      "div",
      { class: "sg-painting" },
      el("span", { class: "faint" }, "Painting"),
      colour,
      name,
      el("span", { class: "sg-count", title: `${plural(voxels, "voxel")}` }, voxels ? this.volume(voxels, voxelMm3) : "empty"),
      iconButton("plus", "New segment (C)", () => e.newSegment()),
    );
  }

  /** What is being done, how far along, and Stop. */
  private progress(s: { text: string; fraction?: number }, stop: () => void, title: string): HTMLElement {
    return el(
      "div",
      { class: "stack" },
      el("div", { class: "row" }, el("span", { class: "muted", role: "status" }, s.text), el("span", { class: "spacer" }), button("Stop", stop, title)),
      s.fraction === undefined ? null : el("progress", { class: "sg-bar-progress", max: "1", value: String(s.fraction), "aria-label": s.text }),
    );
  }

  private organ(session: Session): HTMLElement {
    const e = this.editor;
    const o = e.organ;
    const stack = (...of: (Node | null)[]) => el("div", { class: "stack" }, ...of);
    if (o === undefined) return this.organStart(session);
    if (o.state === "running") return this.progress(o.status ?? { text: "Working…" }, () => e.stopOrgan(), o.made ? "Stop: the mask stays as it was" : "Stop: nothing is kept");
    if (o.state === "failed") {
      return stack(el("p", { class: "hint error" }, o.problem), el("div", { class: "row" }, button("Try again", () => void e.retryOrgan(), "Load the model again", "btn primary small"), button("Cancel", () => e.stopOrgan())));
    }
    if (o.state === "boxes") {
      const n = o.boxes.length;
      const run = button("Find the organ", () => void e.runOrganBoxes(), "Find it from these boxes", "btn primary small");
      run.disabled = n < LEAST_BOXES;
      return stack(
        el("p", { class: "hint" }, `In one 2-D view, drag a tight box round the organ in about ${BOXES} sections, from one end of it to the other.`),
        el("div", { class: "row" }, el("span", { class: "readout" }, n === 0 ? "No box yet" : plural(n, "box").replace("boxs", "boxes")), el("span", { class: "spacer" }), run, button(e.pending ? "Back to the mask" : "Cancel", () => (e.pending ? o.dropBoxes() : e.stopOrgan()), "Forget the boxes")),
      );
    }
    const size = session.volume.size;
    const voxels = e.pending?.voxels ?? 0;
    const voxelMm3 = voxelVolume(session.placement()?.voxelToMm ?? session.volume.voxelToRas);
    return stack(
      o.agreement !== undefined && o.agreement < AGREEMENT ? el("p", { class: "hint error" }, "The three directions disagreed: part of the organ may be missing. If it is, click on it, or draw boxes instead.") : null,
      el("span", { class: "readout" }, `${this.volume(voxels, voxelMm3)}, ${((100 * voxels) / (size[0] * size[1] * size[2])).toFixed(0)} % of the image`),
      el("p", { class: "hint" }, "Scroll through the sections to check the outline. Click a piece left out to add it; Shift+click one that does not belong to take it away. Or drag a box round it."),
      el("div", { class: "row" }, el("span", { class: "faint" }, "Edge"), edges(e)),
      el(
        "div",
        { class: "row" },
        button("Accept", () => e.acceptPreview(), `Paint the mask with segment ${e.value} (Enter)`, "btn primary small"),
        o.marked > 0 ? button("Undo mark", () => void o.undoMark(), "Take back the last click or box") : null,
        button("Draw boxes…", () => o.askBoxes(), "Show it where the organ is, and run again"),
        button("Drop…", () => e.cancelPreview(), "Drop the mask (Escape)"),
      ),
    );
  }

  /** Nothing under way: find the organ; or, once there is one, the image shown only inside it. */
  private organStart(session: Session): HTMLElement {
    const e = this.editor;
    const from = session.reference?.layer;
    const found = (session.counts.get(e.value) ?? 0) > 0;
    const masked = from !== undefined && e.masks.list().some((m) => m.layer === from);
    const find = button(found ? "Find it again" : "Find the organ", () => void e.maskOrgan(), "A mask of the whole organ, to check, then accept", found ? "btn outline small" : "btn primary small");
    find.disabled = from === undefined;
    const show =
      !found || from === undefined
        ? null
        : button(masked ? `Show all of ${from}` : `Show ${from} only inside it`, () => void (masked ? e.masks.remove(from) : e.maskImage(from, e.value)), masked ? "Take the mask off: the whole image again" : "Hide what is outside, in the sections and in renders; the image is not changed", "btn primary small");
    if (show !== null) show.disabled = e.masks.status !== undefined;
    return el(
      "div",
      { class: "stack" },
      found ? null : el("p", { class: "hint" }, from === undefined ? "Choose an image under “Image values” first." : `Finds everything in ${from} that is not background, for you to check.${e.sam.kept === 0 ? ` The first time, its model (${Math.round(MODEL_BYTES / 1e6)} MB) is downloaded.` : ""}`),
      el("div", { class: "row" }, show, find, info(ORGAN_INFO, "About finding the organ")),
      e.masks.status === undefined ? null : el("span", { class: "muted", role: "status" }, e.masks.status),
    );
  }

  private paintOver(): HTMLElement {
    const e = this.editor;
    return field("Paint over", select([["all", "Any segment"], ["empty", "Empty voxels only"]], e.overwrite, (v) => {
      e.overwrite = v as "all" | "empty";
      e.changed();
    }, "Paint over"));
  }

  /** Painting by hand: its tools by name, and how the one chosen works. */
  private paint(): HTMLElement {
    const e = this.editor;
    const tools = el("div", { class: "segmented" });
    for (const t of PAINT_TOOLS) tools.append(el("button", { type: "button", title: `${t.hint} (${t.key})`, "aria-pressed": String(e.editing && e.tool === t.id), onclick: () => e.setTool(t.id) }, t.id === "pick" ? "Pick" : t.title));
    const options = el("div", { class: "grid-2 sg-options" });
    const erase = () =>
      field("Erase", select([["any", "Any segment"], ["only", "The active segment only"]], e.eraseOnly ? "only" : "any", (v) => {
        e.eraseOnly = v === "only";
        e.changed();
      }, "Erase"));
    if (brushes(e.tool)) {
      options.append(
        field("Radius", el("div", { class: "sg-inline" }, numberInput(e.radius, (v) => e.setRadius(Math.max(0.01, v)), { min: 0.01, step: "any", "aria-label": "Radius" }), select([["voxels", "voxels"], ["mm", "mm"], ["µm", "µm"]], e.unit, (v) => e.setUnit(v as "mm" | "µm" | "voxels"), "Unit"))),
        field("Shape", select([["disc", "Disc in the section"], ["ball", "Ball"], ["patch", "Patches along edges"]], e.shape, (v) => {
          e.shape = v as "ball" | "disc" | "patch";
          e.changed();
        }, "Shape")),
        e.tool === "brush" ? this.paintOver() : erase(),
      );
    } else if (e.tool === "cut") {
      options.append(
        field("Cut", select([["line", "In two, along a line"], ["outline", "Out what is inside an outline"]], e.cutBy, (v) => {
          e.cutBy = v as "line" | "outline";
          e.changed();
        }, "Cut by"), { info: "Drawn in any view, and all the way through along the line of sight. A line goes on past its ends. The smaller side, or what is inside the outline, becomes a new segment." }),
      );
    } else if (e.tool === "lasso") {
      options.append(
        field("Inside", select([["paint", "Paint the active segment"], ["erase", "Erase"]], e.lassoErase ? "erase" : "paint", (v) => {
          e.lassoErase = v === "erase";
          e.changed();
        }, "Inside the outline")),
        e.lassoErase ? erase() : this.paintOver(),
      );
    } else if (e.tool === "fill") {
      options.append(
        field("Fill", select([["2d", "2-D: the section"], ["3d", "3-D: a box round the click"]], e.fill3d ? "3d" : "2d", (v) => {
          e.fill3d = v === "3d";
          e.changed();
        }, "Fill in")),
        field("Region", select([["label", "The segment clicked, where joined"], ["image", "The image range, where joined"]], e.fillBy, (v) => {
          e.fillBy = v as "image" | "label";
          e.changed();
        }, "Fill by")),
        this.paintOver(),
      );
      if (e.fill3d) {
        options.append(
          field("Reach (voxels)", numberInput(e.reach, (v) => {
            e.reach = Math.max(1, Math.min(256, Math.round(v)));
            e.changed();
          }, { min: 1, max: 256, step: 1 }), { info: "The fill stays in a box this far round the click." }),
        );
      }
    }
    const hint: Partial<Record<Tool, string>> = {
      brush: "Alt+wheel: size · Alt+click: take the segment there · Space: move the view",
      erase: "Alt+wheel: size · Space: move the view",
      lasso: "Draw round it in a 2-D view · Space: move the view",
      fill: "Click a region · Alt+click: take the segment there",
      pick: "Click a segment to paint with it",
      cut: "Drag across the active segment in any view, 3-D too · Space: turn or move the view",
      move: "Pick a tool to draw.",
    };
    return el("div", { class: "stack" }, tools, el("p", { class: "hint" }, hint[e.tool] ?? hint.move!), options.childElementCount ? options : null);
  }

  /** Picking out a structure: how, what to do next, and the rest under More settings. */
  private structure(): HTMLElement {
    const e = this.editor;
    const way = e.way();
    const known = WAYS[way.id];
    const m = way.id === MOBILE_SAM.id ? e.sam : way.id === MEDSAM2.id ? e.medsam2 : way.id === SAMMED3D.id ? e.sammed3d : undefined;
    const bytes = m === undefined ? 0 : m === e.sam ? MODEL_BYTES : (m as MedSam2Model | SamMed3dModel).bytes;
    const said = known?.hint ?? way.description ?? "";
    const first = m !== undefined && m.kept === 0 ? ` The first time, its model (${Math.round(bytes / 1e6)} MB) is downloaded.` : "";
    const next = e.pending
      ? el(
          "div",
          { class: "stack" },
          el("span", { class: "readout" }, `${plural(e.pending.voxels, "voxel")} found`),
          el(
            "div",
            { class: "row" },
            button("Accept", () => e.acceptPreview(), `Paint it with segment ${e.value} (Enter)`, "btn primary small"),
            e.canSpread() ? button("Follow it", () => e.spread(), `Find it in the sections each way too${way.propagate ? ", until it ends" : ": each starts from the box round it in the one before"}`) : null,
            button("Drop", () => e.cancelPreview(), "Drop it (Escape)"),
          ),
          e.canSpread()
            ? field("Sections each way, at most", numberInput(e.spreadCount, (v) => {
                e.spreadCount = Math.max(1, Math.min(200, Math.round(v)));
                e.changed();
              }, { min: 1, max: 200, step: 1, "aria-label": "Sections each way" }))
            : null,
        )
      : null;
    return el(
      "div",
      { class: "stack" },
      field("How", select(e.ways().map((x) => [x.id, wayName(x)]), way.id, (v) => e.chooseWay(v), "How to find it")),
      known?.only ? el("p", { class: "hint" }, `${known.only}: what the authors of its model, ${MEDSAM2.name}, allow.`) : null,
      e.quickStatus ? this.progress(e.quickStatus, () => e.cancelPreview(), "Stop (Escape): nothing is painted") : next ?? el("p", { class: "hint" }, `${said}${first}`),
      e.current?.reference === undefined ? el("p", { class: "hint error" }, "Choose an image under “Image values” first.") : null,
      m?.state === "failed" ? el("p", { class: "hint error" }, modelProblem(way.title.replace(/^AI (3-D )?\((.*)\)$/, "$2"), m.error ?? "")) : null,
      card("segmentation.way", "More settings", {}, this.wayOptions()),
    );
  }

  /** The way's settings: the result, what it paints over, and its model. */
  private wayOptions(): HTMLElement {
    const e = this.editor;
    const id = e.way().id;
    const options = el(
      "div",
      { class: "grid-2 sg-options" },
      field("Result", select([["preview", "Show it first"], ["paint", "Paint at once"]], e.quickMode, (v) => {
        e.quickMode = v as "preview" | "paint";
        e.changed();
      }, "Result")),
      this.paintOver(),
    );
    if (id === MOBILE_SAM.id) options.append(this.model(e.sam, { name: MOBILE_SAM.name, bytes: MODEL_BYTES, about: `${MOBILE_SAM.name} (${MOBILE_SAM.licence}): an image encoder and a prompt decoder from Hugging Face (${MOBILE_SAM.files}), downloaded on first use and kept in this browser. It runs here with ONNX Runtime Web ${ORT_VERSION} (MIT), loaded from jsDelivr. Click to include, Shift+click to exclude, or drag a box: each click refines the mask in its section; the first in a region computes the image's embedding, later ones are quick.` }));
    else if (id === MEDSAM2.id) options.append(this.model(e.medsam2, { name: MEDSAM2.name, bytes: e.medsam2.bytes, about: `${MEDSAM2.name} (${MEDSAM2.home}). ${MEDSAM2.terms} It is SAM 2.1 tiny fine-tuned on medical images, as four ONNX graphs (tools/medsam2/), from ${medsam2Base()} (localStorage ngplatform.medsam2.url sets another address), downloaded on first use and kept in this browser. It runs here with ONNX Runtime Web ${ORT_VERSION} (MIT), loaded from jsDelivr. Drag a box (or click; Shift+click excludes) in a 2-D view to segment its section; then Spread tracks it section by section, each step remembering the sections before, until the object ends or the count is reached. Each section costs one encoding (about half a second on the CPU, less on WebGPU).` }));
    else if (id === SAMMED3D.id) options.append(this.model(e.sammed3d, { name: SAMMED3D.name, bytes: e.sammed3d.bytes, about: `${SAMMED3D.name}-turbo (${SAMMED3D.licence}, ${SAMMED3D.home}): a 3-D Segment Anything trained on CT and MRI, as two ONNX graphs (tools/sammed3d/), from ${sammed3dBase()} (localStorage ngplatform.sammed3d.url sets another address), downloaded on first use and kept in this browser. It runs here with ONNX Runtime Web ${ORT_VERSION} (MIT), loaded from jsDelivr. Click on a structure (or drag a box round it) in a 2-D view: it is segmented in 3-D in a 19 cm cube round the click, at 1.5 mm, read from the image's nearest level. Click again in any section to refine it (Shift+click: not wanted); the cube's features are kept, so a click after the first takes the decoder alone. The mask is put on the label volume's grid: a label volume much finer than 1.5 mm makes large masks; one of 0.5–1 mm suits it.` }));
    else if (id === "threshold") {
      options.append(
        field("Tolerance", numberInput(e.tolerance, (v) => {
          e.tolerance = Math.max(0, Math.min(1, v));
          e.changed();
        }, { min: 0, max: 1, step: 0.01 }), { info: "For a click: how far from its value, as a fraction of the range." }),
      );
    }
    return options;
  }

  /** The model: kept in this browser or not (a progress bar while it comes), what it runs on, its last timings; its size and licence behind an info. */
  private model(m: SamModel | MedSam2Model | SamMed3dModel, meta: { name: string; bytes: number; about: string }): HTMLElement {
    const e = this.editor;
    const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`;
    const box = el(
      "div",
      { class: "sg-model stack" },
      el(
        "div",
        { class: "row" },
        el("span", {}, `${meta.name}, ${mb(meta.bytes)}`),
        info(meta.about, `About ${meta.name}`),
      ),
    );
    if (m.state === "loading" && m.progress) {
      box.append(el("span", { class: "faint" }, `Downloading: ${mb(m.progress.loaded)} of ${mb(m.progress.total)}`), el("progress", { class: "sg-bar-progress", max: String(m.progress.total), value: String(m.progress.loaded) }));
    } else if (m.state === "loading") box.append(el("span", { class: "faint" }, "Loading the model…"));
    const kept = m.kept > 0 ? `Kept in this browser: ${mb(m.kept)}` : "Not in this browser yet: the first prompt downloads it.";
    const running = m.running ? ` · runs on ${m.running === "webgpu" ? "WebGPU (the GPU)" : `WASM (the CPU, ${m.threads} thread${m.threads === 1 ? "" : "s"})`}` : "";
    box.append(
      el(
        "div",
        { class: "row" },
        el("span", { class: "faint" }, kept + running),
        el("span", { class: "spacer" }),
        m.kept === 0 && m.state !== "loading" ? button("Download now", () => void m.load().catch(() => {}), `Download ${meta.name} (${mb(meta.bytes)}) now`) : null,
        m.kept > 0 && m.state !== "loading" ? button("Forget", () => void m.forget(), "Delete the model's files from this browser") : null,
      ),
    );
    if (m.encodeMs !== undefined || m.decodeMs !== undefined) {
      const t = (ms: number | undefined) => (ms === undefined ? "–" : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
      box.append(el("span", { class: "readout" }, `Last: embedding ${t(m.encodeMs)}, mask ${t(m.decodeMs)}`));
    }
    return el(
      "div",
      { class: "grid-2 sg-wide" },
      box,
      field("Runs on", select([["auto", "This browser"], ["webgpu", "This browser: GPU only"], ["wasm", "This browser: CPU only"]], m.provider, (v) => m.setProvider(v as Provider), "Runs on"), { info: "The graphics card (WebGPU) when the browser may use one, else the processor (WASM)." }),
      field("Context (voxels)", numberInput(e.quickContext, (v) => {
        e.quickContext = Math.max(32, Math.min(2048, Math.round(v)));
        e.changed();
      }, { min: 32, max: 2048, step: 32 }), { info: "How much of the section the model sees round the prompt." }),
    );
  }

  // --------------------------------------------------------- image values

  /** The image whose values limit the tools. */
  private intensity(session: Session): HTMLElement {
    const e = this.editor;
    const ref = session.reference;
    const images = readableImages(this.ctx).filter((n) => n !== session.layer);
    return el(
      "div",
      { class: "stack" },
      el(
        "div",
        { class: "grid-2" },
        field("Image", select([["", "None"], ...images.map((n): [string, string] => [n, n])], ref?.layer ?? "", (v) => {
          void e.chooseReference(session, v || undefined);
        }, "Image"), ref ? `Level ${ref.level}${(this.ctx.viewer.hasUnit?.([ref.layer]) ?? true) ? `: ${physical(ref.levels[ref.level].voxelSize)} voxels` : ""}` : undefined),
        field("Range", el("div", { class: "sg-inline" }, numberInput(e.low, (v) => {
          e.low = v;
          e.changed();
        }, { step: "any", "aria-label": "Low" }), el("span", { class: "faint" }, "to"), numberInput(e.high, (v) => {
          e.high = v;
          e.changed();
        }, { step: "any", "aria-label": "High" }))),
      ),
      checkbox("Only within the range", e.limit, (v) => {
        e.limit = v;
        e.changed();
      }, { info: "The brush, the eraser and the lasso change only voxels whose image value is within the range." }),
      el("div", { class: "row" }, button("Range from the cursor", () => void e.rangeFromCursor(), "The value under the pointer, ± the tolerance of the range there")),
    );
  }
}
