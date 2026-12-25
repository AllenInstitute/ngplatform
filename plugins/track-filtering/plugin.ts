/**
 * Track filtering: TrackVis-style track groups over any dataset that is not
 * an image: a Zarr Vectors store (streamlines, skeletons, points, meshes), a
 * segmentation volume (Neuroglancer precomputed) or an annotation layer.
 *
 * A group keeps the objects (streamlines, skeletons, points, segments,
 * annotations) that pass through its regions (spheres and boxes, each AND,
 * OR or NOT) and, for Zarr Vectors, whose attributes are in range and whose
 * tags are kept.  Each group is a layer of the dataset, in its own colour,
 * so it shows and is switched on and off like any layer, here and in the
 * Layers panel.  Regions are drawn in the views as annotations: drag one
 * with Alt to move it, and the group follows.
 *
 * Speed: region tests run in a worker (roi_worker.ts) on the store's own
 * level-0 geometry, reading only the chunks a region touches, once.  While a
 * region moves, a coarse level gives a preview at once; the exact answer
 * follows when it settles.  The passing objects are shown through each
 * layer's temporary visible set, never stored: the groups are the plugin's
 * state (in the link, undoable) and the answer is recomputed from them.
 *
 * The panel is built once from the SDK's parts (cards, fields, sliders, a
 * status line) and brought up to date in place: its parts that change shape
 * are regions, drawn again only when their key changes.
 *
 * It uses only the plugin API and the Zarr Vectors package's reader.
 */
import { storeUrlOfSource } from "neuroglancer-zarr-vectors/source-url";
import type { DatasetInfo, Disposer, Json, PlatformContext, PluginModule, RunnerJob, SegmentProperties, SharedBox, ViewShape, ViewShapeHandle } from "@ngplatform/sdk";
import { type Attrs, button, card, checkbox, type Child, downloadBlob, el, emptyState, field, iconButton, info, numberInput, region, select, type Settable, slider, statusLine } from "@ngplatform/sdk/dom";
import { mmText } from "@ngplatform/sdk/format";
import { type ImageUse, makeRecord, makerText, type ResultRecord, saveRecord } from "@ngplatform/sdk/record";
import { labelOf } from "@ngplatform/sdk/selected_value";
import { DERIVED_LOCAL, precomputedUrl } from "@ngplatform/sdk/sources";
import { asJob } from "@ngplatform/sdk/work";
import { FollowSelection } from "@ngplatform/sdk/follow";
import { boxBetween, boxPicker, uprightOf } from "@ngplatform/sdk/boxes";
import { annotationGeometry, annotationMeets } from "./annotation_regions.js";
import { addDensity, defaultVoxel, densityGrid, displayMax, niftiFile } from "./density.js";
import type { NmRegion } from "./labels.js";
import { LabelsEngine } from "./labels_client.js";
import {
  AnswerCounts,
  type ColumnStatistics,
  computeMask,
  countPassing,
  emptyFilter,
  type FilterSpec,
  groupStatistics,
  isEmptyFilter,
  passingIds,
  statisticsCsv,
  toCsv,
} from "./filter.js";
import { type Edit, type EditStep, readEdits } from "./edits.js";
import { StreamlineEditing } from "./editing.js";
import { FILTERING_PANEL, TRACTS_PANEL } from "./manifest.js";
import { layerStore, readableImages } from "../annotations/voxels.js";
import { PLOT_STYLE } from "../time-series/plot.js";
import { groupMask, type MaskSource, type Roi, type RoiGeometry, type RoiOp, type RoiShape, rowIndex, rowMask } from "./roi.js";
import { storeToVoxel } from "./tract_space.js";
import { type Curves, type Dimensions, type EditedLines, previewLevel, RoiEngine, type RoiResult, type StoreInfo, toStore } from "./roi_client.js";
import { groupPredicate, type JobRegion, safeName, usesTags, type ZvfDocument } from "./runner_job.js";
import { fileName, millimetres, trkBody, trkHeader, trkSpace, writeTrk } from "./trk.js";
import { type TractHost, Tracts } from "./tracts.js";
import { renderTracts, TRACTS_STYLE } from "./tracts_panel.js";
import { capital, counted, letter, nounsOf, type Nouns, regionName, type Role, roleOf, roleOptions, rolePatch, ruleText } from "./words.js";
import { mergeGroups, type StoredGroup, writeGroups } from "./zv_groups.js";

/**
 * What other plugins (the volume view) see of the track groups:
 * `trackFiltering.groups`.
 */
export interface TrackGroupsService {
  /** The groups of the dataset being filtered; `version` changes when a group's answer does. */
  list(): { id: string; name: string; colour: string; visible: boolean; count: number; exact: boolean; version: number }[];
  onChanged(callback: () => void): Disposer;
  /**
   * A group's streamlines, whole, in RAS millimetres: from level 0 when that
   * is at most about `maxPoints` points, else from the finest sample level
   * that is.
   */
  curves(id: string, maxPoints: number, signal?: AbortSignal): Promise<{ positions: Float32Array; offsets: Uint32Array; level: number; streamlines: number }>;
}

export interface Group {
  id: string;
  name: string;
  colour: string;
  rois: Roi[];
  filter: FilterSpec;
  /** The layer showing the group, once made. */
  layer?: string;
  /** The dataset it filters, as sourceKey(source); none: any dataset (older states). */
  source?: string;
  /** What is done to its streamlines afterwards, in turn. */
  edits?: Edit[];
}

export interface Saved {
  dataset?: string;
  groups: Group[];
  /** The group being edited: written with the next change, but choosing one is not a change of its own. */
  editing?: string;
  /**
   * The dataset's own layers as drawn faintly beside the groups: how strongly (`to`, in the 3-D view), and their own
   * opacities before, to put back.  Such a layer is faint while its opacity is still `to`.
   */
  faint?: Record<string, { to: number; objectAlpha?: number; selectedAlpha?: number }>;
}

/** How the rest of the dataset shows beside its groups. */
export type Rest = "shown" | "faint" | "hidden";
/** Up to this many streamlines the rest is drawn faintly once there is a bundle; past it, hidden (the panel says which, and changes it). */
const FAINT_OBJECTS = 200_000;
/** How strongly the rest is drawn when faint: in a section, and (by how many there are) in the 3-D view. */
const FAINT_SECTION = 0.05;
export const faintAlpha = (objects: number): number => Number(Math.min(0.1, Math.max(0.01, 100 / Math.max(1, objects))).toPrecision(2));

/** What makes the readers region tests run in: the worker's for a store, the labels worker's for a segmentation (a test gives its own). */
export interface Engines {
  roi(url: string): RoiEngine;
  labels(url: string): LabelsEngine;
}

/** A place or a size got with the mouse, no finer than a region of `size` needs: short numbers, and a short link. */
const tidy = (v: number, size: number) => (size > 0 ? Number(v.toFixed(Math.min(12, Math.max(0, 2 - Math.floor(Math.log10(size)))))) : v);

const WORKERS: Engines = { roi: (url) => new RoiEngine(url), labels: (url) => new LabelsEngine(url) };

/** Points per batch when saving .trk: about 48 MB of the file in memory at a time. */
const BATCH_POINTS = 4_000_000;
/** A mask is read at its image's finest level of at most this many voxels (a byte each, in the region worker). */
const MASK_VOXELS = 64 * 2 ** 20;

interface MaskLevel {
  size: [number, number, number];
  voxelToRas: Float64Array;
}

/** A disk's drawn thickness, a share of its radius (it is tested as a plane). */
const DISK_THICKNESS = 0.04;
/**
 * A streamline group is drawn from a store of its own whole streamlines,
 * made in the page, of at most about this many points (else from the
 * finest sample level that fits): drawn from the dataset's own levels, a
 * group mostly vanishes when zoomed out, because a coarse level keeps only
 * a sample of the objects.
 */
const GROUP_STORE_POINTS = 8_000_000;
/**
 * The most points a level may hold for a group to be read from it. A group's whole streamlines are read from every
 * chunk they pass through, each chunk decoded whole (about 12 bytes a point): streamlines chosen by a region run
 * through most of the store, so reading them costs about the whole level, not their own points. (S-21-46's level 1,
 * 744 M points, ran the page out of memory for 38,000 streamlines.)
 */
const GROUP_STORE_LEVEL_POINTS = 16_000_000;
const GROUP_STORE_DELAY_MS = 400;

/** A share as a percentage, to two significant figures under 10 % ("0.39%", not "0%"). */
export function percentText(share: number): string {
  const p = 100 * share;
  return `${p >= 10 || p === 0 ? Math.round(p) : Number(p.toPrecision(2))}%`;
}
/** How often the panel follows progress, ms. */
const PROGRESS_MS = 100;
/** A region moved in its layer is saved once it has stayed this long. */
const SETTLED_MS = 400;
/** One held by its handle or a slider is saved when let go, and after this long should that never be told. */
const HELD_MS = 30_000;
/**
 * The largest .trk built for a download (browsers without a save dialog
 * hold the whole file until it is saved); past it, Chrome or Edge, or the
 * runner, write it to disk as it is made.
 */
export const DOWNLOAD_BYTES = 2 ** 30;
/** A first look at a big group, from a sample level: about this many points at most. */
const GROUP_PREVIEW_POINTS = 1_000_000;
/**
 * A bundle drawn in its own colour, written as Display's Colour by writes it,
 * so that it shows there too.  Without a shader of its own a layer of
 * streamlines is coloured by direction (the Zarr Vectors plugin's default).
 */
export const OWN_COLOUR_SHADER = '// Colour by: {"by":"segment"}\nvoid main() {\n  emitDefault();\n}\n';
/** A density map's look: a heat colour map, clear where it is zero. */
const DENSITY_SHADER = `#uicontrol invlerp normalized
#uicontrol float opacity slider(min=0, max=1, default=0.85)
void main() {
  float v = normalized();
  emitRGBA(getDataValue() > 0.0 ? vec4(colormapJet(clamp(v, 0.0, 1.0)), opacity) : vec4(0.0));
}
`;
const PALETTE = ["#e4572e", "#3fb6c9", "#d4a72c", "#8fd14f", "#b07cd8", "#f08bb3", "#5c8de8", "#e8b05c"];
const BINS = 40;
/** An exact answer within this is asked for again and again as a region is dragged. */
const QUICK_MS = 200;
/** How long a region must stay put before the exact answer is computed. */
const EXACT_DELAY_MS = 150;

/** The saved state, from either version: v1 had one filter, which becomes a group. */
export function readSaved(raw: unknown): Saved {
  const s = (raw ?? {}) as Partial<Saved> & { filter?: FilterSpec; active?: boolean };
  if (Array.isArray(s.groups)) {
    return {
      dataset: s.dataset,
      editing: s.editing,
      ...(s.faint !== null && typeof s.faint === "object" ? { faint: s.faint } : {}),
      groups: s.groups.map((g, i) => ({
        id: String(g.id ?? `g${i}`),
        name: String(g.name ?? `Group ${i + 1}`),
        colour: String(g.colour ?? PALETTE[i % PALETTE.length]),
        rois: Array.isArray(g.rois) ? g.rois : [],
        filter: { ...emptyFilter(), ...(g.filter ?? {}) },
        layer: g.layer,
        ...(typeof g.source === "string" ? { source: g.source } : {}),
        ...((edits) => (edits.length > 0 ? { edits } : {}))(readEdits(g.edits)),
      })),
    };
  }
  const groups: Group[] = [];
  if (s.filter !== undefined && !isEmptyFilter({ ...emptyFilter(), ...s.filter })) {
    groups.push({ id: "g0", name: "Filtered", colour: PALETTE[0], rois: [], filter: { ...emptyFilter(), ...s.filter } });
  }
  return { dataset: s.dataset, groups, editing: groups[0]?.id };
}

/** The point under the mouse in the views' x, y, z, when the mouse is over a view (else undefined). */
export function mousePoint(cursor: { active: boolean; position: number[] }): [number, number, number] | undefined {
  const p = cursor.position;
  return cursor.active && p.length >= 3 && p.slice(0, 3).every(Number.isFinite) ? [p[0], p[1], p[2]] : undefined;
}

/**
 * A data source as a key to tell datasets apart by: without the format
 * (|zarr-vectors:) or a trailing slash, Google Cloud Storage as gs://.
 */
export function sourceKey(source: string): string {
  return source
    .replace(/\|.*$/, "")
    .replace(/^https:\/\/storage\.googleapis\.com\//, "gs://")
    .replace(/\/+$/, "");
}

// ------------------------------------------------------------------ files

/** A file being written in parts, in order; `writeAt` rewrites bytes already written (a header's count). */
interface SaveStream {
  write(part: ArrayBuffer): Promise<void>;
  writeAt(position: number, part: ArrayBuffer): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

/** Bytes at the start of a download held as bytes, to be written over (a .trk header is 1000). */
const HELD_BYTES = 64 * 1024;

/** Why a file is not built for a download. */
export function tooBigToDownload(bytes: number, cap = DOWNLOAD_BYTES): string {
  const gb = (b: number) => `${(b / 2 ** 30).toFixed(b < 10 * 2 ** 30 ? 1 : 0)} GB`;
  return `it would be about ${gb(bytes)}, and this browser builds a download in memory (up to ${gb(cap)}). Save it in Chrome or Edge, or use Run on this computer`;
}

interface SaveTarget {
  name: string;
  /** True when parts go straight to disk; false when they are held until a download. */
  streams: boolean;
  open(): Promise<SaveStream>;
}

interface Writable {
  write(data: ArrayBuffer | { type: "write"; position: number; data: ArrayBuffer }): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}
type SavePicker = (options: unknown) => Promise<{ name: string; createWritable(): Promise<Writable> }>;

/**
 * Where a file goes: chosen in the browser's save dialog where it has one
 * (asked first, while the click still counts as the user's), written to
 * disk part by part; else a download, assembled from its parts at the end:
 * the parts are held as blobs (which the browser may keep out of the
 * page's memory), the first ones as bytes so a header can be rewritten,
 * and a file past `cap` bytes is refused.  `undefined` when the dialog is
 * cancelled.
 */
export async function saveTarget(name: string, description: string, extension: string, cap = DOWNLOAD_BYTES): Promise<SaveTarget | undefined> {
  const picker = (window as unknown as { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
  if (picker !== undefined) {
    try {
      const handle = await picker({ suggestedName: name, types: [{ description, accept: { "application/octet-stream": [extension] } }] });
      return {
        name: handle.name,
        streams: true,
        async open() {
          const writable = await handle.createWritable();
          return {
            write: (part) => writable.write(part),
            writeAt: (position, part) => writable.write({ type: "write", position, data: part }),
            close: () => writable.close(),
            abort: () => writable.abort(),
          };
        },
      };
    } catch (e) {
      if ((e as DOMException).name === "AbortError") return undefined;
      // Not allowed here (a frame, a policy): download instead.
    }
  }
  return {
    name,
    streams: false,
    async open() {
      const parts: (Uint8Array | Blob)[] = [];
      let length = 0;
      return {
        async write(part) {
          if (length + part.byteLength > cap) throw new Error(tooBigToDownload(length + part.byteLength, cap));
          // The first few kB stay bytes (a header to rewrite); the rest blobs.
          parts.push(length < HELD_BYTES ? new Uint8Array(part) : new Blob([part]));
          length += part.byteLength;
        },
        async writeAt(position, part) {
          // Only into what is held as bytes: the first part (a header) in practice.
          let start = 0;
          for (const p of parts) {
            if (p instanceof Uint8Array && position >= start && position + part.byteLength <= start + p.byteLength) {
              p.set(new Uint8Array(part), position - start);
              return;
            }
            start += p instanceof Blob ? p.size : p.byteLength;
          }
          throw new Error(`cannot rewrite bytes ${position}..${position + part.byteLength} of ${length}`);
        },
        async close() {
          downloadBlob(new Blob(parts, { type: "application/octet-stream" }), name);
        },
        async abort() {
          parts.length = 0;
        },
      };
    },
  };
}

// ------------------------------------------------------------------- DOM

function fmt(v: number): string {
  if (!Number.isFinite(v)) return "–";
  const a = Math.abs(v);
  return a !== 0 && (a < 0.01 || a >= 1e5) ? v.toExponential(2) : v.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

/** What the shared parts do not draw: a group's row of two lines, its regions' rows, an attribute's histogram. */
const STYLE = `
.tf-groups .ds-row { grid-template-columns: auto auto minmax(0, 1fr) auto auto auto; column-gap: var(--sp-3); row-gap: 0; }
.tf-groups .colour-input { width: var(--ctl-h); padding: 0; }
.tf-groups .tf-count { grid-column: 3 / -1; color: var(--muted); }
.tf-groups .selected .tf-count { color: var(--text); }
.tf-plain { appearance: none; background: none; border: 0; padding: 0; margin: 0; font: inherit; color: inherit; text-align: left; cursor: pointer; min-height: var(--ctl-h); min-width: 0; }
.tf-only[aria-pressed="true"], .tf-add .btn[aria-pressed="true"], .tf-add .btn[aria-pressed="true"]:hover { background: var(--accent); color: var(--accent-ink); }
.tf-label { min-width: 52px; }
.tf-compare :is(th, td) { padding: var(--sp-2) var(--sp-2); white-space: normal; }
.tf-rule { margin: 0; color: var(--text); overflow-wrap: anywhere; }
.tf-rois { display: grid; gap: var(--sp-2); }
.tf-roi { border: 1px solid var(--line); padding: var(--sp-2) var(--sp-3); display: grid; gap: var(--sp-3); }
.tf-roi.selected { border-color: var(--text); }
.tf-roi-head { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr) auto auto; align-items: center; gap: var(--sp-2); }
.tf-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tf-roi .row > select.text-input, .tf-tag > select.text-input { width: auto; }
.tf-hist { width: 100%; height: 34px; display: block; }
.tf-hist .all { fill: var(--ink-4); }
.tf-hist .pass { fill: var(--accent); }
.tf-values { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: var(--sp-2) var(--sp-4); }
.tf-edits { margin: 0; padding-left: var(--sp-6); display: grid; gap: var(--sp-1); }
.tf-edits li { display: list-item; }
.tf-edits li > .muted { margin-left: var(--sp-2); }
.tf-edits li > .btn { float: right; }
.tf-trim > select.text-input { width: auto; }
.tf-tags { max-height: 220px; overflow: auto; }
`;

/** What the Regions card's (i) says. */
const regionsInfo = (n: Nouns) =>
  `Press a shape, then click where it should go; press it again to put it at the views' centre. Drag its middle in a view to move it, its knobs or corners to size it: the count follows. The choice beside a region says what it asks of the ${n.objects}. "Or" regions work together: at least one of them must be met. ` +
  "Alt+Shift+S puts a sphere at the mouse, Alt+Shift+B a box.";

// --------------------------------------------------------------- results

interface GroupResult {
  mask: Uint8Array | undefined;
  /** The passing objects, for datasets whose objects are not rows of segment properties (segments, annotations). */
  ids?: string[];
  count: number;
  /** "exact": level 0; "preview": a coarse level's sample; "computing", "empty", "error". */
  state: "exact" | "preview" | "computing" | "empty" | "error" | "waiting";
  detail: string;
}

// ------------------------------------------------------------ controller

/** What a dataset is to filtering. */
type Kind = "zarr-vectors" | "segmentation" | "annotations" | "precomputed-annotations";

/** Combines regions' answers: every AND, at least one OR (when there are any), no NOT. */
export function combineIds(results: { op: RoiOp; ids: string[] }[]): string[] {
  const ands = results.filter((r) => r.op === "and");
  const ors = results.filter((r) => r.op === "or");
  const nots = new Set(results.filter((r) => r.op === "not").flatMap((r) => r.ids));
  let keep: Set<string> | undefined;
  for (const r of ands) keep = keep === undefined ? new Set(r.ids) : new Set(r.ids.filter((id) => keep!.has(id)));
  if (ors.length > 0) {
    const any = new Set(ors.flatMap((r) => r.ids));
    keep = keep === undefined ? any : new Set([...keep].filter((id) => any.has(id)));
  }
  return [...(keep ?? [])].filter((id) => !nots.has(id));
}

/**
 * Annotations as compared with what a layer holds: keys in order, numbers
 * to a tolerance (Neuroglancer keeps coordinates as 32-bit floats, so a
 * copy written in doubles would never look the same and be written again).
 */
export function annotationsKey(list: unknown): string {
  const norm = (v: unknown): unknown =>
    typeof v === "number"
      ? Math.round(v * 1e3) / 1e3
      : Array.isArray(v)
        ? v.map(norm)
        : v !== null && typeof v === "object"
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, norm((v as Record<string, unknown>)[k])]),
            )
          : v;
  return JSON.stringify(norm(list ?? []));
}

/** A streamline group's own store: the answer it holds, the work making it, and the store once open. */
interface GroupStore {
  mask: Uint8Array | undefined;
  /** The edits done to it, as `editsKey` writes them. */
  edits: string;
  /** The answer's streamlines measured: how many (fewer than the answer's from a sample level), and their mean length in mm; null: too many to read here. */
  lengths?: { n: number; mean: number } | null;
  controller: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  source?: string;
}

/** Some of the streamlines, by their place in the list. */
export function someOf({ offsets, positions }: { offsets: Uint32Array; positions: Float32Array }, which: ArrayLike<number>): { offsets: Uint32Array; positions: Float32Array } {
  const out = new Uint32Array(which.length + 1);
  for (let i = 0; i < which.length; ++i) out[i + 1] = out[i] + offsets[which[i] + 1] - offsets[which[i]];
  const p = new Float32Array(3 * out[which.length]);
  for (let i = 0; i < which.length; ++i) p.set(positions.subarray(3 * offsets[which[i]], 3 * offsets[which[i] + 1]), 3 * out[i]);
  return { offsets: out, positions: p };
}

/** A group's edits, to compare. */
const editsKey = (group: Group): string => JSON.stringify(group.edits ?? []);

/** A bundle's streamlines after its edits: worked out, or being so. */
interface EditedEntry {
  mask: Uint8Array;
  key: string;
  controller: AbortController;
  promise: Promise<EditedLines>;
  lines?: EditedLines;
}

/** Whether two answers choose the same objects. */
export function sameAnswer(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; ++i) if (a[i] !== b[i]) return false;
  return true;
}

/** What a click in a view can place: a shape, or the label under the mouse. */
type Placed = "sphere" | "box" | "disk" | "label";

export class TrackGroups {
  private saved: Saved;
  private props: SegmentProperties | undefined;
  private rowOf: ((id: bigint) => number | undefined) | undefined;
  private engine: RoiEngine | undefined;
  private engineUrl: string | undefined;
  /** For a segmentation: the region tests on its volume. */
  private labels: LabelsEngine | undefined;
  private info: StoreInfo | undefined;
  private results = new Map<string, GroupResult>();
  private roiStatus = new Map<string, string>();
  /** Mask images' levels, by store. */
  private maskLevels = new Map<string, MaskLevel[]>();
  private tokens = new Map<string, number>();
  /** What stops each group's tests still running: aborted when a newer query supersedes them. */
  private stops = new Map<string, AbortController>();
  private exactTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private layerWatches = new Map<string, Disposer>();
  private propsOff: Disposer | undefined;
  private watching: string | undefined;
  private commitTimer: ReturnType<typeof setTimeout> | undefined;
  /** A handle or a slider is held: its region's own layer is written, and read, again once it is let go. */
  private held = false;
  /** Groups whose last exact answer came at once (read already): counted as a region is dragged, one count after another. */
  private readonly quick = new Set<string>();
  /** Groups being counted exactly now, and those moved again meanwhile. */
  private readonly running = new Set<string>();
  private readonly again = new Set<string>();
  /** The group whose first streamlines fade (or hide) the rest. */
  private fades: string | undefined;
  /** How the rest showed before one group was shown alone, to put back. */
  private restBefore: Rest | undefined;
  /** What the next click in a view places, and whether it starts a group of its own. */
  private placing: { what: Placed; fresh: boolean; put: (at: number[]) => void; off: Disposer } | undefined;
  /** The region whose exact place and size are open in the panel. */
  private openRoi: string | undefined;
  /** Label layers' names of labels, by layer, once their table is read. */
  private readonly labelNames = new Map<string, Map<string, string>>();
  /** The store the attributes were read for: a layer made again (a change of opacity) reads the same ones. */
  private propsUrl: string | undefined;
  /** Set while this plugin writes its own state, so the echo is ignored. */
  private writing = false;
  /** An evaluation waited for something (the store, the attributes, the coordinate space). */
  private waiting = false;
  /** Why the dataset's file could not be opened, until it is tried again. */
  private openFailed: string | undefined;
  /** It was tried again: its layer in the views may have failed with it, which only a reload mends. */
  private openedAgain = false;
  /** Groups whose layer is being made (making one refreshes the workspace, which asks again). */
  private creating = new Set<string>();
  /** Bumped when a group's answer changes, for the service's listeners. */
  private versions = new Map<string, number>();
  private serviceListeners = new Set<() => void>();
  private notifyQueued = false;
  /**
   * Groups' streamlines read so far (store coordinates), by group, answer
   * and level: what the volume view draws and a .trk save writes are one
   * read.  A read stops early only when everyone waiting on it has given up.
   */
  /** Each streamline group's own store (see GROUP_STORE_POINTS), by group id. */
  /** Set while a group's layer is being pointed at its store, so showing it does not start over. */
  private attaching = false;
  private groupStores = new Map<string, GroupStore>();
  private readonly editedBy = new Map<string, EditedEntry>();
  private readonly editor: StreamlineEditing;
  private curveCache = new Map<string, { promise: Promise<Curves>; controller: AbortController; waiting: number; progress: Set<(done: number, total: number) => void> }>();
  /** The .trk save in progress, if any. */
  private saving: { groupId: string; done: number; total: number; controller: AbortController; what?: string } | undefined;
  /** Level saved from: 0 is every streamline. */
  private trkLevel = 0;
  /** A density map's voxel size, mm; undefined: the store's default (defaultVoxel). */
  private densityVoxel: number | undefined;
  /** What the last save of each group did. */
  private saved_ = new Map<string, string>();
  /** The note a group too large to draw whole shows. */
  private sizeNotes = new Map<string, string>();
  /** The attribute the Statistics card shows, and statistics by answer. */
  private statsColumn: string | undefined;
  private readonly statsCache = new WeakMap<Uint8Array, Map<string, ColumnStatistics>>();
  /** Histograms, tag counts and passing ids by answer: a progress tick counts nothing again. */
  private readonly counts = new AnswerCounts();
  /** The density map last made for each group, to save. */
  private readonly densities = new Map<string, { file: File; record: Promise<ResultRecord> }>();
  /** Region ids last written to the annotation layer: only these can be "deleted in a view". */
  private written = new Set<string>();
  /**
   * Regions the layer has been seen holding since they were written: only
   * these count as deleted in the view when they go.  One missing that was
   * never seen was lost on its way (a layer made at the same moment can put
   * an older state back), and is written again.
   */
  private seen = new Set<string>();
  private host: HTMLElement | undefined;
  /** The panel's parts (see `part`), each with what sets it in place. */
  private readonly parts = new Map<string, (() => void)[]>();
  /** Brings the panel up to date; undefined while it is not shown. */
  private panelSync: (() => void) | undefined;
  /** The group whose name is being edited in the list. */
  private renaming: string | undefined;
  private readonly offs: Disposer[] = [];
  private updateTimer: ReturnType<typeof setTimeout> | undefined;
  /** Each shown region's shape over the views, and what it was made from (to tell a change). */
  private readonly shapes = new Map<string, { handle: ViewShapeHandle; key: string }>();
  /** Sets the selected region's card in place (its numbers as it is dragged). */
  private cardSync: (() => void) | undefined;

  constructor(
    private readonly ctx: PlatformContext,
    private readonly engines: Engines = WORKERS,
  ) {
    this.saved = readSaved(ctx.state.get());
    this.editor = new StreamlineEditing({
      ctx,
      group: () => {
        const group = this.editing();
        return group && { id: group.id, name: group.name, rois: group.rois, edits: group.edits ?? [] };
      },
      setEdits: (id, edits) => this.setEdits(id, edits),
      lines: (id) => this.editedLines(id),
      known: (id) => this.knownLines(id),
      whyNot: (id) => this.whyNotEdit(id),
      place: (at) => this.placeInStore(at),
      stopOthers: () => this.stopPlacing(),
      updated: () => {
        this.syncShapes();
        this.updateAll();
      },
    });
    this.selection = new FollowSelection(ctx, (name) => this.candidates().some((d) => d.layers.some((l) => l.name === name)), () => this.refresh());
    this.offs.push(() => this.selection.dispose());
    this.offs.push(
      ctx.state.onChanged(() => {
        // Undo, redo, a link: the groups changed from outside.
        if (this.writing || this.commitTimer !== undefined) return;
        const saved = readSaved(ctx.state.get());
        // The group being edited is chosen here (choosing one is not a change): it stays while it is there.
        const editing = saved.groups.some((g) => g.id === this.saved.editing) ? this.saved.editing : saved.editing;
        const next = { ...saved, editing };
        // Undoing something else hands back the same groups: keep their answers.
        const same = JSON.stringify(next) === JSON.stringify(this.saved);
        this.saved = next;
        this.reattachGroupStores();
        if (same) return;
        this.evaluateAll();
        this.refresh();
      }),
      ctx.workspace.onChanged(() => this.refresh()),
      ctx.runner.onChanged(() => this.updateAll()),
      ctx.views.onSelect(() => this.sync()),
      ctx.viewer.onLayersChanged(() => this.notify()),
      ctx.viewer.onStateChanged(() => {
        this.readAnnotations();
        // An annotation dataset's groups follow its annotations as they are drawn.
        if (this.kind() !== "annotations") return;
        const now = JSON.stringify(this.baseAnnotations());
        if (now === this.annotationsSeen) return;
        this.annotationsSeen = now;
        this.evaluateAll();
      }),
    );
    this.refresh();
  }

  private readonly selection: FollowSelection;
  private annotationsSeen = "";
  /** For precomputed annotations: each group's passing annotations (id, type, points in the source's units, nm per unit). */
  private passingAnnotations = new Map<string, [string, { type: string; points: number[][]; nm: number[] }][]>();

  private disposed = false;
  /** The regions' layer, while it is not drawn. */
  private regionsHidden: string | undefined;

  dispose(): void {
    this.disposed = true;
    this.stopPlacing();
    this.editor.dispose();
    if (this.regionsHidden !== undefined) this.ctx.viewer.hideLayerDrawing(this.regionsHidden, false);
    for (const entry of this.editedBy.values()) entry.controller.abort();
    this.editedBy.clear();
    this.offs.forEach((off) => off());
    for (const { handle } of this.shapes.values()) handle.dispose();
    this.shapes.clear();
    this.propsOff?.();
    for (const off of this.layerWatches.values()) off();
    for (const t of this.exactTimers.values()) clearTimeout(t);
    if (this.commitTimer !== undefined) clearTimeout(this.commitTimer);
    if (this.updateTimer !== undefined) clearTimeout(this.updateTimer);
    for (const stop of this.stops.values()) stop.abort();
    this.stops.clear();
    // Work still going stops, and the groups' own stores are let go: each layer goes back to the
    // dataset's source, showing the group's objects, so nothing made here is held once switched off.
    const stores = [...this.groupStores.entries()];
    this.groupStores.clear();
    for (const [id, entry] of stores) {
      entry.controller.abort();
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      if (entry.source === undefined) continue;
      try {
        this.attachGroupStore(id);
      } catch {
        // The viewer is going too.
      }
      this.ctx.workspace.local.close(entry.source);
    }
    for (const entry of this.curveCache.values()) entry.controller.abort();
    this.curveCache.clear();
    this.saving?.controller.abort();
    this.serviceListeners.clear();
    this.engine?.dispose();
    this.labels?.dispose();
  }

  // ------------------------------------------------------------ saving

  /** Saves now: one undo step. */
  private save(patch: Partial<Saved> = {}): void {
    // A dataset followed from the selection is kept with the first change made on it.
    if (this.selection.layer() !== undefined && !("dataset" in patch)) patch = { ...patch, dataset: this.dataset()?.id };
    this.saved = { ...this.saved, ...patch };
    this.notify();
    if (this.commitTimer !== undefined) clearTimeout(this.commitTimer);
    this.commitTimer = undefined;
    this.held = false;
    this.write();
  }

  private write(): void {
    this.writing = true;
    try {
      this.ctx.state.set(this.saved);
    } finally {
      this.writing = false;
    }
  }

  /** Saves once changes stop for a moment (a drag is one undo step, not hundreds). */
  private saveSoon(after = SETTLED_MS): void {
    if (this.commitTimer !== undefined) clearTimeout(this.commitTimer);
    this.commitTimer = setTimeout(() => {
      this.commitTimer = undefined;
      this.held = false;
      this.write();
      this.writeAnnotations();
    }, after);
  }

  private updateGroup(id: string, edit: (g: Group) => Group, soon = false): void {
    this.saved = { ...this.saved, groups: this.saved.groups.map((g) => (g.id === id ? edit(g) : g)) };
    // Letting go saves it, however long it was held still on the way.
    if (soon) {
      this.held = true;
      this.saveSoon(HELD_MS);
    } else this.save();
  }

  // ----------------------------------------------------------- dataset

  /** The scene's datasets that can be filtered: Zarr Vectors, segmentation volumes and annotation layers. */
  private candidates() {
    const entries = this.ctx.workspace.sceneDatasets();
    // Not the layers this plugin keeps regions in.
    const own = new Set(entries.map((d) => this.roiLayerName(d)));
    return entries.filter((d) => !own.has(d.name) && this.kindOf(d, entries) !== undefined);
  }

  /**
   * What a dataset is to filtering; undefined for images and what it cannot
   * test.  `entries`: the scene's datasets, when the caller has them (each
   * lookup serializes the viewer's state).
   */
  private kindOf(dataset: DatasetInfo, entries = this.ctx.workspace.sceneDatasets()): Kind | undefined {
    const entry = entries.find((d) => d.id === dataset.id);
    const layers = entry?.layers ?? [];
    if (layers.some((l) => l.sources.some((s) => storeUrlOfSource(s) !== undefined))) return "zarr-vectors";
    const groups = this.groupLayers();
    const own = layers.filter((l) => !groups.has(l.name) && l.name !== this.roiLayerName(dataset));
    if (own.some((l) => l.type === "segmentation" && l.sources.some((s) => precomputedUrl(s) !== undefined))) return "segmentation";
    if (own.some((l) => l.type === "annotation" && l.sources.some((s) => /^local:\/\/annotations/.test(s)))) return "annotations";
    if (own.some((l) => l.type === "annotation" && l.sources.some((s) => precomputedUrl(s) !== undefined))) return "precomputed-annotations";
    return undefined;
  }

  /** The kind of the dataset being filtered, as of the last refresh (the workspace's last change). */
  private kind(): Kind | undefined {
    return this.currentKind;
  }

  private currentKind: Kind | undefined;
  private currentDataset: DatasetInfo | undefined;

  private dataset(): DatasetInfo | undefined {
    const candidates = this.candidates();
    const followed = this.selection.layer();
    const chosen = (followed !== undefined ? candidates.find((d) => d.layers.some((l) => l.name === followed)) : undefined) ?? candidates.find((d) => d.id === this.saved.dataset);
    if (chosen !== undefined) return chosen;
    const selected = this.ctx.workspace.selectedDataset();
    return candidates.find((d) => d.id === selected?.id) ?? candidates[0];
  }

  private sourceOf(dataset: DatasetInfo): string | undefined {
    const source = dataset.source;
    if (typeof source === "string") return source;
    if (Array.isArray(source)) return typeof source[0] === "string" ? source[0] : (source[0] as { url?: string })?.url;
    return (source as { url?: string } | undefined)?.url;
  }

  /** The groups of the dataset being filtered (and those made before groups had a dataset). */
  private groups(): Group[] {
    const source = this.currentDataset && this.sourceOf(this.currentDataset);
    const key = source === undefined ? undefined : sourceKey(source);
    return this.saved.groups.filter((g) => g.source === undefined || g.source === key);
  }

  private groupLayers(): Set<string> {
    return new Set(this.saved.groups.map((g) => g.layer).filter((l): l is string => l !== undefined));
  }

  /** The dataset's layers that are not groups: the "all tracks" views. */
  private baseLayers(dataset: DatasetInfo): string[] {
    const groups = this.groupLayers();
    const entry = this.ctx.workspace.sceneDatasets().find((d) => d.id === dataset.id);
    return (entry?.layers ?? []).map((l) => l.name).filter((n) => !groups.has(n) && n !== this.roiLayerName(dataset));
  }

  private layerInfo(name: string | undefined) {
    return name === undefined ? undefined : this.ctx.viewer.layers().find((l) => l.name === name);
  }

  private dims(): Dimensions | undefined {
    return this.ctx.viewer.getState().dimensions as Dimensions | undefined;
  }

  private lookingAt(): [number, number, number] {
    const p = this.ctx.views.lookingAt();
    return p.length >= 3 && p.slice(0, 3).every(Number.isFinite) ? [p[0], p[1], p[2]] : this.viewCentre();
  }

  private viewCentre(): [number, number, number] {
    const p = this.ctx.viewer.getState().position as number[] | undefined;
    return [p?.[0] ?? 0, p?.[1] ?? 0, p?.[2] ?? 0];
  }

  // --------------------------------------------------------- following

  /** Follows the scene: which dataset, its store, its attributes, its layers. */
  private refresh(): void {
    const dataset = this.dataset();
    this.currentDataset = dataset;
    this.currentKind = dataset && this.kindOf(dataset);
    const base = dataset && this.baseLayers(dataset)[0];
    if (base !== this.watching) {
      this.propsOff?.();
      this.watching = base;
      this.propsOff = base === undefined ? undefined : this.ctx.viewer.onSegmentPropertiesChanged(base, () => this.loadProps());
      this.loadProps();
    }
    const source = dataset && this.sourceOf(dataset);
    const kind = this.currentKind;
    const url =
      source &&
      (kind === "zarr-vectors"
        ? storeUrlOfSource(source)
        : kind === "segmentation" || kind === "precomputed-annotations"
          ? precomputedUrl(source)
          : kind === "annotations"
            ? `annotations:${dataset!.id}`
            : undefined);
    if (url !== this.engineUrl) {
      this.engine?.dispose();
      this.engine = undefined;
      this.labels?.dispose();
      this.labels = undefined;
      this.info = undefined;
      this.openFailed = undefined;
      this.engineUrl = url;
      if (url !== undefined && (kind === "segmentation" || kind === "precomputed-annotations")) {
        this.labels = this.engines.labels(url);
        this.evaluateAll();
      } else if (url !== undefined && kind === "annotations") {
        this.evaluateAll();
      } else if (url !== undefined) {
        const engine = this.engines.roi(url);
        this.engine = engine;
        // A tractogram on this computer reads whole streamlines from its file by id.
        void this.ctx.workspace.local.send(url, { capabilities: true }).then(
          (answer) => {
            if (this.engine !== engine || !(answer as { curves?: boolean } | undefined)?.curves) return;
            engine.direct = (ids, level) => this.ctx.workspace.local.send(url, { curves: { level, ids } }) as Promise<{ ids: BigUint64Array; offsets: Uint32Array; positions: Float32Array }>;
          },
          () => {},
        );
        engine.ready.then(
          (info) => {
            if (this.engine !== engine) return;
            this.info = info;
            this.evaluateAll();
            this.sync();
          },
          (e) => {
            this.ctx.log.error(`Could not open ${url} for region tests: ${(e as Error).message}`);
            if (this.engine !== engine) return;
            this.openFailed = `The file could not be opened: ${(e as Error).message}. If it is not drawn either, reload the page once it can be reached.`;
            this.evaluateAll();
            this.sync();
          },
        );
      }
    }
    // Groups that came without a layer (from a link or an example) get one,
    // once the dataset is in the scene; a layer removed later stays removed.
    if (dataset !== undefined && this.dims() !== undefined) {
      for (const { id } of this.groups()) {
        const group = this.saved.groups.find((g) => g.id === id);
        if (group !== undefined && group.layer === undefined) this.ensureLayer(group);
      }
    }
    this.watchGroupLayers();
    if (!this.held) this.writeAnnotations();
    if (this.waiting && this.props !== undefined && this.info !== undefined && this.dims() !== undefined) this.evaluateAll();
    this.sync();
  }

  private loadProps(): void {
    const props = this.watching === undefined ? undefined : this.ctx.viewer.segmentProperties(this.watching);
    // The layer is being made again (a change of its opacity, undo): the same dataset's attributes stand meanwhile.
    if (props === undefined && this.props !== undefined && this.watching !== undefined && this.propsUrl === this.engineUrl) return;
    if (props === this.props || (props !== undefined && this.props !== undefined && props.ids === this.props.ids)) return;
    this.props = props;
    this.propsUrl = this.engineUrl;
    this.rowOf = props && rowIndex(props.ids);
    this.evaluateAll();
    this.sync();
  }

  /** Re-applies a group's answer when its layer is made or replaced (undo, a colour change). */
  private watchGroupLayers(): void {
    const wanted = new Map(this.saved.groups.filter((g) => g.layer !== undefined).map((g) => [g.layer!, g.id]));
    for (const [layer, off] of this.layerWatches) {
      if (!wanted.has(layer)) {
        off();
        this.layerWatches.delete(layer);
      }
    }
    for (const [layer, groupId] of wanted) {
      if (this.layerWatches.has(layer)) continue;
      this.layerWatches.set(
        layer,
        this.ctx.viewer.onSegmentPropertiesChanged(layer, () => {
          const group = this.saved.groups.find((g) => g.id === groupId);
          if (group !== undefined) this.show(group);
        }),
      );
    }
  }

  // ------------------------------------------------------------ groups

  /** The words for the dataset's groups and objects. */
  private nouns(): Nouns {
    return nounsOf(this.kind(), this.info?.geometry);
  }

  /** A new group (with `rois`, when a region makes it), and its layer: one undo step. */
  newGroup(rois: Roi[] = []): void {
    const groups = this.groups();
    const dataset = this.dataset();
    const source = dataset && this.sourceOf(dataset);
    // The first number no group has: one deleted leaves its name free.
    const title = capital(this.nouns().group);
    const names = new Set(this.saved.groups.map((g) => g.name));
    let n = groups.length + 1;
    while (names.has(`${title} ${n}`)) ++n;
    const used = new Set(groups.map((g) => g.colour));
    const group: Group = {
      id: `g${Date.now().toString(36)}`,
      name: `${title} ${n}`,
      colour: PALETTE.find((c) => !used.has(c)) ?? PALETTE[groups.length % PALETTE.length],
      rois,
      filter: emptyFilter(),
      ...(source === undefined ? {} : { source: sourceKey(source) }),
    };
    this.saved = { ...this.saved, groups: [...this.saved.groups, group], editing: group.id, dataset: dataset?.id };
    // The first group fades the rest, once it holds something: how the rest is drawn now is kept with it.
    if (groups.length === 0 && this.rest() === "shown") {
      this.fades = group.id;
      if (this.canFade()) this.saved = { ...this.saved, faint: this.faintRecord() };
    }
    // Its layer is named in the same write as the group (ensureLayer saves).
    if (this.ensureLayer(group) === undefined) this.save();
    this.ctx.ui.showPanel(FILTERING_PANEL);
  }

  // ----------------------------------------------- the rest of the dataset

  /** Whether the dataset's own layers can be drawn faintly: those with an opacity (not annotations). */
  private canFade(): boolean {
    return this.kind() === "zarr-vectors" || this.kind() === "segmentation";
  }

  /** How the dataset's own layers show: as drawn, faintly, or not at all. */
  rest(): Rest {
    const dataset = this.currentDataset;
    const layers = dataset === undefined ? [] : this.baseLayers(dataset);
    if (!layers.some((l) => this.layerInfo(l)?.visible === true)) return "hidden";
    const faint = this.saved.faint ?? {};
    return layers.some((l) => faint[l] !== undefined && this.ctx.viewer.layerSpec(l)?.objectAlpha === faint[l].to) ? "faint" : "shown";
  }

  /** The dataset's own layers' opacities now, to put back after drawing them faintly (those faint already keep theirs). */
  private faintRecord(): NonNullable<Saved["faint"]> {
    const faint = { ...this.saved.faint };
    const to = faintAlpha(this.props?.ids.length ?? 1000);
    for (const layer of this.currentDataset === undefined ? [] : this.baseLayers(this.currentDataset)) {
      const spec = this.ctx.viewer.layerSpec(layer);
      if (faint[layer] !== undefined && spec?.objectAlpha === faint[layer].to) continue;
      faint[layer] = {
        to,
        ...(typeof spec?.objectAlpha === "number" ? { objectAlpha: spec.objectAlpha } : {}),
        ...(typeof spec?.selectedAlpha === "number" ? { selectedAlpha: spec.selectedAlpha } : {}),
      };
    }
    return faint;
  }

  /** Shows the dataset's own layers as drawn, faintly or not at all: one undo step (`quiet`: part of the last one). */
  setRest(mode: Rest, quiet = false): void {
    const dataset = this.currentDataset;
    if (dataset === undefined || mode === this.rest()) return;
    if (mode === "faint" && !quiet) {
      // What to put back is kept with the plugin's state, in the same step.
      this.save({ faint: this.faintRecord() });
      quiet = true;
    }
    const layers = new Set(this.baseLayers(dataset));
    const faint = this.saved.faint ?? {};
    this.ctx.viewer.patchState(
      (ng) => {
        for (const spec of (ng.layers as Json[] | undefined) ?? []) {
          const name = String(spec.name);
          if (!layers.has(name)) continue;
          if (mode === "hidden") spec.visible = false;
          else delete spec.visible;
          const kept = faint[name];
          if (kept === undefined || mode === "hidden") continue;
          if (mode === "faint") {
            spec.objectAlpha = kept.to;
            spec.selectedAlpha = FAINT_SECTION;
          } else if (spec.objectAlpha === kept.to) {
            for (const key of ["objectAlpha", "selectedAlpha"] as const) {
              if (kept[key] === undefined) delete spec[key];
              else spec[key] = kept[key];
            }
          }
        }
      },
      quiet ? { quiet: true } : undefined,
    );
    this.updateAll();
  }

  /** Whether the bundles are coloured by direction, not each in its own colour: as the last one made is. */
  private byDirection(): boolean {
    const specs = this.groups().map((g) => (g.layer === undefined ? undefined : this.ctx.viewer.layerSpec(g.layer)));
    const last = specs.filter((spec) => spec !== undefined).at(-1);
    return last !== undefined && (last.skeletonRendering as { shader?: string } | undefined)?.shader === undefined;
  }

  /** Colours every bundle by direction, or each in its own colour: one undo step. */
  private setByDirection(on: boolean): void {
    const layers = new Set(this.groups().map((g) => g.layer));
    this.ctx.viewer.patchState((ng) => {
      for (const spec of (ng.layers as Json[] | undefined) ?? []) {
        if (!layers.has(String(spec.name))) continue;
        const rendering = { ...(spec.skeletonRendering as Json | undefined) };
        if (on) delete rendering.shader;
        else rendering.shader = OWN_COLOUR_SHADER;
        if (Object.keys(rendering).length === 0) delete spec.skeletonRendering;
        else spec.skeletonRendering = rendering;
      }
    });
    this.updateAll();
  }

  /** The way the rest shows beside groups unless chosen: faint while there are few enough to draw twice over, else hidden. */
  private restBeside(): Rest {
    return this.canFade() && this.linesGeometry() && (this.props?.ids.length ?? Infinity) <= FAINT_OBJECTS ? "faint" : "hidden";
  }

  /** Whether a group is the only thing of the dataset shown. */
  private alone(group: Group): boolean {
    return this.layerInfo(group.layer)?.visible === true && this.rest() === "hidden" && this.groups().every((g) => g.id === group.id || this.layerInfo(g.layer)?.visible !== true);
  }

  /** Shows one group and nothing else of the dataset; when it is alone already, every group again, and the rest as it was. */
  only(group: Group): void {
    const alone = this.alone(group);
    if (!alone) this.restBefore = this.rest();
    const rest = alone ? (this.restBefore ?? this.restBeside()) : "hidden";
    // Changes made together settle as one undo step.
    for (const g of this.groups()) {
      if (g.layer !== undefined && this.layerInfo(g.layer) !== undefined) this.ctx.viewer.setLayerVisible(g.layer, alone || g.id === group.id);
    }
    const dataset = this.currentDataset;
    if (dataset !== undefined && this.rest() !== rest) for (const layer of this.baseLayers(dataset)) this.ctx.viewer.setLayerVisible(layer, rest !== "hidden");
    this.selectGroup(group.id);
    this.writeAnnotations();
    this.updateAll();
  }

  private editing(): Group | undefined {
    const groups = this.groups();
    return groups.find((g) => g.id === this.saved.editing) ?? groups[0];
  }

  private deleteGroup(group: Group): void {
    if (group.layer !== undefined && this.layerInfo(group.layer) !== undefined) this.ctx.workspace.removeLayer(group.layer);
    const groups = this.saved.groups.filter((g) => g.id !== group.id);
    // With the last one goes the layer its regions were written in.
    const regions = this.currentDataset === undefined || this.groups().length > 1 ? undefined : this.roiLayerName(this.currentDataset);
    if (regions !== undefined && this.layerInfo(regions) !== undefined) this.ctx.workspace.removeLayer(regions);
    this.results.delete(group.id);
    this.editedBy.get(group.id)?.controller.abort();
    this.editedBy.delete(group.id);
    this.dropGroupStore(group.id);
    // Its answers still being worked out are dropped when they come (a new token), its timers cleared.
    const exact = this.exactTimers.get(group.id);
    if (exact !== undefined) clearTimeout(exact);
    this.exactTimers.delete(group.id);
    this.nextQuery(group.id);
    this.stops.get(group.id)?.abort();
    this.stops.delete(group.id);
    this.versions.delete(group.id);
    this.saved_.delete(group.id);
    this.saved_.delete(`${group.id} map`);
    this.sizeNotes.delete(group.id);
    this.densities.delete(group.id);
    this.running.delete(group.id);
    this.again.delete(group.id);
    // With the last group gone the dataset shows again, in the same step.
    const rest = this.groups().every((g) => g.id === group.id) ? this.rest() : "shown";
    this.save({ groups, editing: this.saved.editing === group.id ? groups[0]?.id : this.saved.editing });
    if (rest !== "shown") this.setRest("shown", true);
    this.writeAnnotations();
  }

  /**
   * Edits another group.  Not a change of the groups, so not an undo step:
   * it is kept here, and goes into the state with the next change.
   */
  selectGroup(id: string): void {
    if (this.saved.editing === id) return;
    this.saved = { ...this.saved, editing: id };
    this.notify();
    this.writeAnnotations();
    this.sync();
  }

  private startRename(group: Group): void {
    this.renaming = group.id;
    this.selectGroup(group.id);
    this.sync();
  }

  /** The name field a group's row shows while it is renamed: Enter or leaving it keeps the name, Escape does not. */
  private renameInput(group: Group): HTMLInputElement {
    const input = el("input", { class: "text-input", value: group.name, "aria-label": "Group name", spellcheck: "false" }) as HTMLInputElement;
    let done = false;
    const finish = (keep: boolean) => {
      if (done) return;
      done = true;
      this.renaming = undefined;
      if (keep) this.renameGroup(group, input.value);
      this.sync();
    };
    input.addEventListener("click", (e) => e.stopPropagation());
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") finish(true);
      else if (e.key === "Escape") finish(false);
    });
    // Leaving it by a click (on + Sphere, say): kept once that click has landed, not before,
    // or the panel is drawn again under the pointer and the click is lost.
    input.addEventListener("blur", () => {
      const keep = () => finish(true);
      window.addEventListener("click", () => setTimeout(keep, 0), { once: true, capture: true });
      setTimeout(keep, 400);
    });
    // Once it is in the panel (a frame later; a turn where there are no frames).
    const later = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (f: () => void) => setTimeout(f, 0);
    later(() => {
      if (!input.isConnected) return;
      input.focus();
      input.select?.();
    });
    return input;
  }

  private renameGroup(group: Group, name: string): void {
    const trimmed = name.trim();
    if (trimmed === "" || trimmed === group.name) return;
    let layer = group.layer;
    if (layer !== undefined && this.layerInfo(layer) !== undefined) layer = this.ctx.workspace.renameLayer(layer, trimmed);
    this.updateGroup(group.id, (g) => ({ ...g, name: trimmed, layer }));
  }

  private recolour(group: Group, colour: string): void {
    this.updateGroup(group.id, (g) => ({ ...g, colour }));
    if (group.layer !== undefined) {
      const layer = group.layer;
      this.ctx.viewer.patchState((ng) => {
        const spec = (ng.layers as Json[] | undefined)?.find((l) => l.name === layer);
        if (spec !== undefined) spec.segmentDefaultColor = colour;
      });
    }
    this.writeAnnotations();
  }

  /** Makes the group's layer (a view of the dataset without per-object subsources). */
  private ensureLayer(stale: Group): string | undefined {
    // Making a layer refreshes the workspace, which makes the other groups'
    // layers then and there: the caller's copy of a group can be out of date.
    const group = this.saved.groups.find((g) => g.id === stale.id);
    if (group === undefined) return undefined;
    if (group.layer !== undefined && this.layerInfo(group.layer) !== undefined) return group.layer;
    if (this.creating.has(group.id)) return undefined;
    const dataset = this.dataset();
    const url = dataset && this.sourceOf(dataset);
    if (dataset === undefined || url === undefined) return undefined;
    const kind = this.kindOf(dataset);
    this.creating.add(group.id);
    let layer: string;
    // The layer's name is written with the group, then the layer made quietly (it joins that
    // undo step); only a name the workspace had to change is written again.
    const named = (name: string) => {
      this.saved = { ...this.saved, groups: this.saved.groups.map((g) => (g.id === group.id ? { ...g, layer: name } : g)) };
      this.save();
    };
    try {
      named(group.name);
      const spec: Json =
        kind === "annotations" || kind === "precomputed-annotations"
          ? { name: group.name, type: "annotation", source: "local://annotations", annotations: [], annotationColor: group.colour }
          : kind === "segmentation"
            ? { name: group.name, type: "segmentation", source: url, ignoreNullVisibleSet: false, segmentDefaultColor: group.colour }
            : {
                name: group.name,
                type: "segmentation",
                // As Neuroglancer writes it back once it is read (a tractogram has no meshes to leave out, and the
                // annotation colour is given), or that would be a change of the scene, and on a slow page an undo step.
                source: { url, subsources: this.linesGeometry() ? { objects: false } : { objects: false, meshes: false } },
                annotationColor: "#666666",
                notSelectedAlpha: 0,
                ignoreNullVisibleSet: false,
                segmentDefaultColor: group.colour,
                ...(this.linesGeometry() && !this.byDirection() ? { skeletonRendering: { shader: OWN_COLOUR_SHADER } } : {}),
              };
      // Part of making the group (whose state change is the undo step), not a step of its own.
      layer = this.ctx.workspace.addLayer(dataset.id, spec, { quiet: true });
      if (layer !== group.name) named(layer);
    } finally {
      this.creating.delete(group.id);
    }
    this.watchGroupLayers();
    this.show(this.saved.groups.find((g) => g.id === group.id)!);
    return layer;
  }

  private setGroupVisible(group: Group, visible: boolean): void {
    if (group.layer !== undefined && this.layerInfo(group.layer) !== undefined) this.ctx.viewer.setLayerVisible(group.layer, visible);
    else if (visible) this.ensureLayer(group);
    this.writeAnnotations();
  }

  // ------------------------------------------------------------- regions

  /**
   * Waits for a click in a view and places something there: a region in the
   * group being edited, or (`fresh`) one that starts a group of its own.
   * Asked again for the same while waiting, it goes to the views' centre (a
   * label, which only a click can choose, stops waiting instead).
   */
  place(what: Placed, fresh = this.editing() === undefined): void {
    if (this.dataset() === undefined) {
      this.ctx.ui.toast("Open a tractogram, a segmentation or annotations to filter them.", "error", this.openAction());
      return;
    }
    const waiting = this.placing;
    this.editor.stop();
    this.stopPlacing();
    if (waiting?.what === what && waiting.fresh === fresh) {
      if (what !== "label") this.addRoi(what, this.viewCentre(), fresh);
      return;
    }
    if (what === "label") this.readLabelNames();
    const put = (at: number[]) => {
      if (at.length < 3 || !at.slice(0, 3).every(Number.isFinite)) return;
      if (what === "label") {
        const mask = this.labelAtMouse();
        if (mask === undefined) {
          this.ctx.ui.toast(`No label there: click a coloured part of ${this.labelLayers().join(" or ")}, in a section.`);
          return;
        }
        this.stopPlacing();
        this.addRoi("mask", [at[0], at[1], at[2]], fresh, mask);
        return;
      }
      this.stopPlacing();
      this.addRoi(what, [at[0], at[1], at[2]], fresh);
    };
    const pick = this.ctx.views.pick(put);
    // Escape gives it up, wherever the keyboard is.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      this.stopPlacing();
    };
    window.addEventListener("keydown", onKey, true);
    this.placing = {
      what,
      fresh,
      put,
      off: () => {
        pick();
        window.removeEventListener("keydown", onKey, true);
      },
    };
    this.syncShapes();
    this.updateAll();
  }

  /** What a message that needs data offers. */
  private openAction(): { label: string; run(): void } {
    return { label: "Open data…", run: () => void this.ctx.commands.invoke("dataset.add") };
  }

  /** A copy of a box drawn elsewhere, as a region of the edited group (a new one without). */
  takeBox(box: SharedBox): void {
    const { lower, upper, turned } = uprightOf(box);
    const lengths = [0, 1, 2].map((k) => upper[k] - lower[k]) as Roi["size"];
    if (lengths.some((v) => !(v > 0))) return this.ctx.ui.toast("This box is flat. Give it a depth first.", "error");
    this.stopPlacing();
    this.addRoi("box", [0, 1, 2].map((k) => (lower[k] + upper[k]) / 2) as Roi["center"], this.editing() === undefined, undefined, lengths);
    if (turned) this.ctx.ui.toast("The box is turned. Regions here lie along x, y and z, so this is the box round it.");
  }

  /** The boxes among the regions, for the other tools. */
  shared(): SharedBox[] {
    return this.groups().flatMap((g) =>
      g.rois.flatMap((roi, i) => (roi.shape === "box" ? [boxBetween(roi.id, `${regionName(roi, i)} · ${g.name}`, roi.center.map((c, k) => c - Math.abs(roi.size[k]) / 2), roi.center.map((c, k) => c + Math.abs(roi.size[k]) / 2))] : [])),
    );
  }

  /** Waits for a click no more. */
  private stopPlacing(): void {
    if (this.placing === undefined) return;
    this.placing.off();
    this.placing = undefined;
    this.syncShapes();
    this.updateAll();
  }

  /** The scene's label images whose voxels can be read. */
  private labelLayers(): string[] {
    return this.kind() === "zarr-vectors" ? readableImages(this.ctx, ["segmentation"]) : [];
  }

  /** The label under the mouse in the first label image that shows one there, as a mask; with its name when its table gives one. */
  private labelAtMouse(): Roi["mask"] {
    const values = this.ctx.viewer.cursor().values;
    for (const layer of this.labelLayers()) {
      const label = labelOf(values[layer]);
      if (label === undefined || label === 0n) continue;
      const name = this.labelNames.get(layer)?.get(String(label));
      return { layer, label: Number(label), ...(name === undefined ? {} : { name }) };
    }
    return undefined;
  }

  /** Reads the label images' tables of names, for those that have one. */
  private readLabelNames(): void {
    const tables = this.ctx.viewer.lookupTables;
    for (const layer of this.labelLayers()) {
      const url = tables.of(layer);
      if (url === undefined) this.labelNames.delete(layer);
      else tables.load(url).then((t) => void this.labelNames.set(layer, new Map(t.entries.map((e) => [String(e.value), e.name]))), () => {});
    }
  }

  /**
   * A new region at `center` (else where the user is looking: the place the
   * mouse was last over in a view, or the views' centre), selected so it can
   * be dragged at once; in the group being edited, or (`fresh`) a new one.
   */
  private addRoi(shape: RoiShape, center = this.lookingAt(), fresh = false, label?: Roi["mask"], lengths?: Roi["size"]): void {
    // A mask needs an image to be one: the label volume added last, else the image added last.
    const image = shape === "mask" ? (label?.layer ?? readableImages(this.ctx, ["segmentation"]).at(-1) ?? readableImages(this.ctx).at(-1)) : undefined;
    if (shape === "mask" && image === undefined) {
      this.ctx.ui.toast("Open an image or label volume (OME-Zarr, NIfTI, precomputed) to use as a mask.", "error", this.openAction());
      return;
    }
    // A fifth of a level-0 chunk, in global units: 5–6 mm on a typical
    // tractogram.  Without a store (a segmentation, annotations): about 40
    // screen pixels of the sections.
    const info = this.info;
    const dims = this.dims();
    const scale = Number((this.ctx.viewer.getState() as { crossSectionScale?: number }).crossSectionScale);
    let size = Number.isFinite(scale) && scale > 0 ? Number((scale * 40).toPrecision(2)) : 5;
    if (info !== undefined && dims !== undefined) {
      const stored = Math.min(...info.levels[0].chunkShape) / 6;
      const factor = (dims[info.axisNames[0]]?.[0] ?? 1) / (info.axisScales[0] || 1);
      size = Math.round((stored / factor) * 10) / 10;
    }
    const roi: Roi = {
      id: `r${Date.now().toString(36)}`,
      shape,
      center: center.map((v) => tidy(v, size)) as Roi["center"],
      radius: size,
      size: lengths ?? [size * 2, size * 2, size * 2],
      op: "and",
      // A disk lies across z (an axial plane) until another axis is chosen.
      ...(shape === "disk" ? { axis: 2, radius: size * 2 } : {}),
      ...(image !== undefined ? { mask: label ?? { layer: image } } : {}),
    };
    const group = fresh ? undefined : this.editing();
    if (group === undefined) {
      // The region makes the group, in one undo step.
      this.newGroup([roi]);
    } else {
      this.updateGroup(group.id, (g) => ({ ...g, rois: [...g.rois, roi] }));
      this.ensureLayer(this.editing()!);
    }
    this.writeAnnotations();
    this.evaluateGroup(this.editing()!);
    this.sync();
    if (shape !== "mask") this.ctx.views.select(roi.id);
  }

  private updateRoi(group: Group, roiId: string, patch: Partial<Roi>, soon = false): void {
    this.updateGroup(group.id, (g) => ({ ...g, rois: g.rois.map((r) => (r.id === roiId ? { ...r, ...patch } : r)) }), soon);
    // The shape follows the mouse; the layer, a change of the whole scene, is written once it is let go.
    if (soon) this.syncShapes();
    else this.writeAnnotations();
    this.evaluateGroup(this.saved.groups.find((g) => g.id === group.id)!, false, soon);
  }

  /** Makes a group's regions half as large again: when nothing passes, the place is often only just missed. */
  private enlarge(group: Group): void {
    const grow = (v: number) => Number((v * 1.5).toPrecision(3));
    this.updateGroup(group.id, (g) => ({ ...g, rois: g.rois.map((r) => (r.op === "not" || r.shape === "mask" ? r : { ...r, radius: grow(r.radius), size: r.size.map(grow) as Roi["size"] })) }));
    this.writeAnnotations();
    this.evaluateGroup(this.saved.groups.find((g) => g.id === group.id)!);
    this.sync();
  }

  private removeRoi(group: Group, roiId: string): void {
    this.updateGroup(group.id, (g) => ({ ...g, rois: g.rois.filter((r) => r.id !== roiId) }));
    this.writeAnnotations();
    this.evaluateGroup(this.saved.groups.find((g) => g.id === group.id)!);
  }

  // ------------------------------------------ regions as shapes in the views

  /** The groups whose regions show in the views: the one being edited, and those whose layer is visible. */
  private shownGroups(): Group[] {
    return this.groups().filter((group) => group.id === this.saved.editing || this.layerInfo(group.layer)?.visible === true);
  }

  /**
   * Puts each shown region in the views as a shape with handles (a mask is
   * its image's voxels, shown by its own layer): dragging one writes what
   * its sliders write.
   */
  private syncShapes(): void {
    const dims = this.dims();
    // While clicks choose streamlines, the regions are out of their way (a large one covers them all): their layer too.
    const hide = this.editor.waiting && this.currentDataset !== undefined ? this.roiLayerName(this.currentDataset) : undefined;
    if (hide !== this.regionsHidden) {
      if (this.regionsHidden !== undefined) this.ctx.viewer.hideLayerDrawing(this.regionsHidden, false);
      if (hide !== undefined) this.ctx.viewer.hideLayerDrawing(hide, true);
      this.regionsHidden = hide;
    }
    const want = new Map<string, { shape: ViewShape; key: string }>();
    if (this.currentDataset !== undefined && dims !== undefined && !this.editor.waiting) {
      const scales = Object.values(dims)
        .slice(0, 3)
        .map(([scale]) => scale);
      for (const group of this.shownGroups()) {
        group.rois.forEach((roi, i) => {
          if (roi.shape === "mask") return;
          const shape = this.roiShape(group, roi, i, scales);
          want.set(roi.id, { shape, key: JSON.stringify([group.id, group.name, group.colour, group.id === this.saved.editing, this.placing !== undefined, i, roi.shape, roi.center, roi.radius, roi.size, roi.axis, scales]) });
        });
      }
    }
    for (const [id, { handle }] of this.shapes) {
      if (want.has(id)) continue;
      handle.dispose();
      this.shapes.delete(id);
    }
    for (const [id, { shape, key }] of want) {
      const had = this.shapes.get(id);
      if (had?.key === key) continue;
      if (had !== undefined) {
        had.handle.update(shape);
        had.key = key;
      } else this.shapes.set(id, { handle: this.ctx.views.add(shape), key });
    }
    this.cardSync?.();
  }

  /** A region as a shape: a sphere (a disk as a flat one) or a box, in its group's colour. */
  private roiShape(group: Group, roi: Roi, index: number, scales: number[]): ViewShape {
    const base = {
      id: roi.id,
      label: `${regionName(roi, index)} · ${group.name}`,
      colour: group.colour,
      // Its letter, as the panel's sentence names it: the edited group's only, or two would be "A".
      ...(group.id === this.saved.editing ? { caption: { text: letter(index) } } : { caption: undefined }),
      card: (host: HTMLElement) => this.regionCard(host, group.id, roi.id),
      // While a click is waited for, a click on a region that is there already places the new one too.
      onClick: this.placing === undefined ? undefined : () => this.placing?.put(mousePoint(this.ctx.viewer.cursor()) ?? []),
    };
    // While dragged, a preview and no undo step; let go, one undo step.
    const edit = (patch: Partial<Roi>, done: boolean) => {
      const g = this.saved.groups.find((x) => x.id === group.id);
      if (g !== undefined) this.updateRoi(g, roi.id, patch, !done);
    };
    if (roi.shape === "box") {
      const half = roi.size.map((s) => Math.abs(s) / 2);
      return {
        ...base,
        kind: "box",
        lower: roi.center.map((c, k) => c - half[k]),
        upper: roi.center.map((c, k) => c + half[k]),
        onChange: ({ lower, upper }, done) =>
          edit(
            {
              center: [0, 1, 2].map((k) => tidy((lower[k] + upper[k]) / 2, Math.abs(upper[k] - lower[k]))) as Roi["center"],
              size: [0, 1, 2].map((k) => tidy(Math.max(0.1, Math.abs(upper[k] - lower[k])), Math.abs(upper[k] - lower[k]))) as Roi["size"],
            },
            done,
          ),
      };
    }
    // The radius is in units of the first axis: as many of each axis's units.
    const per = (k: number) => (scales[0] > 0 && scales[k] > 0 ? scales[0] / scales[k] : 1);
    const flat = roi.shape === "disk" ? (roi.axis ?? 2) : -1;
    const across = flat === 0 ? 1 : 0;
    return {
      ...base,
      kind: "sphere",
      centre: [...roi.center],
      radii: [0, 1, 2].map((k) => roi.radius * per(k) * (k === flat ? DISK_THICKNESS : 1)),
      uniform: true,
      onChange: ({ centre, radii }, done) => {
        const radius = Math.max(0.1, radii[across] / per(across));
        edit({ center: [0, 1, 2].map((k) => tidy(centre[k], radius)) as Roi["center"], radius: tidy(radius, radius) }, done);
      },
    };
  }

  /** The floating card of a region selected in a view: what it asks of tracks, its exact place and size, delete. */
  private regionCard(host: HTMLElement, groupId: string, roiId: string): Disposer {
    const current = () => {
      const group = this.saved.groups.find((g) => g.id === groupId);
      const roi = group?.rois.find((r) => r.id === roiId);
      return group && roi ? { group, roi } : undefined;
    };
    const first = current();
    if (first === undefined) return () => {};
    const { roi } = first;
    const set = (patch: (r: Roi) => Partial<Roi>) => {
      const c = current();
      if (c !== undefined) this.updateRoi(c.group, roiId, patch(c.roi));
    };
    const updates: (() => void)[] = [];
    // What moving it does, beside it: the group's count.
    const count = el("span", { class: "readout" });
    updates.push(() => {
      const group = current()?.group;
      count.textContent = group === undefined ? "" : this.countText(group);
    });
    const role = this.roleSelect(roi, set);
    updates.push(() => role.set(roleOf(current()?.roi ?? roi)));
    const round = (v: number) => Math.round(v * 100) / 100;
    const value = (label: string, get: (r: Roi) => number, patch: (r: Roi, v: number) => Partial<Roi>) => {
      const input = numberInput(round(get(roi)), (v) => set((r) => patch(r, v)), { "aria-label": label, step: "0.5" });
      updates.push(() => {
        const c = current();
        if (c !== undefined) input.set(round(get(c.roi)));
      });
      return [el("span", { class: "muted" }, label), input];
    };
    const centre = (k: number) => (r: Roi, v: number) => ({ center: r.center.map((c, i) => (i === k ? v : c)) as Roi["center"] });
    const size = (k: number) => (r: Roi, v: number) => ({ size: r.size.map((c, i) => (i === k ? Math.max(0.1, v) : c)) as Roi["size"] });
    const values = [
      ...value("x", (r) => r.center[0], centre(0)),
      ...value("y", (r) => r.center[1], centre(1)),
      ...value("z", (r) => r.center[2], centre(2)),
      ...(roi.shape === "box"
        ? [...value("Width", (r) => r.size[0], size(0)), ...value("Height", (r) => r.size[1], size(1)), ...value("Depth", (r) => r.size[2], size(2))]
        : value("Radius", (r) => r.radius, (_r, v) => ({ radius: Math.max(0.1, v) }))),
    ];
    host.append(
      count,
      role,
      el("div", { class: "view-card-grid" }, ...values),
      ...[this.unitNote()].filter((n) => n !== null),
      el(
        "div",
        { class: "row" },
        button("Go to", () => {
          const c = current();
          if (c !== undefined) this.ctx.viewer.setPosition([...c.roi.center]);
        }, "Move the views to it"),
        el("span", { class: "spacer" }),
        button("Delete", () => {
          const c = current();
          if (c !== undefined) this.removeRoi(c.group, roiId);
        }, "Delete this region", "btn small danger"),
      ),
    );
    const sync = () => updates.forEach((u) => u());
    sync();
    this.cardSync = sync;
    return () => {
      if (this.cardSync === sync) this.cardSync = undefined;
    };
  }

  /** Whether the dataset's objects have ends to ask about: lines (streamlines, skeletons). */
  private hasEnds(): boolean {
    return this.kind() === "zarr-vectors" && /^(streamline|polyline|line|skeleton|graph)s?$/.test(this.info?.geometry ?? "");
  }

  /** The one choice of what a region asks: through it, not through it, an end in it… */
  private roleSelect(roi: Roi, set: (patch: () => Partial<Roi>) => void): Settable<HTMLSelectElement, string> {
    return select(roleOptions(this.hasEnds() && roi.shape !== "disk"), roleOf(roi), (v) => set(() => rolePatch(v as Role)), `What it asks of the ${this.nouns().objects}`);
  }

  // -------------------------------------------- regions in the viewer

  private roiLayerName(dataset: DatasetInfo): string {
    return `${dataset.name} regions`;
  }

  /** The annotations the regions layer should hold: the shown groups' regions, in their colours. */
  private desiredAnnotations(): Json[] {
    // As Neuroglancer writes them (32-bit numbers, this order), or its writing them back would be a change of the scene.
    const single = (p: number[]) => p.map(Math.fround);
    const out: Json[] = [];
    for (const group of this.shownGroups()) {
      group.rois.forEach((roi, i) => {
        // A mask is its image's voxels, shown by its own layer.
        if (roi.shape === "mask") return;
        const description = `${group.name}: ${roi.op.toUpperCase()} ${roi.shape} ${i + 1}`;
        const rest = (type: string) => ({ type, id: roi.id, description, props: [group.colour] });
        if (roi.shape === "sphere") {
          out.push({ center: single(roi.center), radii: single([roi.radius, roi.radius, roi.radius]), ...rest("ellipsoid") });
        } else if (roi.shape === "disk") {
          // A flat ellipsoid: thin across its axis.
          const radii = [0, 1, 2].map((k) => (k === (roi.axis ?? 2) ? roi.radius * DISK_THICKNESS : roi.radius));
          out.push({ center: single(roi.center), radii: single(radii), ...rest("ellipsoid") });
        } else {
          const half = roi.size.map((s) => s / 2);
          out.push({
            pointA: single(roi.center.map((c, k) => c - half[k])),
            pointB: single(roi.center.map((c, k) => c + half[k])),
            ...rest("axis_aligned_bounding_box"),
          });
        }
      });
    }
    return out;
  }

  /** Writes the regions into their annotation layer, making it when needed. */
  private writeAnnotations(): void {
    this.syncShapes();
    const dataset = this.dataset();
    const dims = this.dims();
    if (dataset === undefined || dims === undefined) return;
    const name = this.roiLayerName(dataset);
    const desired = this.desiredAnnotations();
    const ng = this.ctx.viewer.getState();
    const layers = (ng.layers as Json[] | undefined) ?? [];
    const current = layers.find((l) => l.name === name);
    if (current === undefined && desired.length === 0) return;
    // Neuroglancer keeps coordinates as 32-bit floats: compare to a tolerance,
    // or every write would look like a change and be written again.
    const round = (v: unknown) => (Array.isArray(v) ? v.map((x) => Math.round(Number(x) * 1e3) / 1e3) : v);
    const normalise = (list: unknown) =>
      JSON.stringify(
        ((list as Json[] | undefined) ?? []).map((a) => [a.type, a.id, round(a.center), round(a.radii), round(a.pointA), round(a.pointB), a.props, a.description ?? ""]),
      );
    this.written = new Set(desired.map((a) => String(a.id)));
    if (current !== undefined && normalise(current.annotations) === normalise(desired)) return;
    this.ctx.viewer.patchState((state) => {
      const list = ((state.layers as Json[] | undefined) ?? []) as Json[];
      const spec = list.find((l) => l.name === name);
      if (spec !== undefined) {
        spec.annotations = desired;
        return;
      }
      list.push({
        type: "annotation",
        name,
        source: { url: "local://annotations", transform: { outputDimensions: dims } },
        annotationProperties: [{ id: "color", type: "rgb", default: "#e3a95e" }],
        shader: "void main() {\n  setColor(prop_color());\n}\n",
        annotations: desired,
      });
      state.layers = list;
       }, { quiet: true });
  }

  /**
   * Reads regions back from the annotation layer: one moved in a view moves
   * in its group, one deleted there is deleted, and an ellipsoid or box
   * drawn there joins the group being edited.
   */
  private readAnnotations(): void {
    // On every view change: the dataset as of the last refresh, and only the regions layer's own state.
    const dataset = this.currentDataset;
    if (dataset === undefined || this.held) return;
    const spec = this.ctx.viewer.layerSpec(this.roiLayerName(dataset));
    if (spec === undefined) return;
    const annotations = (spec.annotations as Json[] | undefined) ?? [];
    const byId = new Map(annotations.map((a) => [String(a.id), a]));
    // Deleted in a view: written there by this plugin, and gone now.  (A
    // region of a group just switched on is expected but not yet written.)
    const shownIds = this.written;
    // To the precision Neuroglancer keeps (32-bit floats).
    const tolerance = (v: number) => Math.max(1e-4, Math.abs(v) * 1e-5);
    const close = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) <= tolerance(v));
    let changed = false;
    let lost = false;
    for (const id of byId.keys()) this.seen.add(id);
    const groups = this.saved.groups.map((group) => {
      let groupChanged = false;
      const rois: Roi[] = [];
      for (const roi of group.rois) {
        const a = byId.get(roi.id);
        if (a === undefined) {
          // Deleted in the view: only regions the layer was showing, and had been seen holding.
          if (shownIds.has(roi.id) && this.seen.has(roi.id)) {
            this.seen.delete(roi.id);
            changed = groupChanged = true;
            continue;
          }
          if (shownIds.has(roi.id)) lost = true;
          rois.push(roi);
          continue;
        }
        let next = roi;
        if (a.type === "ellipsoid" && Array.isArray(a.center) && Array.isArray(a.radii)) {
          const center = (a.center as number[]).slice(0, 3) as [number, number, number];
          const radius = Math.max(...(a.radii as number[]).slice(0, 3));
          // A disk stays one (its ellipsoid is flat); else a sphere.
          if (!close(center, roi.center) || !close([radius], [roi.radius])) next = { ...roi, shape: roi.shape === "disk" ? "disk" : "sphere", center, radius };
        } else if (a.type === "axis_aligned_bounding_box" && Array.isArray(a.pointA) && Array.isArray(a.pointB)) {
          const pa = a.pointA as number[];
          const pb = a.pointB as number[];
          const center = [0, 1, 2].map((k) => (pa[k] + pb[k]) / 2) as [number, number, number];
          const size = [0, 1, 2].map((k) => Math.abs(pb[k] - pa[k])) as [number, number, number];
          if (!close(center, roi.center) || !close(size, roi.size)) next = { ...roi, shape: "box", center, size };
        }
        if (next !== roi) changed = groupChanged = true;
        rois.push(next);
      }
      return groupChanged ? { ...group, rois } : group;
    });
    // New shapes drawn with Neuroglancer's own tools join the edited group.
    const known = new Set(this.saved.groups.flatMap((g) => g.rois.map((r) => r.id)));
    const editing = this.editing();
    const drawn: Roi[] = [];
    for (const a of annotations) {
      const id = String(a.id);
      if (known.has(id) || editing === undefined) continue;
      if (a.type === "ellipsoid" && Array.isArray(a.center)) {
        drawn.push({ id, shape: "sphere", center: (a.center as number[]).slice(0, 3) as [number, number, number], radius: Math.max(...((a.radii as number[]) ?? [5]).slice(0, 3)), size: [10, 10, 10], op: "and" });
      } else if (a.type === "axis_aligned_bounding_box" && Array.isArray(a.pointA) && Array.isArray(a.pointB)) {
        const pa = a.pointA as number[];
        const pb = a.pointB as number[];
        drawn.push({
          id,
          shape: "box",
          center: [0, 1, 2].map((k) => (pa[k] + pb[k]) / 2) as [number, number, number],
          radius: 5,
          size: [0, 1, 2].map((k) => Math.abs(pb[k] - pa[k])) as [number, number, number],
          op: "and",
        });
      }
    }
    if (lost) {
      // Written but never there: write the regions again (written ids stay, so they are kept meanwhile).
      queueMicrotask(() => this.writeAnnotations());
      if (!changed && drawn.length === 0) return;
    }
    for (const id of [...this.written]) if (!byId.has(id) && !(lost && this.groups().some((g) => g.rois.some((r) => r.id === id)))) this.written.delete(id);
    for (const roi of drawn) this.written.add(roi.id);
    if (!changed && drawn.length === 0) return;
    const next = groups.map((g) => (editing !== undefined && g.id === editing.id && drawn.length > 0 ? { ...g, rois: [...g.rois, ...drawn] } : g));
    const moved = next.filter((g, i) => g !== this.saved.groups[i]);
    this.saved = { ...this.saved, groups: next };
    // A drag sends many small moves: preview each, save when it stops.
    this.saveSoon();
    for (const g of moved) this.evaluateGroup(g);
    if (drawn.length > 0) this.writeAnnotations();
    this.sync();
  }

  // -------------------------------------------------------- evaluation

  /**
   * A new query for a group: answers to the ones before are dropped when they
   * come (a new token), and their tests still running are cancelled.
   */
  private nextQuery(id: string): { token: number; signal: AbortSignal } {
    const token = (this.tokens.get(id) ?? 0) + 1;
    this.tokens.set(id, token);
    this.stops.get(id)?.abort();
    const stop = new AbortController();
    this.stops.set(id, stop);
    return { token, signal: stop.signal };
  }

  /** Works a group's answer out again, at once (after it failed). */
  private retry(id: string): void {
    if (this.openFailed !== undefined) {
      // Opened again, by a new reader; its groups are counted when it has.
      this.engineUrl = undefined;
      this.openedAgain = true;
      this.refresh();
      return this.evaluateAll();
    }
    const group = this.groups().find((g) => g.id === id);
    if (group !== undefined) this.evaluateGroup(group, true);
  }

  private evaluateAll(): void {
    this.waiting = false;
    for (const group of this.groups()) this.evaluateGroup(group, true);
  }

  /**
   * Works out a group's answer: a preview from a coarse level at once, then,
   * when its regions have stayed put a moment, the exact one from level 0
   * (`dragging`: at once and again as they move, when that takes no time).
   */
  private evaluateGroup(group: Group, exactNow = false, dragging = false): void {
    const kind = this.kind();
    if (kind === "segmentation" || kind === "annotations" || kind === "precomputed-annotations") return this.evaluateOther(group, kind);
    // While a region is dragged over an area already read, one count follows another as it goes: a new one for
    // every move would cancel them all until the mouse rests.
    const live = dragging && this.quick.has(group.id);
    if (live && this.running.has(group.id)) {
      this.again.add(group.id);
      return;
    }
    this.running.delete(group.id);
    this.again.delete(group.id);
    const props = this.props;
    const rowOf = this.rowOf;
    const dims = this.dims();
    const { token, signal } = this.nextQuery(group.id);
    const current = () => this.tokens.get(group.id) === token;
    if (this.info?.objects === false) {
      this.setResult(group, { mask: undefined, count: 0, state: "error", detail: "This store has no objects to group." });
      return;
    }
    if (this.openFailed !== undefined) {
      this.setResult(group, { mask: undefined, count: 0, state: "error", detail: this.openFailed });
      return;
    }
    if (props === undefined || rowOf === undefined) {
      this.waiting = true;
      this.setResult(group, { mask: undefined, count: 0, state: "waiting", detail: `Reading the ${this.nouns().objects}' attributes…${this.openedAgain ? " If this stays, reload the page." : ""}` });
      return;
    }
    const n = props.ids.length;
    const attributes = isEmptyFilter(group.filter) ? undefined : computeMask(props, group.filter);
    if (group.rois.length === 0) {
      if (attributes === undefined) {
        this.setResult(group, { mask: new Uint8Array(n), count: 0, state: "empty", detail: "Add a region or an attribute range to choose objects." });
      } else {
        this.setResult(group, { mask: attributes, count: countPassing(attributes), state: "exact", detail: "attributes only" });
      }
      return;
    }
    const engine = this.engine;
    const info = this.info;
    if (engine === undefined || info === undefined || dims === undefined) {
      this.waiting = true;
      this.setResult(group, { mask: undefined, count: 0, state: "waiting", detail: "Opening the store…" });
      return;
    }
    // Masks need their image's levels first: read once, then the group is worked out again.
    const unread = group.rois.filter((r) => r.shape === "mask" && this.maskLevelsOf(r) === undefined);
    if (unread.length > 0) {
      this.setResult(group, { mask: undefined, count: 0, state: "waiting", detail: "Reading the mask's image…" });
      Promise.all(unread.map((r) => this.loadMaskLevels(r, engine))).then(
        () => current() && this.evaluateGroup(group, exactNow),
        (e) => current() && this.setResult(group, { mask: undefined, count: 0, state: "error", detail: `The mask: ${(e as Error).message}` }),
      );
      return;
    }
    let geometries: RoiGeometry[];
    try {
      geometries = group.rois.map((r) => (r.shape === "mask" ? { ...toStore(r, dims, info), maskSource: this.maskSource(r, dims, info) } : toStore(r, dims, info)));
    } catch (e) {
      this.setResult(group, { mask: undefined, count: 0, state: "error", detail: (e as Error).message });
      return;
    }
    const combine = (results: RoiResult[]) =>
      groupMask(
        n,
        attributes,
        results.map((r, i) => ({ op: group.rois[i].op as RoiOp, rows: rowMask(n, r.ids, rowOf) })),
      );
    const preview = previewLevel(info);
    if (live) {
      // The count before stands for the moment the next one takes.
    } else if (preview === undefined || exactNow) {
      this.setResult(group, { ...(this.results.get(group.id) ?? { mask: undefined, count: 0 }), state: "computing", detail: "Counting…" });
    } else {
      this.setResult(group, { ...(this.results.get(group.id) ?? { mask: undefined, count: 0 }), state: "computing", detail: "Previewing…" });
      void Promise.all(geometries.map((g) => engine.evaluate(g, preview, undefined, signal))).then(
        (results) => {
          // The exact answer can come first (its levels are cached): a late preview must not replace it.
          if (!current() || this.results.get(group.id)?.state === "exact") return;
          const mask = combine(results);
          const sample = percentText((info.levels[preview].vertexCount ?? 0) / (info.levels[0].vertexCount || 1));
          this.setResult(group, { mask, count: countPassing(mask), state: "preview", detail: `Counted in a sample (about ${sample} of the points); counting every one…` });
        },
        () => {},
      );
    }
    const old = this.exactTimers.get(group.id);
    if (old !== undefined) clearTimeout(old);
    this.exactTimers.set(
      group.id,
      setTimeout(
        () => {
          this.exactTimers.delete(group.id);
          if (!current()) return;
          this.running.add(group.id);
          /** This count is over: the next, where the region has been dragged meanwhile. */
          const next = () => {
            this.running.delete(group.id);
            const moved = this.again.delete(group.id) ? this.saved.groups.find((g) => g.id === group.id) : undefined;
            if (moved !== undefined) this.evaluateGroup(moved, false, true);
          };
          const progress = new Map<string, [number, number]>();
          const report = () => {
            let done = 0;
            let total = 0;
            for (const [d, t] of progress.values()) {
              done += d;
              total += t;
            }
            if (!current()) return;
            const prior = this.results.get(group.id);
            if (prior?.state === "exact") return;
            const detail = `Counting every one: ${done} of ${total} pieces of the file read…`;
            if (prior?.state === "preview" || prior?.state === "computing") {
              // The answer is the same, only how far the count has got: the panel catches up a few times a second.
              this.results.set(group.id, { ...prior, detail });
              this.updateSoon();
            } else this.setResult(group, { ...(prior ?? { mask: undefined, count: 0 }), state: "computing", detail });
          };
          void Promise.all(
            geometries.map((g, i) =>
              engine.evaluate(
                g,
                0,
                (done, total) => {
                  progress.set(group.rois[i].id, [done, total]);
                  report();
                },
                signal,
              ),
            ),
          ).then(
            (results) => {
              if (!current()) return;
              const mask = combine(results);
              results.forEach((r, i) => this.roiStatus.set(group.rois[i].id, `${counted(r.ids.length, this.nouns())} by itself, in ${(r.ms / 1000).toFixed(r.ms < 1000 ? 2 : 1)} s`));
              const ms = Math.max(...results.map((r) => r.ms));
              if (ms < QUICK_MS) this.quick.add(group.id);
              else this.quick.delete(group.id);
              this.setResult(group, { mask, count: countPassing(mask), state: "exact", detail: `exact, from level 0 in ${(ms / 1000).toFixed(ms < 1000 ? 2 : 1)} s` });
              next();
            },
            (e) => {
              if (!current()) return;
              this.setResult(group, { mask: undefined, count: 0, state: "error", detail: (e as Error).message });
              next();
            },
          );
        },
        exactNow || live ? 0 : EXACT_DELAY_MS,
      ),
    );
  }

  // ------------------------------------------------------------ masks

  /** The image store a mask's layer reads (OME-Zarr, NIfTI as virtual OME-Zarr, precomputed). */
  private maskStore(roi: Roi): string | undefined {
    return roi.mask === undefined ? undefined : layerStore(this.ctx, roi.mask.layer);
  }

  private maskLevelsOf(roi: Roi): MaskLevel[] | undefined {
    const store = this.maskStore(roi);
    return store === undefined ? undefined : this.maskLevels.get(store);
  }

  private async loadMaskLevels(roi: Roi, engine: RoiEngine): Promise<void> {
    const store = this.maskStore(roi);
    if (store === undefined) throw new Error(`${roi.mask?.layer ?? "no layer"} is not an image that can be read (OME-Zarr, NIfTI and precomputed images can be)`);
    const levels = await engine.maskLevels(store);
    this.maskLevels.set(store, levels.map((l) => ({ size: l.size, voxelToRas: Float64Array.from(l.voxelToRas) })));
  }

  /**
   * What the worker reads for a mask: its image's finest level of at most
   * MASK_VOXELS voxels, and the map from the store's coordinates to that
   * level's voxels (through the viewer's coordinates, and the mask layer's
   * placement there).
   */
  private maskSource(roi: Roi, dims: Dimensions, info: StoreInfo): MaskSource {
    const levels = this.maskLevelsOf(roi)!;
    const m = roi.mask!;
    // The finest level within the budget; the coarsest when none is.
    const index = levels.findIndex((l) => l.size[0] * l.size[1] * l.size[2] <= MASK_VOXELS);
    const level = index === -1 ? levels[levels.length - 1] : levels[index];
    return { store: this.maskStore(roi)!, level: levels.indexOf(level), storeToVoxel: this.storeToVoxel(m.layer, level.voxelToRas, dims, info), ...(m.threshold === undefined ? {} : { threshold: m.threshold }), ...(m.label === undefined ? {} : { label: m.label }) };
  }

  private storeToVoxel(layer: string, voxelToRas: ArrayLike<number>, dims: Dimensions, info: StoreInfo): number[] {
    return storeToVoxel(this.ctx, layer, voxelToRas, dims, info);
  }

  /** A region in nanometres, from the viewer's coordinates. */
  private toNm(roi: Roi, nm: [number, number, number]): NmRegion {
    // Masks are read only for Zarr Vectors stores: on others, nothing is in one.
    if (roi.shape === "mask") return { shape: "box", center: [NaN, NaN, NaN], radius: 0, size: [0, 0, 0] };
    if (roi.shape === "disk") {
      // Labels and annotations test a disk as a flat box: its width, a quarter of its radius thick.
      const size = [0, 1, 2].map((k) => (k === (roi.axis ?? 2) ? roi.radius / 2 : 2 * roi.radius) * nm[k]) as [number, number, number];
      return { shape: "box", center: [0, 1, 2].map((k) => roi.center[k] * nm[k]) as [number, number, number], radius: roi.radius * nm[0], size };
    }
    return {
      shape: roi.shape,
      center: [0, 1, 2].map((k) => roi.center[k] * nm[k]) as [number, number, number],
      radius: roi.radius * nm[0],
      size: [0, 1, 2].map((k) => roi.size[k] * nm[k]) as [number, number, number],
    };
  }

  /** Each global axis's size in nanometres; undefined unless x, y and z are in metres. */
  private nmPerUnit(): [number, number, number] | undefined {
    const dims = this.dims();
    const axes = ["x", "y", "z"].map((name) => dims?.[name]);
    if (axes.some((a) => a === undefined || a[1] !== "m")) return undefined;
    return axes.map((a) => a![0] * 1e9) as [number, number, number];
  }

  /** The base annotation layer's annotations, for an annotation dataset. */
  private baseAnnotations(): Json[] {
    const dataset = this.dataset();
    const base = dataset && this.baseLayers(dataset).find((name) => this.layerInfo(name)?.type === "annotation");
    const spec = base === undefined ? undefined : this.ctx.viewer.layerSpec(base);
    return Array.isArray(spec?.annotations) ? (spec!.annotations as Json[]) : [];
  }

  /** A group of a segmentation's segments or of annotations: each region's objects, combined. */
  private evaluateOther(group: Group, kind: "segmentation" | "annotations" | "precomputed-annotations"): void {
    const { token, signal } = this.nextQuery(group.id);
    const current = () => this.tokens.get(group.id) === token;
    const nm = this.nmPerUnit();
    if (group.rois.length === 0) {
      this.setResult(group, { mask: undefined, ids: [], count: 0, state: "empty", detail: "Add a region to choose objects." });
      return;
    }
    if (nm === undefined) {
      this.waiting = true;
      this.setResult(group, { mask: undefined, count: 0, state: "waiting", detail: "Waiting for the view's x, y and z…" });
      return;
    }
    const regions = group.rois.map((r) => this.toNm(r, nm));
    if (kind === "annotations") {
      const geometry = annotationGeometry(this.baseAnnotations(), nm);
      const ids = combineIds(regions.map((region, i) => ({ op: group.rois[i].op, ids: geometry.filter((a) => annotationMeets(region, a)).map((a) => a.id) })));
      this.setResult(group, { mask: undefined, ids, count: ids.length, state: "exact", detail: `of ${geometry.length.toLocaleString()} annotations` });
      return;
    }
    const labels = this.labels;
    if (labels === undefined) {
      this.waiting = true;
      this.setResult(group, { mask: undefined, count: 0, state: "waiting", detail: "Opening the segmentation…" });
      return;
    }
    const prior = this.results.get(group.id);
    this.setResult(group, { ...(prior ?? { mask: undefined, count: 0 }), state: "computing", detail: kind === "segmentation" ? "Reading the regions' voxels…" : "Reading the regions' annotations…" });
    if (kind === "precomputed-annotations") {
      void Promise.all(regions.map((region) => labels.annotations(region, signal))).then(
        (results) => {
          if (!current()) return;
          const ids = combineIds(results.map((r, i) => ({ op: group.rois[i].op, ids: r.ids })));
          // The passing annotations themselves, for the group's own layer.
          const keep = new Set(ids);
          const shown = new Map<string, { type: string; points: number[][]; nm: number[] }>();
          for (const r of results) r.ids.forEach((id, k) => keep.has(id) && shown.set(id, { type: r.annotationType, points: r.points[k], nm: r.nm }));
          this.passingAnnotations.set(group.id, [...shown.entries()]);
          results.forEach((r, i) => this.roiStatus.set(group.rois[i].id, `${counted(r.ids.length, this.nouns())} by itself, in ${(r.ms / 1000).toFixed(r.ms < 1000 ? 2 : 1)} s`));
          this.setResult(group, { mask: undefined, ids, count: ids.length, state: "exact", detail: "annotations meeting the regions" });
        },
        (e) => {
          if (current()) this.setResult(group, { mask: undefined, count: 0, state: "error", detail: (e as Error).message });
        },
      );
      return;
    }
    const old = this.exactTimers.get(group.id);
    if (old !== undefined) clearTimeout(old);
    this.exactTimers.set(
      group.id,
      setTimeout(() => {
        this.exactTimers.delete(group.id);
        if (!current()) return;
        void Promise.all(regions.map((region) => labels.evaluate(region, undefined, signal))).then(
          (results) => {
            if (!current()) return;
            const ids = combineIds(results.map((r, i) => ({ op: group.rois[i].op, ids: Array.from(r.ids, String) })));
            results.forEach((r, i) => this.roiStatus.set(group.rois[i].id, `${counted(r.ids.length, this.nouns())} by itself, at ${r.level}, in ${(r.ms / 1000).toFixed(r.ms < 1000 ? 2 : 1)} s`));
            const levels = [...new Set(results.map((r) => r.level))].join(", ");
            this.setResult(group, { mask: undefined, ids, count: ids.length, state: "exact", detail: `segments with a voxel in the regions (at ${levels})` });
          },
          (e) => {
            if (current()) this.setResult(group, { mask: undefined, count: 0, state: "error", detail: (e as Error).message });
          },
        );
      }, EXACT_DELAY_MS),
    );
  }

  private setResult(group: Group, result: GroupResult): void {
    this.results.set(group.id, result);
    this.versions.set(group.id, (this.versions.get(group.id) ?? 0) + 1);
    this.notify();
    this.show(group);
    if (this.fades === group.id && result.state === "exact" && result.count > 0) {
      // The first bundle holds something: the rest steps back, as part of the step that made it.
      this.fades = undefined;
      // Afterwards: an answer may come at once, while that step is still being made.
      queueMicrotask(() => {
        if (!this.disposed && this.rest() === "shown") this.setRest(this.restBeside(), true);
      });
    }
    if (result.state === "exact" || result.state === "empty") this.scheduleGroupStore(group);
    this.updateAll();
    this.cardSync?.();
  }

  /**
   * Whether the dataset's groups are drawn from stores of their own: Zarr
   * Vectors streamlines with coarser levels, which leave most of a group out
   * when zoomed out.  A store of one level draws every streamline always, so
   * its groups are drawn from it, and follow a region as it is dragged.
   */
  private drawsOwnStores(): boolean {
    return this.linesGeometry() && (this.info?.levels.length ?? 0) > 1;
  }

  /** Whether this group is: also one whose streamlines are edited, as they are not in the file. */
  private drawsOwnStore(id: string): boolean {
    return this.drawsOwnStores() || (this.linesGeometry() && this.edits(id).length > 0);
  }

  // -------------------------------------------------- edited streamlines

  private edits(id: string): Edit[] {
    return this.saved.groups.find((g) => g.id === id)?.edits ?? [];
  }

  private setEdits(id: string, edits: Edit[]): void {
    this.updateGroup(id, ({ edits: _, ...g }) => (edits.length === 0 ? g : { ...g, edits }));
    // What others read of it (the volume view, the values along it) is out of date.
    this.versions.set(id, (this.versions.get(id) ?? 0) + 1);
    this.saved_.delete(id);
    this.saved_.delete(`${id} map`);
    this.densities.delete(id);
    const group = this.saved.groups.find((g) => g.id === id);
    if (group !== undefined && this.results.get(id)?.state === "exact") this.scheduleGroupStore(group, 0);
    this.notify();
    this.sync();
  }

  /** Why a group's streamlines cannot be edited (or read whole) here now. */
  private whyNotEdit(id: string): string | undefined {
    const result = this.results.get(id);
    if (!this.linesGeometry() || this.props === undefined || this.info === undefined || result === undefined || result.state !== "exact" || result.mask === undefined) return "Once its streamlines are counted.";
    if (result.count === 0) return "It has no streamlines yet.";
    const points = (result.count * (this.info.levels[0].vertexCount ?? 0)) / Math.max(1, this.props.ids.length);
    if (points > GROUP_STORE_POINTS) return `Too many to hold here: about ${(points / 1e6).toFixed(0)} million points, and at most ${GROUP_STORE_POINTS / 1e6} million fit. Narrow the bundle first.`;
    return undefined;
  }

  /** Edits as the worker does them: regions in the store's own coordinates. */
  private async editSteps(edits: Edit[]): Promise<EditStep[]> {
    const { info, engine } = this;
    const dims = this.dims();
    if (info === undefined || engine === undefined || dims === undefined) throw new Error("the tractogram is still opening");
    for (const e of edits) if (e.op === "trim" && e.region.shape === "mask" && this.maskLevelsOf(e.region) === undefined) await this.loadMaskLevels(e.region, engine);
    return edits.map((e): EditStep => (e.op !== "trim" ? e : { ...e, region: { ...toStore(e.region, dims, info), ...(e.region.shape === "mask" ? { maskSource: this.maskSource(e.region, dims, info) } : {}) } }));
  }

  private editedEntry(id: string): EditedEntry | undefined {
    const entry = this.editedBy.get(id);
    const group = this.saved.groups.find((g) => g.id === id);
    const mask = this.results.get(id)?.mask;
    return entry !== undefined && group !== undefined && entry.key === editsKey(group) && sameAnswer(entry.mask, mask) ? entry : undefined;
  }

  private knownLines(id: string): EditedLines | undefined {
    return this.editedEntry(id)?.lines;
  }

  /** A group's streamlines, whole, after its edits (if any): in the store's coordinates, worked out once for each state of it. */
  private editedLines(id: string): Promise<EditedLines> {
    const known = this.editedEntry(id);
    if (known !== undefined) return known.promise;
    const why = this.whyNotEdit(id);
    if (why !== undefined) return Promise.reject(new Error(why));
    const group = this.saved.groups.find((g) => g.id === id)!;
    const mask = this.results.get(id)!.mask!;
    const { props, info, engine } = this;
    this.editedBy.get(id)?.controller.abort();
    const controller = new AbortController();
    const edits = group.edits ?? [];
    const promise = this.editSteps(edits).then((steps) => {
      controller.signal.throwIfAborted();
      return engine!.edited(passingIds(props!, mask), 0, steps, trkSpace(info!), edits.length > 0, undefined, controller.signal);
    });
    const entry: EditedEntry = { mask, key: editsKey(group), controller, promise };
    this.editedBy.set(id, entry);
    // A few bundles' worth: the oldest are read again when wanted.
    for (const [old, e] of this.editedBy) {
      if (this.editedBy.size <= 6) break;
      if (old !== id && e.lines !== undefined) this.editedBy.delete(old);
    }
    promise.then(
      (lines) => {
        entry.lines = lines;
        this.updateAll();
      },
      () => {
        if (this.editedBy.get(id) === entry) this.editedBy.delete(id);
      },
    );
    return promise;
  }

  /** A click's place in the store's coordinates, and how near it a streamline has to be: a hundredth of the tractogram's size. */
  private placeInStore(at: number[]) {
    const dims = this.dims();
    const { info } = this;
    if (dims === undefined || info === undefined) return undefined;
    const scale = millimetres(info);
    const geometry = toStore({ id: "", shape: "sphere", center: [at[0], at[1], at[2]], radius: 1, size: [1, 1, 1], op: "and" }, dims, info);
    return { at: geometry.center, scale, reach: Math.hypot(...[0, 1, 2].map((k) => (info.bounds.upper[k] - info.bounds.lower[k]) * scale[k])) / 100 };
  }

  /** Measures a group's streamlines, and makes its own store where it has one, once its exact answer has stayed a moment. */
  private scheduleGroupStore(group: Group, after = GROUP_STORE_DELAY_MS): void {
    if (!this.linesGeometry()) return;
    const mask = this.results.get(group.id)?.mask;
    const current = this.groupStores.get(group.id);
    // The same objects as the store being made or shown (a region moved within them, say): kept.
    if (current !== undefined && current.edits === editsKey(group) && sameAnswer(current.mask, mask)) {
      current.mask = mask;
      return;
    }
    current?.controller.abort();
    if (current?.timer !== undefined) clearTimeout(current.timer);
    const entry: GroupStore = { mask, edits: editsKey(group), controller: new AbortController(), source: current?.source };
    this.groupStores.set(group.id, entry);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      const engine = this.engine;
      this.buildGroupStore(group.id, entry).catch((e) => {
        // Not a failure when the dataset changed meanwhile (its reader was closed).
        if (!entry.controller.signal.aborted && this.engine === engine) this.ctx.log.error(`Could not draw ${group.name}'s streamlines whole: ${(e as Error).message}`);
      });
    }, after);
  }

  private async buildGroupStore(id: string, entry: GroupStore): Promise<void> {
    const { props, info, engine } = this;
    const mask = entry.mask;
    if (props === undefined || info === undefined || engine === undefined || mask === undefined) return;
    const ids = passingIds(props, mask);
    const signal = entry.controller.signal;
    if (ids.length === 0) {
      this.useGroupStore(id, entry, undefined);
      return;
    }
    const total = info.levels[0].vertexCount ?? 0;
    const perObject = total / Math.max(1, props.ids.length);
    const estimate = (l: StoreInfo["levels"][number]) => ids.length * perObject * ((l.vertexCount ?? total) / Math.max(1, total));
    // Within what is drawn and within what is read (a level of unknown size: as its points' share says).
    const readable = (l: StoreInfo["levels"][number]) => (l.vertexCount ?? total) <= GROUP_STORE_LEVEL_POINTS;
    const fits = info.levels.find((l) => estimate(l) <= GROUP_STORE_POINTS && readable(l))?.index;
    const level = fits ?? info.levels[info.levels.length - 1].index;
    const measured = (lengths: Float32Array) => {
      let sum = 0;
      for (const l of lengths) sum += l;
      entry.lengths = { n: lengths.length, mean: sum / Math.max(1, lengths.length) };
      this.updateAll();
    };
    if (this.edits(id).length > 0) {
      const why = this.whyNotEdit(id);
      if (why !== undefined) {
        this.sizeNotes.set(id, `Its edits are not done. ${why}`);
        this.useGroupStore(id, entry, undefined);
        this.updateAll();
        return;
      }
      if (this.sizeNotes.delete(id)) this.updateAll();
      const lines = await this.editedLines(id);
      signal.throwIfAborted();
      const group = this.saved.groups.find((g) => g.id === id);
      if (group === undefined) return;
      measured(lines.lengths);
      if (lines.names.length === 0) {
        // Nothing is left: an empty layer, not the dataset's own streamlines.
        this.useGroupStore(id, entry, undefined);
        return;
      }
      const bytes = lines.bytes ?? writeTrk(lines, trkSpace(info));
      // The file holds them from here on.
      delete lines.bytes;
      const [found] = await this.ctx.workspace.local.open(new File([bytes], fileName(group.name, ".trk")), { derived: true });
      this.useGroupStore(id, entry, found?.source);
      return;
    }
    if (!this.drawsOwnStores()) {
      // Drawn from the dataset itself again, where it was edited before.
      if (entry.source !== undefined) this.useGroupStore(id, entry, undefined);
      if (fits === undefined) entry.lengths = null;
      else measured(await engine.lengths(ids, level, trkSpace(info), signal));
      return;
    }
    if (level > 0) {
      // Past what the page draws whole: the group is drawn from a sample level.
      const sample = percentText((info.levels[level].vertexCount ?? 0) / Math.max(1, total));
      this.sizeNotes.set(id, `Too many to draw whole: drawn from a sample (about ${sample} of the points). Save .trk writes every one.`);
      this.updateAll();
    } else if (this.sizeNotes.delete(id)) {
      // The group has shrunk: drawn whole again.
      this.updateAll();
    }
    // A big group first from a sample level (read in seconds), then whole.
    const preview = info.levels.find((l) => l.index > level && readable(l) && estimate(l) <= GROUP_PREVIEW_POINTS && estimate(l) >= GROUP_PREVIEW_POINTS / 20)?.index;
    for (const at of preview === undefined ? [level] : [preview, level]) {
      // Read and written as a .trk in the region worker: the page only hands the file on.
      const { bytes, lengths } = await engine.trk(ids, at, trkSpace(info), signal);
      signal.throwIfAborted();
      measured(lengths);
      const group = this.saved.groups.find((g) => g.id === id);
      if (group === undefined) return;
      const file = new File([bytes], fileName(group.name, ".trk"));
      const [found] = await this.ctx.workspace.local.open(file, { derived: true });
      // Moved on while it opened: useGroupStore closes the store just made (throwing first would leak it).
      if (!this.useGroupStore(id, entry, found?.source)) return;
      signal.throwIfAborted();
    }
  }

  /** Shows a group from a store just made; false (and it is let go) when the group has moved on. */
  private useGroupStore(id: string, entry: GroupStore, source: string | undefined): boolean {
    if (this.groupStores.get(id) !== entry) {
      if (source !== undefined) this.ctx.workspace.local.close(source);
      return false;
    }
    const previous = entry.source;
    entry.source = source;
    this.attachGroupStore(id);
    if (previous !== undefined && previous !== source) this.ctx.workspace.local.close(previous);
    return true;
  }

  /** After an undo or a redo: a layer that reads a store made for its group before, since let go, reads the present one. */
  private reattachGroupStores(): void {
    for (const { id, layer } of this.saved.groups) {
      const made = (this.layerInfo(layer)?.sources ?? []).filter((s) => DERIVED_LOCAL.test(s));
      const own = this.groupStores.get(id)?.source;
      if (made.length > 0 && !(own !== undefined && made.some((s) => s.includes(own)))) this.attachGroupStore(id);
    }
  }

  /**
   * Points a group's layer at its own store (or back at the dataset's
   * selection, without one).  The dataset's source stays first, with nothing
   * of it drawn, so the layer is still listed under the dataset.
   */
  private attachGroupStore(id: string): void {
    if (this.attaching) return;
    const group = this.saved.groups.find((g) => g.id === id);
    const dataset = this.dataset();
    const base = dataset && this.sourceOf(dataset);
    if (group?.layer === undefined || base === undefined || this.layerInfo(group.layer) === undefined) return;
    const own = this.groupStores.get(id)?.source;
    const layer = group.layer;
    this.ctx.viewer.patchState(
      (ng) => {
      const target = (ng.layers as Json[] | undefined)?.find((l) => l.name === layer);
      if (target === undefined) return;
      if (own !== undefined) {
        target.source = [{ url: base, enableDefaultSubsources: false }, { url: own, subsources: { objects: false } }];
        target.ignoreNullVisibleSet = true;
      } else {
        target.source = { url: base, subsources: { objects: false } };
        target.ignoreNullVisibleSet = false;
      }
      },
      { quiet: true },
    );
    this.attaching = true;
    try {
      this.show(group);
    } finally {
      this.attaching = false;
    }
  }

  private dropGroupStore(id: string): void {
    const entry = this.groupStores.get(id);
    if (entry === undefined) return;
    entry.controller.abort();
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    this.groupStores.delete(id);
    if (entry.source !== undefined) this.ctx.workspace.local.close(entry.source);
  }

  /** Shows a group's answer in its layer. */
  private show(group: Group): void {
    const result = this.results.get(group.id);
    const layer = this.saved.groups.find((g) => g.id === group.id)?.layer;
    if (layer === undefined || result === undefined) return;
    const ownStore = this.groupStores.get(group.id)?.source;
    const pointsAtOwn = JSON.stringify(this.ctx.viewer.layerSpec(layer)?.source ?? "").includes("/local/derived-");
    if (ownStore !== undefined && !pointsAtOwn && this.drawsOwnStore(group.id)) {
      // Undo went back past the change to its own store: point at it again.
      this.attachGroupStore(group.id);
      return;
    }
    if (pointsAtOwn) {
      if (this.groupStores.get(group.id)?.source === undefined) {
        // A store from an earlier visit (made in the page, now gone): back to the dataset until a new one is made.
        this.attachGroupStore(group.id);
        return;
      }
      // Its own store holds just its streamlines: show them all.
      this.ctx.viewer.setTemporaryVisibleSegments(layer, new BigUint64Array(0));
      return;
    }
    if (result.ids !== undefined) {
      const kind = this.kind();
      if (kind === "precomputed-annotations") {
        // Copies in the viewer's coordinates, in a layer of the group's own.
        const nmPer = this.nmPerUnit();
        if (nmPer === undefined) return;
        const at = (p: number[], nm: number[]) => p.map((v, k) => (v * nm[k]) / nmPer[k]);
        const annotations = (this.passingAnnotations.get(group.id) ?? []).map(([id, a]) =>
          a.type === "point"
            ? { type: "point", id, point: at(a.points[0], a.nm) }
            : a.type === "ellipsoid"
              ? { type: "ellipsoid", id, center: at(a.points[0], a.nm), radii: at(a.points[1], a.nm) }
              : { type: a.type, id, pointA: at(a.points[0], a.nm), pointB: at(a.points[1], a.nm) },
        );
        this.writeCopies(layer, result, annotations);
        return;
      }
      if (kind === "annotations") {
        // The group's layer holds copies of the passing annotations.
        const passing = new Set(result.ids);
        this.writeCopies(
          layer,
          result,
          this.baseAnnotations().filter((a) => passing.has(String(a.id))),
        );
      } else {
        this.ctx.viewer.setTemporaryVisibleSegments(layer, BigUint64Array.from(result.ids, (id) => BigInt(id)));
      }
      return;
    }
    if (result.mask === undefined || this.props === undefined) return;
    // Every one edited away: none shown.
    const none = this.edits(group.id).length > 0 && this.knownLines(group.id)?.names.length === 0;
    this.ctx.viewer.setTemporaryVisibleSegments(layer, none ? new BigUint64Array(0) : this.counts.passingIds(this.props, result.mask));
  }

  /**
   * Writes a group's passing annotations into its layer: an answer derived
   * from what the user did, so quietly (it joins that undo step, not one of
   * its own) and only once the answer is final and differs from what the
   * layer holds.  An answer still being worked out (the one before, shown
   * meanwhile) is not written: after an undo it would put back what the
   * undo took away.
   */
  private writeCopies(layer: string, result: GroupResult, annotations: Json[]): void {
    if (result.state !== "exact" && result.state !== "empty") return;
    const spec = this.ctx.viewer.layerSpec(layer);
    if (spec === undefined || annotationsKey(spec.annotations) === annotationsKey(annotations)) return;
    this.ctx.viewer.patchState(
      (ng) => {
        const target = (ng.layers as Json[] | undefined)?.find((l) => l.name === layer);
        if (target !== undefined) target.annotations = annotations;
      },
      { quiet: true },
    );
  }

  private exactCount(id: string): number | undefined {
    const result = this.results.get(id);
    return result?.state === "exact" ? result.count : undefined;
  }

  /** The record of a file made from groups now: the tractogram, the level read, and each group's regions and filter. */
  private record(what: string, groups: Group[], more: { level?: number; [setting: string]: unknown } = {}, images: ImageUse[] = []): Promise<ResultRecord> {
    const dataset = this.dataset();
    const { level, ...settings } = more;
    return makeRecord(this.ctx, {
      tool: `Track filtering: ${what}`,
      settings: { groups: groups.map(({ id, name, rois, filter, edits }) => ({ name, objects: this.exactCount(id), regions: rois, filter, ...(edits === undefined ? {} : { edits, streamlines_after_edits: this.knownLines(id)?.names.length }) })), ...settings },
      images: [...(dataset === undefined ? [] : [{ name: dataset.name, source: this.sourceOf(dataset), level }]), ...images],
    });
  }

  /** The edited group's objects as CSV: from its exact answer only (a preview is a sample). */
  exportCsv(): void {
    const group = this.editing();
    const result = group && this.results.get(group.id);
    if (group === undefined || result === undefined || (result.ids === undefined && (result.mask === undefined || this.props === undefined))) {
      this.ctx.ui.toast("No group with objects to export.", "error");
      return;
    }
    if (result.state !== "exact") {
      this.ctx.ui.toast("Wait for the exact count, then export.", "error");
      return;
    }
    if ((group.edits?.length ?? 0) > 0) return void this.exportEditedCsv(group);
    const name = fileName(group.name, ".csv");
    const record = this.record("a group's objects", [group]);
    if (result.ids !== undefined) {
      downloadBlob(new Blob([["id", ...result.ids].join("\n") + "\n"], { type: "text/csv" }), name);
      this.ctx.log.info(`Exported ${result.ids.length.toLocaleString()} ids of ${group.name} as CSV.`);
      void saveRecord(this.ctx, record, name);
      return;
    }
    downloadBlob(new Blob([toCsv(this.props!, result.mask!)], { type: "text/csv" }), name);
    this.ctx.log.info(`Exported ${countPassing(result.mask!).toLocaleString()} objects of ${group.name} as CSV.`);
    void saveRecord(this.ctx, record, name);
  }

  /** An edited group's list: a row for each streamline and piece left, by the name it has here, with its length now. */
  private async exportEditedCsv(group: Group): Promise<void> {
    if (this.cannotUseEdits(group)) return;
    try {
      const { names, lengths, offsets } = await this.editedLines(group.id);
      const name = fileName(group.name, ".csv");
      const rows = names.map((n, i) => `${n},${lengths[i]},${offsets[i + 1] - offsets[i]}`);
      downloadBlob(new Blob([["id,length_mm,points", ...rows].join("\n") + "\n"], { type: "text/csv" }), name);
      this.ctx.log.info(`Exported ${names.length.toLocaleString()} streamlines of ${group.name}, after its edits, as CSV.`);
      void saveRecord(this.ctx, this.record("a group's streamlines after its edits", [group]), name);
    } catch (e) {
      this.ctx.ui.toast(`Could not save the list: ${(e as Error).message}`, "error", { label: "Try again", run: () => void this.exportEditedCsv(group) });
    }
  }

  /**
   * A group's streamlines, whole, about 4 M points (48 MB of a .trk) at a time; after its edits, if it has any, all at
   * once.  `saving` is told how far it is, and stops it.
   */
  private async *batches(group: Group, ids: BigUint64Array, level: number, saving: { done: number; total: number; controller: AbortController }): AsyncGenerator<{ curves: { offsets: Uint32Array; positions: Float32Array }; from: number }> {
    const { signal } = saving.controller;
    if ((group.edits?.length ?? 0) > 0) {
      const curves = await this.editedLines(group.id);
      signal.throwIfAborted();
      yield { curves, from: 0 };
      return;
    }
    const levels = this.info!.levels;
    const perObject = (levels[level]?.vertexCount ?? levels[0].vertexCount ?? 0) / Math.max(1, this.props!.ids.length);
    const batch = Math.max(1, Math.floor(BATCH_POINTS / Math.max(1, perObject)));
    for (let from = 0; from < ids.length; from += batch) {
      signal.throwIfAborted();
      const part = ids.subarray(from, Math.min(ids.length, from + batch));
      const progress = (done: number, chunks: number) => {
        saving.done = from + Math.round((done / Math.max(1, chunks)) * part.length);
        saving.total = ids.length;
        this.updateSoon();
      };
      yield { curves: part.length === ids.length ? await this.readCurves(group.id, ids, level, progress, signal) : await this.engine!.curves(part, level, progress, signal), from };
    }
  }

  /** Why a group's edited streamlines cannot be saved now, told; false when they can (or it has no edits). */
  private cannotUseEdits(group: Group): boolean {
    const why = (group.edits?.length ?? 0) === 0 ? undefined : this.whyNotEdit(group.id);
    if (why !== undefined) this.ctx.ui.toast(`${group.name} is edited, and its edits cannot be done here. ${why}`, "error");
    return why !== undefined;
  }

  /**
   * Saves a group's streamlines as a .trk file: every one of them, whole,
   * from `level` (0 for all; a coarser level keeps a sample).  The worker
   * reads each chunk the group passes through once, reusing what it holds.
   */
  async saveTrk(group = this.editing(), level = this.trkLevel): Promise<void> {
    const dataset = this.dataset();
    const result = group && this.results.get(group.id);
    const { props, engine, info } = this;
    if (group === undefined || dataset === undefined || result?.mask === undefined || props === undefined || engine === undefined || info === undefined) {
      this.ctx.ui.toast("No group with streamlines to save.", "error");
      return;
    }
    if (this.saving !== undefined) {
      this.ctx.ui.toast("A save is already running.", "error");
      return;
    }
    if (result.state !== "exact") {
      this.ctx.ui.toast("Wait for the exact count, then save.", "error");
      return;
    }
    const ids = passingIds(props, result.mask);
    if (ids.length === 0) {
      this.ctx.ui.toast(`${group.name} has no streamlines to save.`, "error");
      return;
    }
    if (this.cannotUseEdits(group)) return;
    // Edits are done to whole streamlines, not to a sample of them.
    if ((group.edits?.length ?? 0) > 0) level = 0;
    const target = await saveTarget(fileName(`${dataset.name} ${group.name}${level > 0 ? ` level ${level}` : ""}`, ".trk"), "TrackVis tracks", ".trk");
    if (target === undefined) return;
    if (!target.streams) {
      // Built in memory for a download: refused before reading when it would not fit.
      const points = (ids.length * (info.levels[level]?.vertexCount ?? info.levels[0].vertexCount ?? 0)) / Math.max(1, props.ids.length);
      const estimate = 1000 + 4 * ids.length + 12 * points;
      if (estimate > DOWNLOAD_BYTES) {
        this.ctx.ui.toast(`Could not save ${group.name}: ${tooBigToDownload(estimate)}.`, "error");
        return;
      }
    }
    const controller = new AbortController();
    const saving = { groupId: group.id, done: 0, total: 0, controller };
    this.saving = saving;
    this.updateAll();
    const record = this.record("streamlines", [group], { level });
    const started = performance.now();
    const space = trkSpace(info);
    // A batch at a time, written as they come, so memory stays the same whatever the group's size.  The
    // header's streamline count is written last.
    let stream: Awaited<ReturnType<SaveTarget["open"]>> | undefined;
    try {
      stream = await target.open();
      await stream.write(trkHeader(space, 0));
      let tracks = 0;
      let points = 0;
      let bytes = 1000;
      const out = stream;
      await asJob(this.ctx, `Saving ${group.name}`, controller, async (tell) => {
        for await (const { curves } of this.batches(group, ids, level, saving)) {
          const body = trkBody(curves, space);
          await out.write(body);
          tracks += curves.offsets.length - 1;
          points += curves.positions.length / 3;
          bytes += body.byteLength;
          tell(saving.done, saving.total);
        }
      });
      const count = new ArrayBuffer(4);
      new DataView(count).setInt32(0, tracks, true);
      await stream.writeAt(988, count);
      await stream.close();
      stream = undefined;
      const seconds = (performance.now() - started) / 1000;
      const message =
        `Saved ${tracks.toLocaleString()} streamlines (${points.toLocaleString()} points, ` +
        `${(bytes / 2 ** 20).toFixed(1)} MB) to ${target.name} in ${seconds.toFixed(1)} s.`;
      this.saved_.set(group.id, message);
      this.ctx.log.info(`${group.name}: ${message}`);
      void saveRecord(this.ctx, record, target.name);
    } catch (e) {
      await stream?.abort().catch(() => {});
      if (controller.signal.aborted) {
        this.saved_.set(group.id, "Save stopped.");
      } else {
        this.saved_.set(group.id, `Save failed: ${(e as Error).message}`);
        this.ctx.ui.toast(`Could not save ${group.name}: ${(e as Error).message}`, "error", { label: "Retry", run: () => void this.saveTrk() });
      }
    } finally {
      this.saving = undefined;
      this.updateAll();
    }
  }

  /**
   * A group's track density map: how many of its streamlines (read from
   * `level`, as for .trk) pass through each `voxel` mm voxel (the panel's
   * choice, else the store's default), shown as an image layer and offered
   * as a NIfTI file.
   */
  async densityMap(group = this.editing(), level = this.trkLevel, voxel = this.densityVoxel): Promise<void> {
    const dataset = this.dataset();
    const result = group && this.results.get(group.id);
    const { props, engine, info } = this;
    if (group === undefined || dataset === undefined || result?.mask === undefined || props === undefined || engine === undefined || info === undefined) {
      this.ctx.ui.toast("No group with streamlines to map.", "error");
      return;
    }
    if (this.saving !== undefined) {
      this.ctx.ui.toast("A save is already running.", "error");
      return;
    }
    if (result.state !== "exact") {
      this.ctx.ui.toast("Wait for the exact count, then make the map.", "error");
      return;
    }
    const ids = passingIds(props, result.mask);
    if (ids.length === 0) {
      this.ctx.ui.toast(`${group.name} has no streamlines to map.`, "error");
      return;
    }
    if (this.cannotUseEdits(group)) return;
    if ((group.edits?.length ?? 0) > 0) level = 0;
    let grid: ReturnType<typeof densityGrid>;
    try {
      grid = densityGrid(info, voxel);
    } catch (e) {
      this.ctx.ui.toast(`Cannot map ${group.name}: ${(e as Error).message}.`, "error");
      return;
    }
    const controller = new AbortController();
    const saving = { groupId: group.id, done: 0, total: ids.length, controller, what: "Counting streamlines" };
    this.saving = saving;
    this.updateAll();
    const record = this.record("density map", [group], { level, voxel_mm: grid.voxel });
    const started = performance.now();
    const voxels = grid.dims[0] * grid.dims[1] * grid.dims[2];
    const counts = new Float32Array(voxels);
    const stamp = new Int32Array(voxels);
    let lines = 0;
    try {
      await asJob(this.ctx, `Density map of ${group.name}`, controller, async (tell) => {
        for await (const { curves, from } of this.batches(group, ids, level, saving)) {
          lines += curves.offsets.length - 1;
          addDensity(curves, grid, counts, stamp, from);
          tell(saving.done, saving.total);
        }
      });
      const name = `${dataset.name} ${group.name} density`;
      const bytes = niftiFile(counts, grid, makerText("Track filtering: density map"));
      const file = new File([bytes as BlobPart], fileName(name, ".nii"), { type: "application/octet-stream" });
      const found = await this.ctx.workspace.local.open(file);
      if (found[0] !== undefined) {
        this.ctx.workspace.addDataset({ source: found[0].source, name, kind: "image" });
        // A heat map over the anatomy: clear where no streamline passes.  Part of adding the map
        // (the undo step), not a step of its own.
        this.ctx.viewer.patchState(
          (ng) => {
            const layer = (ng.layers as Json[] | undefined)?.find((l) => l.name === name && l.source === found[0].source);
            if (layer === undefined) return;
            layer.shader = DENSITY_SHADER;
            layer.shaderControls = { normalized: { range: [0, displayMax(counts)] } };
          },
          { quiet: true },
        );
      }
      const seconds = (performance.now() - started) / 1000;
      const message = `Density map of ${lines.toLocaleString()} streamlines on a ${grid.dims.join(" × ")} grid of ${grid.voxel} mm voxels, in ${seconds.toFixed(1)} s.`;
      this.densities.set(group.id, { file, record });
      this.saved_.set(`${group.id} map`, message);
      this.ctx.log.info(`${group.name}: ${message}`);
    } catch (e) {
      this.saved_.set(`${group.id} map`, controller.signal.aborted ? "Density map stopped." : `Density map failed: ${(e as Error).message}`);
      if (!controller.signal.aborted) this.ctx.ui.toast(`Could not map ${group.name}: ${(e as Error).message}`, "error", { label: "Try again", run: () => void this.densityMap(group, level, voxel) });
    } finally {
      this.saving = undefined;
      this.updateAll();
    }
  }

  /** Saves the density map last made for a group as a .nii file. */
  private async saveDensity(group: Group): Promise<void> {
    const made = this.densities.get(group.id);
    if (made === undefined) return;
    const { file, record } = made;
    try {
      const target = await saveTarget(file.name, "NIfTI image", ".nii");
      if (target === undefined) return;
      const stream = await target.open();
      try {
        await stream.write(await file.arrayBuffer());
        await stream.close();
      } catch (e) {
        await stream.abort().catch(() => {});
        throw e;
      }
      this.ctx.log.info(`Saved ${file.name}.`);
      void saveRecord(this.ctx, record, target.name);
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      this.ctx.ui.toast(`Could not save ${file.name}: ${(e as Error).message}. Check there is room and try again.`, "error");
    }
  }

  /**
   * Sends the group to the runner on this computer as a filter job: the
   * whole tractogram is tested there (a Python process), writing a new .trk,
   * a Zarr Vectors store with levels and/or a density map, which are opened
   * as layers when it is done.
   */
  async runOnComputer(group = this.editing()): Promise<void> {
    const runner = this.ctx.runner;
    const toast = this.ctx.ui.toast;
    if (group === undefined) return;
    if (!runner.available()) {
      toast("Pair the runner on this computer first.", "error", { label: "Pair a computer…", run: () => void this.ctx.commands.invoke("settings.open", { section: "compute" }) });
      return;
    }
    if ((group.edits?.length ?? 0) > 0) {
      toast(`${group.name} is edited, and the job on this computer only chooses whole streamlines. Save .trk writes it with its edits.`, "error");
      return;
    }
    const dataset = this.currentDataset;
    const source = dataset && this.sourceOf(dataset);
    const dims = this.dims();
    const info = this.info;
    const engine = this.engine;
    const props = this.props;
    if (this.kind() !== "zarr-vectors" || source === undefined || dims === undefined || info === undefined || engine === undefined) {
      toast("Only groups of an open Zarr Vectors dataset (a tractogram or store) run on this computer.", "error");
      return;
    }
    if (usesTags(group.filter) && props === undefined) {
      toast("The objects' tags are still being read: try again in a moment.", "error");
      return;
    }
    let filter: ZvfDocument;
    try {
      const regions: JobRegion[] = [];
      for (const roi of group.rois) {
        const geometry = toStore(roi, dims, info);
        if (roi.shape !== "mask") {
          regions.push({ op: roi.op, geometry });
          continue;
        }
        if (this.maskLevelsOf(roi) === undefined) await this.loadMaskLevels(roi, engine);
        regions.push({ op: roi.op, geometry, mask: await engine.maskVolume(this.maskSource(roi, dims, info)) });
      }
      // Tags: the objects they choose, by the ids the job reads (the store's object ids, a file's streamline numbers).
      let tagged: BigUint64Array | undefined;
      if (usesTags(group.filter)) {
        const chosen = passingIds(props!, computeMask(props!, { ranges: {}, includeTags: group.filter.includeTags, excludeTags: group.filter.excludeTags }));
        tagged = (await engine.objectIds(chosen, 0)).objectIds;
      }
      filter = groupPredicate(regions, group.filter, tagged);
    } catch (e) {
      toast(`Cannot run ${group.name}: ${(e as Error).message}`, "error");
      return;
    }
    // The tractogram or store on this computer: known when the runner serves it, else chosen.
    let input = await runner.pathOf(source).catch(() => undefined);
    if (input === undefined) {
      const file = await this.ctx.workspace.local.sourceFile(source).catch(() => undefined);
      const name = file?.name ?? source.replace(/\|.*$/, "").replace(/\/+$/, "").split("/").pop() ?? "";
      input = await runner
        .choose({
          title: `Where is ${name || dataset!.name} on this computer?`,
          mode: "open",
          ...(name ? { find: { name, ...(file ? { size: file.size } : {}) } } : {}),
          note: "The job reads the tractogram (or store) itself, under the runner's folders.",
        })
        .catch((e) => {
          toast((e as Error).message, "error");
          return undefined;
        });
      if (input === undefined) return;
    }
    const folder = input.replace(/[\\/]+$/, "").replace(/[\\/][^\\/]*$/, "");
    const options = await this.ctx.ui.form<{ folder: string; name: string; trk: boolean; store: boolean; density: boolean; voxel: number; open: boolean }>(
      `Run ${group.name} on this computer`,
      {
        type: "object",
        properties: {
          folder: { type: "string", title: "Folder", description: "Where the files go: under the runner's folders" },
          name: { type: "string", title: "Name", description: "The files' name, before .trk, .zarr and _density.nii.gz" },
          trk: { type: "boolean", title: "A TrackVis .trk" },
          store: { type: "boolean", title: "A Zarr Vectors store with coarser levels" },
          density: { type: "boolean", title: "A density map (.nii.gz)" },
          voxel: { type: "number", title: "Density voxel size (mm)", minimum: 0.01, maximum: 100 },
          open: { type: "boolean", title: "Open the results here when the job is done" },
        },
        required: ["folder", "name"],
      },
      { folder, name: safeName(group.name), trk: true, store: true, density: false, voxel: this.densityVoxel ?? defaultVoxel(info), open: true },
    );
    if (options === undefined) return;
    if (!options.trk && !options.store && !options.density) {
      toast("Choose at least one output.", "error");
      return;
    }
    const base = `${options.folder.replace(/[\\/]+$/, "")}/${safeName(options.name)}`;
    const args: Record<string, unknown> = { input, filter, name: group.name, levels: 3 };
    if (options.trk) args.trk = `${base}.trk`;
    if (options.store) args.store = `${base}.zarr`;
    if (options.density) {
      args.density = `${base}_density.nii.gz`;
      args.voxel = options.voxel;
    }
    let job: RunnerJob;
    try {
      job = await runner.start("filter", args);
    } catch (e) {
      toast(`The runner did not start the job: ${(e as Error).message}`, "error");
      return;
    }
    toast(`${job.title}: started on this computer${job.pid !== null ? ` (PID ${job.pid})` : ""}; it shows in Activity.`);
    this.runs.set(group.id, job);
    this.updateAll();
    let done: RunnerJob;
    try {
      done = await runner.wait(job.id, (now) => {
        this.runs.set(group.id, now);
        this.updateAll();
      });
    } catch (e) {
      // The runner went away: the job is no longer followed, and the button comes back.
      done = { ...job, state: "failed", message: `${(e as Error).message}. See Activity.` };
    }
    this.runs.set(group.id, done);
    this.updateAll();
    if (done.state === "failed") toast(`${done.title} failed: ${done.message}`, "error");
    if (done.state !== "done" || !options.open) return;
    // The store shows the whole result at any zoom; the .trk when there is no store.
    const wanted = done.outputs.filter((o) => o.type === "nifti" || o.type === (options.store ? "zarr-vectors" : "trk"));
    for (const output of wanted) {
      try {
        await runner.open(output.path, { name: output.type === "nifti" ? `${group.name} density` : `${group.name} (on this computer)` });
      } catch (e) {
        toast(`Could not open ${output.path}: ${(e as Error).message}`, "error");
      }
    }
  }

  /** Each group's last job on this computer. */
  private runs = new Map<string, RunnerJob>();

  /** The dataset's store, when it is on this computer: where groups can be written. */
  private localStore(): { url: string; writable: boolean } | undefined {
    const dataset = this.dataset();
    const source = dataset && this.sourceOf(dataset);
    const url = source && storeUrlOfSource(source);
    if (url === undefined) return undefined;
    const at = this.ctx.workspace.local.locate(url);
    return at === undefined ? undefined : { url, writable: at.writable };
  }

  /**
   * Writes the groups into the dataset's own store (level 0's `groups`), so
   * the store carries them: other tools, and the viewer (as segment tags),
   * see them.  A stored group with the same name is replaced; others stay.
   * The store has its old groups or its new ones, never a mix (writeGroups).
   */
  async saveGroupsToStore(): Promise<void> {
    const local = this.localStore();
    const { engine, props } = this;
    if (local === undefined || !local.writable) {
      this.ctx.ui.toast("To save groups, open the store from a local folder (Chrome or Edge).", "error");
      return;
    }
    if (engine === undefined || props === undefined) {
      this.ctx.ui.toast("The dataset is still opening: try again in a moment.", "error");
      return;
    }
    const answered = this.groups().filter((g) => this.results.get(g.id)?.state === "exact");
    // A stored group is a list of the file's own streamlines: edited ones are not among them.
    const groups = answered.filter((g) => (g.edits?.length ?? 0) === 0);
    const left = answered.filter((g) => !groups.includes(g)).map((g) => g.name);
    if (groups.length === 0) {
      this.ctx.ui.toast(left.length > 0 ? `${left.join(", ")}: edited, and the store's groups can only list whole streamlines. Save .trk keeps the edits.` : "No group has its exact answer yet.", "error");
      return;
    }
    try {
      const stored = await engine.groups(0);
      const mine: StoredGroup[] = [];
      let missing = 0;
      for (const group of groups) {
        const ids = passingIds(props, this.results.get(group.id)!.mask!);
        const mapped = await engine.objectIds(ids, 0);
        missing += mapped.missing;
        mine.push({ name: group.name, members: mapped.objectIds });
      }
      const merged = mergeGroups(
        stored.names.map((name, i) => ({ name, members: stored.members[i] })),
        mine,
      );
      const level = `${local.url}${stored.levelPath}/`;
      await writeGroups(
        {
          read: async (path) => {
            const response = await fetch(level + path, { cache: "no-store" });
            if (response.status === 404) return undefined;
            if (!response.ok) throw new Error(`${stored.levelPath}/${path} could not be read (${response.status})`);
            return response.text();
          },
          write: (path, data) => this.ctx.workspace.local.write(level + path, data),
        },
        merged,
      );
      const message = `Wrote ${mine.length} group${mine.length === 1 ? "" : "s"} into ${stored.levelPath}/groups (${merged.length} in the store)${missing ? `; ${missing} objects had no object id and were left out` : ""}.${left.length > 0 ? ` Not ${left.join(", ")}: edited, which only Save .trk keeps.` : ""}`;
      this.ctx.log.info(message);
      this.ctx.ui.toast(message);
      await this.ctx.commands.invoke("view.reloadLayers");
    } catch (e) {
      this.ctx.ui.toast(`Could not write the groups: ${(e as Error).message}`, "error");
    }
  }

  // ----------------------------------------------------------- service

  /** Tells the service's listeners, once per turn however many changes. */
  private notify(): void {
    if (this.notifyQueued || this.serviceListeners.size === 0) return;
    this.notifyQueued = true;
    queueMicrotask(() => {
      this.notifyQueued = false;
      for (const listener of [...this.serviceListeners]) listener();
    });
  }

  service(): TrackGroupsService {
    return {
      list: () =>
        this.groups().map((g) => {
          const r = this.results.get(g.id);
          return {
            id: g.id,
            name: g.name,
            colour: g.colour,
            visible: this.layerInfo(g.layer)?.visible === true,
            count: r?.count ?? 0,
            exact: r?.state === "exact",
            version: this.versions.get(g.id) ?? 0,
          };
        }),
      onChanged: (callback) => {
        this.serviceListeners.add(callback);
        return () => this.serviceListeners.delete(callback);
      },
      curves: (id, maxPoints, signal) => this.groupCurves(id, maxPoints, signal),
    };
  }

  /** The bundles for the Tract values panel: whole streamlines, after their edits. */
  tractHost(): TractHost {
    const groups = (ids: string[]) => this.saved.groups.filter((g) => ids.includes(g.id));
    const opened = () => {
      const { info } = this;
      const dims = this.dims();
      if (info === undefined || dims === undefined) throw new Error("the tractogram is still opening");
      return { info, dims };
    };
    return {
      ctx: this.ctx,
      bundles: () => (this.linesGeometry() ? this.groups() : []).map(({ id, name, colour }) => ({ id, name, colour, version: this.versions.get(id) ?? 0, why: this.whyNotEdit(id) })),
      onChanged: this.service().onChanged,
      lines: (id) => this.editedLines(id),
      toMm: (positions) => this.inRas(positions),
      fromMm: (positions) => this.fromRas(positions),
      toVoxel: (layer, voxelToRas) => {
        const { info, dims } = opened();
        return this.storeToVoxel(layer, voxelToRas, dims, info);
      },
      space: () => trkSpace(opened().info),
      keepClusters: (id, mm, keep) => this.setEdits(id, [...(groups([id])[0]?.edits ?? []), { op: "cluster", mm, keep }]),
      split: (id, mm, clusters) => {
        const [group] = groups([id]);
        if (group === undefined) return;
        const taken = new Set([...this.saved.groups.map((g) => g.name), ...this.ctx.viewer.layers().map((l) => l.name)]);
        const made = clusters.map((k, i): Group => {
          let name = `${group.name} ${k + 1}`;
          for (let n = 2; taken.has(name); ++n) name = `${group.name} ${k + 1} (${n})`;
          taken.add(name);
          return {
            ...group,
            id: `g${Date.now().toString(36)}c${k}`,
            name,
            // Named before it is made, so that all of them are one undo step.
            layer: name,
            rois: group.rois.map((roi, r) => ({ ...roi, id: `r${Date.now().toString(36)}c${k}r${r}` })),
            colour: PALETTE[(this.saved.groups.length + i) % PALETTE.length],
            edits: [...(group.edits ?? []), { op: "cluster", mm, keep: [k] }],
          };
        });
        this.saved = { ...this.saved, groups: [...this.saved.groups, ...made] };
        this.save();
        for (const g of made) {
          this.ensureLayer(g);
          this.evaluateGroup(this.saved.groups.find((s) => s.id === g.id)!);
        }
        // Their regions are drawn in the same undo step.
        this.writeAnnotations();
        this.sync();
      },
      record: (made, ids, settings, images) => this.record(made, groups(ids), { level: 0, ...settings }, images),
    };
  }

  private groupCurves(id: string, maxPoints: number, signal?: AbortSignal) {
    const { props, engine, info } = this;
    const mask = this.results.get(id)?.mask;
    if (props === undefined || engine === undefined || info === undefined || mask === undefined) return Promise.reject(new Error("the group has no answer yet"));
    const ids = passingIds(props, mask);
    // Points at a level: its share of the streamlines, at the store's mean length.
    const total = info.levels[0].vertexCount ?? 0;
    const perObject = total / Math.max(1, props.ids.length);
    const estimate = (l: StoreInfo["levels"][number]) => ids.length * perObject * ((l.vertexCount ?? total) / Math.max(1, total));
    const level = info.levels.find((l) => estimate(l) <= maxPoints)?.index ?? info.levels[info.levels.length - 1].index;
    if (this.edits(id).length > 0) {
      return this.editedLines(id).then((lines) => {
        signal?.throwIfAborted();
        // Past the most asked for: every so many of them.
        const every = Math.ceil(lines.positions.length / 3 / maxPoints);
        const c = every <= 1 ? lines : someOf(lines, lines.names.flatMap((_, i) => (i % every === 0 ? [i] : [])));
        return { positions: this.inRas(c.positions), offsets: c.offsets, level: every <= 1 ? 0 : 1, streamlines: c.offsets.length - 1 };
      });
    }
    return this.readCurves(id, ids, level, undefined, signal).then((c) => ({ positions: this.inRas(c.positions), offsets: c.offsets, level, streamlines: c.ids.length }));
  }

  /** Places in the store's coordinates, as RAS millimetres. */
  private inRas(from: Float32Array): Float32Array {
    const scale = millimetres(this.info!);
    const offset = this.info!.coordinateOffset ?? [0, 0, 0];
    const positions = new Float32Array(from.length);
    for (let i = 0; i < positions.length; i += 3) for (let k = 0; k < 3; ++k) positions[i + k] = (from[i + k] + (offset[k] ?? 0)) * scale[k];
    return positions;
  }

  private fromRas(from: Float32Array): Float32Array {
    const scale = millimetres(this.info!);
    const offset = this.info!.coordinateOffset ?? [0, 0, 0];
    return from.map((v, i) => v / scale[i % 3] - (offset[i % 3] ?? 0));
  }

  /** A group's streamlines at a level, read once and shared (see `curveCache`). */
  private readCurves(id: string, ids: BigUint64Array, level: number, progress?: (done: number, total: number) => void, signal?: AbortSignal): Promise<Curves> {
    const engine = this.engine!;
    const key = `${id}|${this.versions.get(id) ?? 0}|${level}|${ids.length}`;
    let entry = this.curveCache.get(key);
    if (entry === undefined) {
      const controller = new AbortController();
      const listeners = new Set<(done: number, total: number) => void>();
      const promise = engine.curves(ids, level, (done, total) => listeners.forEach((l) => l(done, total)), controller.signal);
      entry = { promise, controller, waiting: 0, progress: listeners };
      const created = entry;
      promise.catch(() => {
        if (this.curveCache.get(key) === created) this.curveCache.delete(key);
      });
      this.curveCache.set(key, entry);
      // A few groups' worth; the oldest go first.
      for (const [old, e] of this.curveCache) {
        if (this.curveCache.size <= 6) break;
        if (old !== key && e.waiting === 0) this.curveCache.delete(old);
      }
    }
    const shared = entry;
    shared.waiting++;
    if (progress) shared.progress.add(progress);
    return new Promise<Curves>((resolve, reject) => {
      let settled = false;
      const leave = () => {
        if (settled) return;
        settled = true;
        shared.waiting--;
        if (progress) shared.progress.delete(progress);
      };
      signal?.addEventListener("abort", () => {
        leave();
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        // Nobody else wants it: stop reading.
        if (shared.waiting === 0) {
          shared.controller.abort();
          this.curveCache.delete(key);
        }
      });
      shared.promise.then(
        (c) => {
          leave();
          resolve(c);
        },
        (e) => {
          leave();
          reject(e);
        },
      );
    });
  }

  addSphere(): void {
    this.addRoi("sphere");
  }

  addBox(): void {
    this.addRoi("box");
  }

  /**
   * A region at the mouse (else the views' centre), from a key: in the
   * group being edited, or a new group; the Track filtering panel is shown.
   */
  addAtMouse(shape: "sphere" | "box"): void {
    if (this.dataset() === undefined) {
      this.ctx.ui.toast("Open a tractogram, a segmentation or annotations to filter them.", "error", this.openAction());
      return;
    }
    this.addRoi(shape, mousePoint(this.ctx.viewer.cursor()) ?? this.viewCentre());
    this.ctx.ui.showPanel(FILTERING_PANEL);
  }

  // ---------------------------------------------------------------- UI

  render(host: HTMLElement): Disposer {
    this.host = host;
    this.panelSync = this.buildPanel(host);
    this.sync();
    return () => {
      this.host = undefined;
      this.panelSync = undefined;
      this.stopPlacing();
      this.parts.clear();
    };
  }

  /** Brings the panel up to date with the groups and the scene: the parts whose key changed are drawn again, the rest set in place. */
  private sync(): void {
    this.syncShapes();
    this.panelSync?.();
  }

  /** Sets the panel in place soon: progress ticks come many times a second, the panel follows a few times. */
  private updateSoon(): void {
    if (this.updateTimer !== undefined) return;
    this.updateTimer = setTimeout(() => {
      this.updateTimer = undefined;
      this.updateAll();
    }, PROGRESS_MS);
  }

  /** Sets every part of the panel in place from the answers (a count, progress): nothing is drawn again. */
  private updateAll(): void {
    for (const updates of this.parts.values()) for (const update of updates) update();
  }

  /**
   * A part of the panel drawn again only when its key changes; `on` adds
   * what sets it in place (updateAll), replaced each time it is drawn.
   */
  private part<K>(name: string, draw: (key: K, on: (update: () => void) => void) => Child | Child[], attrs: Attrs = {}) {
    return region<K>((key) => {
      const updates: (() => void)[] = [];
      this.parts.set(name, updates);
      return draw(key, (update) => updates.push(update));
    }, attrs);
  }

  /** Draws the panel's cards once, and returns what brings them up to date. */
  private buildPanel(host: HTMLElement): () => void {
    const fixed: (() => void)[] = [];
    this.parts.set("panel", fixed);
    const on = (update: () => void) => fixed.push(update);
    const empty = emptyState("No tractogram, segmentation or annotations in this scene.", { label: "Open data…", run: () => void this.ctx.commands.invoke("dataset.add") });
    const words = this.part("words", ([nouns, choices]: [Nouns, [string, string][]], on) => this.startControls(nouns, choices, on), { class: "stack" });

    // Bundles: the list, the edited one chosen there.
    const list = this.part("groups", (_key: unknown, on) => this.groupRows(on), { class: "datasets tf-groups" });
    const total = el("span");
    on(() => {
      const n = this.kind() === "zarr-vectors" ? this.props?.ids.length : undefined;
      total.textContent = n === undefined ? "" : `of ${counted(n, this.nouns())}`;
    });

    // The edited one: its rule as a sentence, its regions, another region, saving.
    const rule = el("p", { class: "tf-rule", "aria-live": "polite" });
    const regions = this.part("regions", (_key: unknown, on) => this.editing()?.rois.map((roi, i) => this.roiControl(this.editing()!, roi, i, on)) ?? [], { class: "tf-rois" });
    const add = this.part("add", ([label, mask]: [boolean, boolean], on) => this.addControls(label, mask, on), { class: "stack" });
    const none = this.part("none", (nouns: Nouns, on) => this.nothingPasses(nouns, on), {});
    const sizeNote = el("p", { class: "hint" });
    const answer = statusLine();
    on(() => {
      const group = this.editing();
      const r = group && this.results.get(group.id);
      rule.textContent = group === undefined ? "" : ruleText(group.rois, group.filter, this.nouns()) || `Nothing chosen yet: add a region${this.props !== undefined && this.measures(this.props, group).length > 0 ? ", or a range under Measures" : ""}.`;
      // Progress and errors only: the count is in the list.
      if (r === undefined || r.state === "exact" || r.state === "empty") answer.clear();
      else if (r.state === "error") answer.error(r.detail, { label: "Retry", run: () => this.retry(group!.id) });
      else answer.progress(r.detail);
      const note = group && this.sizeNotes.get(group.id);
      sizeNote.textContent = note ?? "";
      sizeNote.hidden = note === undefined;
    });
    const save = this.part("save", (_key: unknown, on) => this.saveControls(on), { class: "stack" });

    // Attributes, each a range over its histogram; counted only while the card is open.
    const attributeBadge = el("span");
    const attributes = this.part(
      "attributes",
      (_key: unknown, on) => {
        const group = this.editing();
        const props = this.kind() === "zarr-vectors" ? this.props : undefined;
        if (group === undefined || props === undefined) return null;
        return this.measures(props, group).map((column) => this.rangeControl(group, props, column, () => attributesCard.open, on));
      },
      { class: "stack" },
    );
    const attributesCard = card(
      "trackFiltering.attributes",
      "Measures",
      { badge: attributeBadge, info: "The values the file has for each streamline or object (its length, FA…): only those between the minimum and the maximum are kept. The bars are every one of them, in grey, and those kept, in white." },
      attributes,
    );
    attributesCard.addEventListener("toggle", () => this.updateAll());
    on(() => {
      const n = Object.keys(this.editing()?.filter.ranges ?? {}).length;
      attributeBadge.textContent = n === 0 ? "" : `${n} set`;
    });

    // Stored groups: the store's groups and categories, as tags.
    const tagBadge = el("span");
    const tags = this.part("tags", (_key: unknown, on) => this.tagRows(() => tagsCard.open, on), { class: "list tf-tags" });
    const tagsCard = card(
      "trackFiltering.tags",
      "Stored groups",
      { badge: tagBadge, info: "Groups and categories the file has of its own. Keep: only what is in at least one kept group. Leave out: nothing that is in a left-out group." },
      tags,
    );
    tagsCard.addEventListener("toggle", () => this.updateAll());
    on(() => {
      const filter = this.editing()?.filter;
      const n = (filter?.includeTags.length ?? 0) + (filter?.excludeTags.length ?? 0);
      tagBadge.textContent = n === 0 ? "" : `${n} set`;
    });

    // Output, and statistics over every group.
    const output = this.part("output", (_key: unknown, on) => this.outputControls(on), { class: "stack" });
    const statistics = this.part("statistics", (_key: unknown, on) => this.statistics(() => statisticsCard.open, on), { class: "stack" });
    const statisticsCard = card(
      "trackFiltering.statistics",
      "Compare",
      { info: "Each one's count, and one measure's mean ± SD and median, once every one is counted. The table saved has every measure's n, mean, SD, median and range." },
      statistics,
    );
    statisticsCard.addEventListener("toggle", () => this.updateAll());

    const groupsCard = card(
      "trackFiltering.groups",
      "Bundles",
      { open: true, badge: total, info: "Each is a layer of its own, in its own colour. Counts are of every one in the file, tested along its whole length at the file's full detail; a count from a sample, shown first on a large file, says “about”. A mean length is of the lines themselves, in mm." },
      words,
      list,
    );
    const regionsCard = card("trackFiltering.regions", "Regions", { open: true, info: regionsInfo(this.nouns()) }, rule, regions, none, add, sizeNote, answer, save);
    const edit = this.part("edit", (_key: unknown, on) => this.editor.controls(on), { class: "stack" });
    const editBadge = el("span");
    const editCard = card(
      "trackFiltering.edit",
      "Edit streamlines",
      { badge: editBadge, info: "Steps done to this bundle's streamlines, in turn, after its regions have chosen them. The file is not changed: each step can be undone, here or with Ctrl+Z, and Save .trk writes what is shown." },
      edit,
    );
    on(() => {
      const n = this.editing()?.edits?.length ?? 0;
      editBadge.textContent = n === 0 ? "" : `${n} step${n === 1 ? "" : "s"}`;
    });
    const outputCard = card("trackFiltering.output", "Density map, files and jobs", {}, output);
    const cards = el("div", {}, groupsCard, regionsCard, attributesCard, tagsCard, editCard, outputCard, statisticsCard);
    host.replaceChildren(empty, cards);
    const title = (of: HTMLElement, text: string) => {
      const e = of.querySelector(".card-title");
      if (e !== null && e.textContent !== text) e.textContent = text;
    };

    return () => {
      const current = this.dataset();
      empty.hidden = current !== undefined;
      cards.hidden = current === undefined;
      if (current === undefined) return;
      const kind = this.kind();
      const groups = this.groups();
      const editing = this.editing();
      const props = kind === "zarr-vectors" ? this.props : undefined;
      const lines = this.linesGeometry();
      editCard.hidden = editing === undefined || !lines;
      edit.update(editing?.id);
      const nouns = this.nouns();
      title(groupsCard, capital(nouns.groups));
      words.update([nouns, this.candidates().map((d) => [d.id, d.name])]);
      list.update([groups.map((g) => [g.id, g.name, g.colour, g.layer]), editing?.id, this.renaming, nouns]);
      list.hidden = groups.length === 0;
      regionsCard.hidden = editing === undefined;
      title(regionsCard, `What is in ${editing?.name ?? ""}`);
      const layers = this.ctx.viewer.layers();
      const masks = kind === "zarr-vectors" ? readableImages(this.ctx, ["image", "segmentation"]) : [];
      add.update([this.labelLayers().length > 0, masks.length > 0]);
      none.update(nouns);
      regions.update([
        editing?.id,
        kind,
        lines,
        this.info !== undefined,
        editing?.rois.map((r) => [r.id, r.shape, r.mask, layers.find((l) => l.name === r.mask?.layer)?.type]),
        editing?.rois.some((r) => r.shape === "mask") ? masks : [],
        this.openRoi,
        this.ctx.views.selected(),
      ]);
      save.update([editing?.id, lines, nouns]);
      const measures = editing === undefined || props === undefined ? [] : this.measures(props, editing);
      attributesCard.hidden = measures.length === 0;
      attributes.update([editing?.id, props?.ids.length, measures.map((c) => [c.id, c.min, c.max])]);
      tagsCard.hidden = editing === undefined || !props?.tags?.names.length;
      tags.update([editing?.id, props?.ids.length, props?.tags?.names]);
      const local = this.localStore();
      outputCard.hidden = editing === undefined || (!lines && local === undefined);
      output.update([editing?.id, kind, lines, this.info?.levels.map((l) => l.vertexCount), local, this.info !== undefined]);
      statisticsCard.hidden = groups.length === 0;
      statistics.update([groups.map((g) => [g.id, g.name]), props?.numeric.map((c) => c.id)]);
      this.updateAll();
    };
  }

  /** Makes a group: the one thing to press, what to do next, and how the rest shows beside the groups. */
  private startControls(nouns: Nouns, choices: [string, string][], on: (update: () => void) => void): Child[] {
    const lines = nouns.group === "bundle";
    const choose = select(choices, this.currentDataset?.id ?? "", (id) => {
      this.selection.chosen();
      this.save({ dataset: id });
    }, "What to choose from");
    on(() => choose.set(this.currentDataset?.id ?? ""));
    const pick = button(`Pick a ${nouns.group}`, () => this.place("sphere", true), undefined, "btn primary small");
    const blank = button(`Empty ${nouns.group}`, () => this.newGroup(), `A ${nouns.group} with no region: choose by measures, stored groups, or regions added after`);
    const hint = el("p", { class: "hint", role: "status" });
    on(() => {
      const waiting = this.placing?.fresh === true;
      pick.setAttribute("aria-pressed", String(waiting));
      pick.textContent = waiting ? "Click in a view…" : `Pick a ${nouns.group}`;
      const some = this.groups().length > 0;
      hint.hidden = some && !waiting;
      hint.textContent = waiting
        ? `${lines ? (this.rest() === "hidden" ? "Click a place in a section (the rest is hidden: show it below to click it in the 3-D view)." : "Click a streamline in the 3-D view, or a place in a section.") : "Click a place in a view."} Escape stops; the button again takes the views' centre.`
        : lines
          ? "Then click a streamline in the 3-D view, or a place in a section: every streamline through a small sphere there becomes a bundle."
          : `Then click a place in a view: the ${nouns.objects} in a small sphere there become a group.`;
    });
    const modes: [Rest, string][] = this.canFade() ? [["shown", "Shown"], ["faint", "Faint"], ["hidden", "Hidden"]] : [["shown", "Shown"], ["hidden", "Hidden"]];
    const buttons = modes.map(([mode, label]) => el("button", { type: "button", onclick: () => this.setRest(mode) }, label));
    const rest = el("div", { class: "row" }, el("span", { class: "muted tf-label" }, "The rest"), el("div", { class: "segmented", role: "group", "aria-label": `The other ${nouns.objects}` }, ...buttons));
    on(() => {
      const mode = this.rest();
      rest.hidden = this.groups().length === 0 && mode === "shown";
      buttons.forEach((b, i) => b.setAttribute("aria-pressed", String(modes[i][0] === mode)));
    });
    const colours = [false, true].map((direction) => el("button", { type: "button", onclick: () => this.setByDirection(direction) }, direction ? "By direction" : "Its own"));
    const colour = el("div", { class: "row" }, el("span", { class: "muted tf-label" }, "Colour"), el("div", { class: "segmented", role: "group", "aria-label": "Colour of the bundles" }, ...colours));
    on(() => {
      colour.hidden = !this.linesGeometry() || this.groups().length === 0;
      const direction = this.byDirection();
      colours.forEach((b, i) => b.setAttribute("aria-pressed", String((i === 1) === direction)));
    });
    return [field("From", choose), el("div", { class: "row" }, pick, blank), hint, colour, rest];
  }

  /** Another region for the edited group: press a shape, click where it goes. */
  private addControls(label: boolean, mask: boolean, on: (update: () => void) => void): Child[] {
    const shapes: [Placed, string, string][] = [
      ["sphere", "Sphere", "A sphere, where you click"],
      ["box", "Box", "A box, where you click"],
      ["disk", "Disk", "A flat disk to cross, where you click"],
      ...(label ? ([["label", "Label", "A labelled area of a label image: click it in a section"]] as [Placed, string, string][]) : []),
    ];
    const buttons = shapes.map(([what, text, title]) => button(text, () => this.place(what, false), title));
    const hint = el("p", { class: "hint", role: "status" });
    on(() => {
      const waiting = this.placing !== undefined && !this.placing.fresh ? this.placing.what : undefined;
      buttons.forEach((b, i) => b.setAttribute("aria-pressed", String(shapes[i][0] === waiting)));
      hint.hidden = waiting === undefined;
      hint.textContent = waiting === "label" ? "Click an area of the label image, in a section. Escape stops." : "Click where it should go, in any view. Escape stops; the button again takes the views' centre.";
    });
    return [el("div", { class: "row tf-add" }, el("span", { class: "muted" }, "Add"), ...buttons, mask ? button("Mask", () => this.addRoi("mask"), "Every voxel of an image that is not 0, or at or above a value; or every label") : null), hint, boxPicker(this.ctx, (box) => this.takeBox(box))];
  }

  /** Said when the regions hold nothing, with what may mend it. */
  private nothingPasses(nouns: Nouns, on: (update: () => void) => void): Child {
    const larger = button("Make it larger", () => this.enlarge(this.editing()!), "Half as large again");
    const text = el("span", { class: "muted" });
    const row = el("div", { class: "row", role: "status" }, text, el("span", { class: "spacer" }), larger);
    on(() => {
      const group = this.editing();
      const r = group && this.results.get(group.id);
      row.hidden = !(r?.state === "exact" && r.count === 0 && group!.rois.length > 0);
      const asked = group?.rois.filter((x) => x.op !== "not") ?? [];
      const sized = asked.filter((x) => x.shape !== "mask").length;
      larger.hidden = sized === 0;
      larger.textContent = sized > 1 ? "Make them larger" : "Make it larger";
      text.textContent = asked.length > 1 ? `No ${nouns.object} meets all of this.` : `No ${nouns.object} here: drag it onto some.`;
    });
    return row;
  }

  /** The measures there is something to choose by: not those with the same value for every object, unless a range is set. */
  private measures(props: SegmentProperties, group: Group): SegmentProperties["numeric"] {
    return props.numeric.filter((c) => c.min !== c.max || group.filter.ranges[c.id] !== undefined);
  }

  /** Saving the edited group: its lines as a file, its list as a table. */
  private saveControls(on: (update: () => void) => void): Child[] {
    const group = this.editing();
    if (group === undefined) return [];
    const exact = () => this.results.get(group.id)?.state === "exact" && this.results.get(group.id)!.count > 0;
    const csv = button("Save list", () => this.exportCsv(), `The ${this.nouns().objects}' ids and measures, as a .csv table`);
    on(() => (csv.disabled = !exact()));
    if (!this.linesGeometry()) return [el("div", { class: "row" }, csv)];
    const trk = button("Save .trk", () => void this.saveTrk(), "The streamlines, whole, as a TrackVis file");
    const { progress, done } = this.savingStatus(group, false, on);
    on(() => {
      trk.disabled = this.saving !== undefined || !exact();
      trk.textContent = this.trkLevel === 0 || this.edits(group.id).length > 0 ? "Save .trk" : "Save .trk (a sample)";
    });
    return [el("div", { class: "row" }, trk, csv), progress, done];
  }

  /** How far a group's save (or its density map) has got (with Stop), and what the last one did. */
  private savingStatus(group: Group, map: boolean, on: (update: () => void) => void) {
    const progress = statusLine();
    const done = el("p", { class: "hint" });
    on(() => {
      const s = this.saving?.groupId === group.id && (this.saving.what !== undefined) === map ? this.saving : undefined;
      if (s === undefined) progress.clear();
      else progress.progress(s.total === 0 ? "Finding where they are in the file…" : `${s.what ?? "Writing streamlines"}: ${s.done.toLocaleString()} of ${s.total.toLocaleString()}…`, () => s.controller.abort());
      const last = s === undefined ? this.saved_.get(`${group.id}${map ? " map" : ""}`) : undefined;
      done.textContent = last ?? "";
      done.hidden = last === undefined;
    });
    return { progress, done };
  }

  /** A group's count as the panel says it: how many, their share of all, and their mean length. */
  private countText(group: Group): string {
    const r = this.results.get(group.id);
    if (r === undefined || (r.mask === undefined && r.ids === undefined)) return r?.state === "error" ? "Not counted" : "Counting…";
    const nouns = this.nouns();
    const parts = [`${r.state === "preview" ? "about " : ""}${counted(r.count, nouns)}${r.state === "preview" ? " in a sample" : ""}`];
    const all = this.kind() === "zarr-vectors" ? (this.props?.ids.length ?? 0) : 0;
    // The sample's count is no share of every one.
    if (all > 0 && r.state !== "preview" && r.count > 0) parts.push(percentText(r.count / all));
    // Of these very streamlines, not of the answer before.
    const store = this.groupStores.get(group.id);
    const lengths = store !== undefined && store.mask === r.mask ? store.lengths : undefined;
    // (As it is now: the row that asks may have been drawn before the last edit.)
    const steps = this.edits(group.id).length;
    const known = steps === 0 ? undefined : this.knownLines(group.id);
    if (steps > 0 && r.state === "exact") parts.push(known === undefined ? "edited" : `${known.names.length.toLocaleString()} after edits`);
    if (r.count > 0 && r.state !== "preview" && lengths !== undefined && lengths !== null && lengths.n > 0) parts.push(`mean ${mmText(lengths.mean)}${lengths.n < r.count ? " (a sample)" : ""}`);
    return parts.join(" · ");
  }

  /** Whether the dataset's objects are lines (streamlines): what .trk, density maps and the runner's job take. */
  private linesGeometry(): boolean {
    return this.kind() === "zarr-vectors" && /^(streamline|polyline|line)s?$/.test(this.info?.geometry ?? "");
  }

  /**
   * The groups' rows: colour, shown, name (double-click or the pencil to
   * rename), shown alone, removed; under the name how many, their share and
   * mean length.  A click edits that group.
   */
  private groupRows(on: (update: () => void) => void): HTMLElement[] {
    const editing = this.editing();
    return this.groups().map((group) => {
      const colour = el("input", { type: "color", class: "colour-input", value: group.colour, "aria-label": `${group.name} colour` }) as HTMLInputElement;
      colour.addEventListener("click", (e) => e.stopPropagation());
      colour.addEventListener("change", () => this.recolour(group, colour.value));
      const shown = checkbox(`Show ${group.name}`, this.layerInfo(group.layer)?.visible === true, (v) => this.setGroupVisible(group, v), { hideLabel: true });
      shown.addEventListener("click", (e) => e.stopPropagation());
      const count = el("span", { class: "readout tf-count" });
      const only = iconButton("target", `Only ${group.name}`, (e) => {
        e.stopPropagation();
        this.only(group);
      });
      only.classList.add("tf-only");
      on(() => {
        shown.set(this.layerInfo(group.layer)?.visible === true);
        count.textContent = this.countText(group);
        const alone = this.alone(group);
        only.setAttribute("aria-pressed", String(alone));
        only.title = alone ? "Show the others again" : `Show only ${group.name}`;
      });
      const rename = (e: Event) => {
        e.stopPropagation();
        this.startRename(group);
      };
      return el(
        "div",
        { class: group.id === editing?.id ? "ds-row selected" : "ds-row", onclick: () => this.selectGroup(group.id) },
        colour,
        shown,
        this.renaming === group.id
          ? this.renameInput(group)
          : el("button", { type: "button", class: "ds-name tf-plain", "aria-current": group.id === editing?.id ? "true" : undefined, ondblclick: rename }, group.name),
        only,
        iconButton("edit", `Rename ${group.name}`, rename),
        iconButton("trash", `Delete ${group.name}`, (e) => {
          e.stopPropagation();
          this.deleteGroup(group);
        }),
        count,
      );
    });
  }

  /** The edited group's tag rows: each tag's objects (in the group / in all), and whether it is kept, left out or either. */
  private tagRows(shown: () => boolean, on: (update: () => void) => void): HTMLElement[] {
    const group = this.editing();
    const props = this.kind() === "zarr-vectors" ? this.props : undefined;
    const tags = props?.tags;
    if (group === undefined || props === undefined || tags === undefined) return [];
    const filter = () => this.saved.groups.find((g) => g.id === group.id)?.filter ?? group.filter;
    const mode = (tag: string) => (filter().includeTags.includes(tag) ? "keep" : filter().excludeTags.includes(tag) ? "out" : "");
    const all = this.counts.tagCounts(props);
    const counts: HTMLElement[] = [];
    const rows = tags.names.map((tag, i) => {
      const choose = select(
        [
          ["", "Either"],
          ["keep", "Keep"],
          ["out", "Leave out"],
        ],
        mode(tag),
        (v) => this.setTag(group, tag, v as "" | "keep" | "out"),
        tag,
      );
      on(() => choose.set(mode(tag)));
      const count = el("span", { class: "readout" });
      counts.push(count);
      const description = tags.descriptions[i];
      return el("div", { class: "row tf-tag" }, el("span", { class: "tf-name" }, tag), description && description !== tag ? info(description, `About ${tag}`) : null, count, choose);
    });
    // Counted once per answer, and only while the card is open.
    let drawn: Uint32Array | undefined | null = null;
    on(() => {
      if (!shown()) return;
      const mask = this.results.get(group.id)?.mask;
      const passing = mask === undefined ? undefined : this.counts.tagCounts(props, mask);
      if (passing === drawn) return;
      drawn = passing;
      counts.forEach((c, i) => (c.textContent = passing === undefined ? `${all[i]}` : `${passing[i]} / ${all[i]}`));
    });
    return rows;
  }

  /** Keeps a tag's objects, leaves them out, or neither. */
  private setTag(group: Group, tag: string, mode: "" | "keep" | "out"): void {
    this.updateGroup(group.id, (g) => {
      const include = g.filter.includeTags.filter((t) => t !== tag);
      const exclude = g.filter.excludeTags.filter((t) => t !== tag);
      if (mode === "keep") include.push(tag);
      if (mode === "out") exclude.push(tag);
      return { ...g, filter: { ...g.filter, includeTags: include, excludeTags: exclude } };
    });
    this.evaluateGroup(this.saved.groups.find((g) => g.id === group.id)!, true);
    this.updateAll();
  }

  /** The Output card: CSV for every kind; for streamlines .trk, a density map, the runner's job; the store's groups. */
  private outputControls(on: (update: () => void) => void): Child[] {
    const group = this.editing();
    const store = this.info;
    if (group === undefined) return [];
    const result = () => this.results.get(group.id);
    const exact = () => result()?.state === "exact" && result()!.count > 0;
    const out: Child[] = [];

    if (this.linesGeometry() && store !== undefined) {
      const total = store.levels[0]?.vertexCount;
      const levels = store.levels.map((l): [string, string] => {
        const share = l.index === 0 || total === undefined || l.vertexCount === undefined ? undefined : (100 * l.vertexCount) / total;
        return [String(l.index), l.index === 0 ? "All of them" : `A sample, level ${l.index}${share === undefined ? "" : ` (about ${share >= 1 ? Math.round(share) : Number(share.toPrecision(1))}%)`}`];
      });
      const level = select(
        levels,
        String(this.trkLevel),
        (v) => {
          this.trkLevel = Number(v);
          this.updateAll();
        },
        "Streamlines",
      );
      const voxel = numberInput(this.densityVoxel ?? defaultVoxel(store), (v) => (this.densityVoxel = v > 0 ? v : undefined), { step: "any", min: 0.01, "aria-label": "Density voxel size, mm" });
      const density = button("Make density map", () => void this.densityMap());
      const nii = button("Save .nii", () => void this.saveDensity(this.editing()!));
      const { progress, done } = this.savingStatus(group, true, on);
      on(() => {
        density.disabled = level.disabled = this.saving !== undefined || !exact();
        nii.hidden = !this.densities.has(group.id);
      });
      out.push(
        levels.length > 1 ? field("Streamlines saved and mapped", level) : null,
        field("Density voxel (mm)", voxel, { info: "A density map counts the streamlines through each voxel, shown as an image layer; Save .nii keeps it as a NIfTI file." }),
        el("div", { class: "row" }, density, nii),
        progress,
        done,
      );

      // The whole tractogram, filtered on this computer.
      const run = button("Run on this computer", () => void this.runOnComputer());
      const job = el("p", { class: "readout" });
      const runRow = el("div", { class: "row" }, run, info("Filters the whole tractogram in a Python job on this computer, writing a new .trk, a Zarr Vectors store or a density map, and opens them here when it is done.", "About Run on this computer"));
      on(() => {
        const runner = this.ctx.runner;
        const last = this.runs.get(group.id);
        const running = last !== undefined && (last.state === "queued" || last.state === "running");
        runRow.hidden = !runner.available();
        run.disabled = running;
        job.textContent =
          last === undefined
            ? ""
            : running
              ? `On this computer: ${last.state === "queued" ? "waiting" : last.progress === null ? "running" : `${Math.round(last.progress * 100)}%`}${last.message ? `, ${last.message}` : ""}`
              : `On this computer: ${last.state}${last.state === "failed" ? `: ${last.message}` : last.state === "done" ? `: ${last.outputs.map((o) => o.path.split("/").pop()).join(", ")}` : ""}`;
        job.hidden = job.textContent === "" || runRow.hidden;
      });
      out.push(runRow, job);
    }

    // The groups, into the store they filter (a folder on this computer).
    const local = this.localStore();
    if (local !== undefined) {
      const write = button("Save groups into the store", () => void this.saveGroupsToStore());
      write.disabled = !local.writable;
      out.push(
        el(
          "div",
          { class: "row" },
          write,
          info(
            local.writable
              ? "Writes every group with its exact answer into the store's level 0 groups, where other tools, and the viewer as tags, see them. A stored group of the same name is replaced."
              : "This browser cannot write into folders: open the store from its folder in Chrome or Edge.",
            "About saving groups into the store",
          ),
        ),
      );
    }
    return out;
  }

  /** The Statistics card: each group's count and one attribute's mean ± SD and median; every attribute in the CSV. */
  private statistics(shown: () => boolean, on: (update: () => void) => void): Child[] {
    const groups = this.groups();
    const props = this.kind() === "zarr-vectors" ? this.props : undefined;
    const columns = props?.numeric ?? [];
    if (!columns.some((c) => c.id === this.statsColumn)) this.statsColumn = columns[0]?.id;
    const attribute = select(
      columns.map((c) => [c.id, c.id]),
      this.statsColumn ?? "",
      (v) => {
        this.statsColumn = v;
        this.updateAll();
      },
      "Measure",
    );
    const table = el("table", { class: "stats-table tf-compare" });
    const format = (v: number) => (Number.isFinite(v) ? Number(v.toPrecision(4)).toLocaleString() : "–");
    on(() => {
      if (!shown()) return;
      const column = columns.find((c) => c.id === this.statsColumn);
      table.replaceChildren(
        el("tr", {}, el("th", {}, capital(this.nouns().group)), el("th", {}, "Count"), ...(column ? [el("th", {}, "Mean ± SD"), el("th", {}, "Median")] : [])),
        ...groups.map((g) => {
          const r = this.results.get(g.id);
          const exact = r?.state === "exact";
          const stats = column && r?.mask && exact ? this.columnStatistics(r.mask, column) : undefined;
          return el(
            "tr",
            {},
            el("td", {}, g.name),
            el("td", {}, exact ? r!.count.toLocaleString() : "…"),
            ...(column ? [el("td", {}, stats ? `${format(stats.mean)} ± ${format(stats.sd)}` : "…"), el("td", {}, stats ? format(stats.median) : "…")] : []),
          );
        }),
      );
    });
    return [
      columns.length > 0 ? field("Measure", attribute) : null,
      table,
      el("div", { class: "row" }, button("Save table", () => this.exportStatistics(), "Every one's statistics, as a .csv table")),
    ];
  }

  /** One attribute's statistics over a group's objects, kept while its answer stays the same. */
  private columnStatistics(mask: Uint8Array, column: SegmentProperties["numeric"][number]): ColumnStatistics {
    let byColumn = this.statsCache.get(mask);
    if (byColumn === undefined) this.statsCache.set(mask, (byColumn = new Map()));
    let stats = byColumn.get(column.id);
    if (stats === undefined) byColumn.set(column.id, (stats = groupStatistics({ ids: new BigUint64Array(0), numeric: [column], tags: undefined }, mask)[0]));
    return stats;
  }

  /** Every group's statistics (count, and each attribute's), as a CSV file. */
  exportStatistics(groups = this.groups()): void {
    const props = this.kind() === "zarr-vectors" ? this.props : undefined;
    const rows = groups.map((g) => {
      const r = this.results.get(g.id);
      return { name: g.name, count: r?.state === "exact" ? r.count : NaN, columns: props && r?.mask && r.state === "exact" ? groupStatistics(props, r.mask) : [] };
    });
    const blob = new Blob([statisticsCsv(rows)], { type: "text/csv" });
    const name = fileName(`${this.dataset()?.name ?? "groups"} statistics`, ".csv");
    const record = this.record("statistics", groups);
    downloadBlob(blob, name);
    void saveRecord(this.ctx, record, name);
    this.ctx.log.info(`Exported the statistics of ${groups.length} groups as CSV.`);
  }

  /**
   * A value of a region (x, y, z, a size): a slider that moves the region as
   * it is dragged (one undo step when let go), its number box beside it.
   * Within `bounds` (the dataset's extent), widened to take a typed value.
   */
  private regionValue(
    group: Group,
    roi: Roi,
    on: (update: () => void) => void,
    label: string,
    get: () => number,
    set: (v: number) => Partial<Roi>,
    step: number,
    bounds: [number, number],
    unit?: string,
  ): HTMLElement[] {
    const v0 = get();
    const s = slider(v0, {
      min: Math.min(bounds[0], v0),
      max: Math.max(bounds[1], v0),
      step,
      unit,
      label,
      unbounded: true,
      oninput: (v) => this.updateRoi(group, roi.id, set(v), true),
      onchange: (v) => this.updateRoi(group, roi.id, set(v)),
    });
    on(() => {
      const v = get();
      if (v < Number(s.range.min)) s.range.min = String(v);
      if (v > Number(s.range.max)) s.range.max = String(v);
      s.set(v);
    });
    return [el("span", { class: "muted" }, label), s];
  }

  /** What the numbers of a region count: steps of the view's axes, which are millimetres only where those are. */
  private unitNote(): HTMLElement | null {
    const dims = this.dims();
    const steps = (this.info?.axisNames ?? []).slice(0, 3).map((n) => dims?.[n]);
    if (steps.length < 3 || steps.some((d) => d === undefined || d[1] !== "m")) return null;
    const mm = steps.map((d) => Number((d![0] * 1000).toPrecision(4)));
    const each = mm.every((v) => v === mm[0]) ? mmText(mm[0]) : mm.map((v) => mmText(v)).join(" × ");
    return el("div", { class: "hint" }, mm.every((v) => v === 1) ? "In millimetres." : `In the view's steps: 1 is ${each}.`);
  }

  private roiControl(group: Group, roi: Roi, index: number, on: (update: () => void) => void): HTMLElement {
    const current = () => this.saved.groups.find((g) => g.id === group.id)?.rois.find((r) => r.id === roi.id) ?? roi;
    const name = regionName(roi, index);
    const set = (patch: () => Partial<Roi>) => this.updateRoi(group, roi.id, patch());
    const role = this.roleSelect(roi, set);
    on(() => role.set(roleOf(current())));
    const open = this.openRoi === roi.id;
    const head = el(
      "div",
      { class: "tf-roi-head" },
      roi.shape === "mask"
        ? el("span", { class: "tf-name", title: name }, name)
        : el("button", { type: "button", class: "tf-plain tf-name", title: "Go to it, and take hold of it in the views", onclick: () => this.goTo(current()) }, name),
      role,
      iconButton(open ? "chevron-down" : "chevron-right", roi.shape === "mask" ? `Which voxels ${name} is` : `Exact place and size of ${name}`, () => {
        this.openRoi = open ? undefined : roi.id;
        this.sync();
      }, { "aria-expanded": String(open) }),
      iconButton("close", `Remove ${name}`, () => this.removeRoi(group, roi.id)),
    );
    const box = { class: this.ctx.views.selected() === roi.id ? "tf-roi selected" : "tf-roi" };
    if (!open) return el("div", box, head);
    const status = el("span", { class: "readout" });
    on(() => {
      status.textContent = this.roiStatus.get(roi.id) ?? "";
      status.hidden = status.textContent === "";
    });
    if (roi.shape === "mask") return el("div", box, head, ...this.maskControls(group, roi, on), status);

    // The dataset's extent, in the view's coordinates, for the sliders.
    const extent = (k: number): [number, number] => {
      const info = this.info;
      const dims = this.dims();
      const axis = info?.axisNames[k];
      if (info === undefined || dims === undefined || axis === undefined) return [roi.center[k] - 100, roi.center[k] + 100];
      const global = dims[axis]?.[0];
      const factor = global !== undefined && info.axisScales[k] > 0 ? global / info.axisScales[k] : 1;
      const offset = info.coordinateOffset?.[k] ?? 0;
      const a = (info.bounds.lower[k] + offset) / factor;
      const b = (info.bounds.upper[k] + offset) / factor;
      return [Math.min(a, b), Math.max(a, b)];
    };
    const span: [number, number] = [0.1, Math.max(...[0, 1, 2].map((k) => extent(k)[1] - extent(k)[0])) / 2];
    const value = (label: string, get: () => number, set: (v: number) => Partial<Roi>, step: number, bounds: [number, number], unit?: string) =>
      this.regionValue(group, roi, on, label, get, set, step, bounds, unit);
    const centre = (k: number) => (v: number) => {
      const center = [...current().center] as [number, number, number];
      center[k] = v;
      return { center };
    };
    const size = (k: number) => (v: number) => {
      const next = [...current().size] as [number, number, number];
      next[k] = Math.max(0.1, v);
      return { size: next };
    };
    const values = [
      ...value("x", () => current().center[0], centre(0), 0.5, extent(0)),
      ...value("y", () => current().center[1], centre(1), 0.5, extent(1)),
      ...value("z", () => current().center[2], centre(2), 0.5, extent(2)),
      ...(roi.shape === "box"
        ? [...value("Width", () => current().size[0], size(0), 0.5, span), ...value("Height", () => current().size[1], size(1), 0.5, span), ...value("Depth", () => current().size[2], size(2), 0.5, span)]
        : value("Radius", () => current().radius, (v) => ({ radius: Math.max(0.1, v) }), 0.5, span)),
    ];
    if (roi.shape === "disk") {
      const plane = select(
        [
          ["0", "Across x (sagittal)"],
          ["1", "Across y (coronal)"],
          ["2", "Across z (axial)"],
        ],
        String(roi.axis ?? 2),
        (v) => this.updateRoi(group, roi.id, { axis: Number(v) }),
        "Disk plane",
      );
      on(() => plane.set(String(current().axis ?? 2)));
      values.push(el("span", { class: "muted" }, "Plane"), plane, ...value("Angle limit", () => current().angle ?? 90, (v) => ({ angle: v >= 90 ? undefined : Math.max(0, v) }), 1, [0, 90], "°"));
    }
    return el(
      "div",
      box,
      head,
      el("div", { class: "tf-values" }, ...values),
      this.unitNote(),
      el("div", { class: "row" }, button("Move to the views' centre", () => this.updateRoi(group, roi.id, { center: this.viewCentre() }))),
      status,
    );
  }

  /** Takes the views to a region and takes hold of it there: its handles and card show. */
  private goTo(roi: Roi): void {
    this.ctx.viewer.setPosition([...roi.center]);
    this.ctx.views.select(roi.id);
  }

  /** A mask region's settings: its image, and which voxels (at or above a value; one label). */
  private maskControls(group: Group, roi: Roi, on: (update: () => void) => void): Child[] {
    const mask = roi.mask ?? { layer: "" };
    const images = readableImages(this.ctx, ["image", "segmentation"]);
    const layer = select(
      [...new Set([...images, mask.layer])].map((n): [string, string] => [n, n]),
      mask.layer,
      (v) => this.updateRoi(group, roi.id, { mask: { layer: v } }),
      "Mask image",
    );
    const labels = this.ctx.viewer.layers().find((l) => l.name === mask.layer)?.type === "segmentation";
    // Images: voxels at or above a value (blank: not 0). Labels: one label (blank: any but 0).
    const value = el("input", {
      class: "text-input num-input",
      type: "number",
      step: "any",
      placeholder: labels ? "any" : "not 0",
      "aria-label": labels ? "Mask label" : "Mask threshold",
      value: String((labels ? mask.label : mask.threshold) ?? ""),
    }) as HTMLInputElement;
    value.addEventListener("change", () => {
      const v = value.value.trim() === "" ? undefined : Number(value.value);
      const kept = v !== undefined && Number.isFinite(v) ? v : undefined;
      this.updateRoi(group, roi.id, { mask: { layer: mask.layer, ...(kept === undefined ? {} : labels ? { label: kept } : { threshold: kept }) } });
    });
    on(() => {
      const m = this.saved.groups.find((g) => g.id === group.id)?.rois.find((r) => r.id === roi.id)?.mask;
      if (value.ownerDocument.activeElement !== value) value.value = String((labels ? m?.label : m?.threshold) ?? "");
    });
    return [el("div", { class: "tf-values" }, el("span", { class: "muted" }, "Image"), layer, el("span", { class: "muted" }, labels ? "Label" : "At or above"), value)];
  }

  /**
   * A histogram and a range (two sliders) for one numeric attribute of the
   * edited group; the group's histogram is counted only while `shown`.
   */
  private rangeControl(group: Group, props: SegmentProperties, column: SegmentProperties["numeric"][number], shown: () => boolean, on: (update: () => void) => void): HTMLElement {
    const { id } = column;
    // A round step, about a 400th of the span, and the ends rounded out to it: short numbers in the boxes.
    const step = column.max > column.min ? 10 ** Math.floor(Math.log10((column.max - column.min) / 400)) : 1;
    const min = Math.floor(column.min / step) * step;
    const max = Math.ceil(column.max / step) * step;
    const ranges = () => this.saved.groups.find((g) => g.id === group.id)?.filter.ranges ?? {};
    const current = (): [number, number] => ranges()[id] ?? [min, max];
    const label = el("span", { class: "readout" });
    const svgNs = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNs, "svg");
    svg.setAttribute("class", "tf-hist");
    svg.setAttribute("viewBox", `0 0 ${BINS} 1`);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("aria-hidden", "true");
    const all = this.counts.histogram(column, BINS);
    let peak = 1;
    for (const n of all) peak = Math.max(peak, n);
    const bars = (counts: Uint32Array, cls: string) =>
      Array.from(counts, (n, b) => {
        const r = document.createElementNS(svgNs, "rect");
        const height = n / peak;
        r.setAttribute("x", String(b + 0.08));
        r.setAttribute("width", "0.84");
        r.setAttribute("y", String(1 - height));
        r.setAttribute("height", String(height));
        r.setAttribute("class", cls);
        return r;
      });
    svg.append(...bars(all, "all"));
    const passGroup = document.createElementNS(svgNs, "g");
    svg.append(passGroup);
    // A new range: preview while a slider moves, saved (one undo step) when it is let go.
    const change = (end: 0 | 1, v: number, soon: boolean) => {
      const range = current();
      range[end] = v;
      const [a, b] = range[0] <= range[1] ? range : [range[1], range[0]];
      const next = { ...ranges() };
      if (a <= min && b >= max) delete next[id];
      else next[id] = [a, b];
      this.updateGroup(group.id, (g) => ({ ...g, filter: { ...g.filter, ranges: next } }), soon);
      this.evaluateGroup(this.saved.groups.find((g) => g.id === group.id)!);
    };
    const [lo0, hi0] = current();
    const options = { min, max, step };
    const lo = slider(lo0, { ...options, label: `${id} minimum`, oninput: (v) => change(0, v, true), onchange: (v) => change(0, v, false) });
    const hi = slider(hi0, { ...options, label: `${id} maximum`, oninput: (v) => change(1, v, true), onchange: (v) => change(1, v, false) });
    let drawn: Uint32Array | undefined | null = null;
    on(() => {
      const mask = this.results.get(group.id)?.mask;
      // Counted once per answer, and drawn again only when it changes.
      const passing = !shown() || mask === undefined ? undefined : this.counts.histogram(column, BINS, mask);
      if (passing !== drawn) {
        drawn = passing;
        passGroup.replaceChildren(...(passing === undefined ? [] : bars(passing, "pass")));
      }
      const [a, b] = current();
      lo.set(a);
      hi.set(b);
      label.textContent = a > min || b < max ? `${fmt(a)} – ${fmt(b)}` : "";
    });
    return el(
      "div",
      { class: "stack" },
      el("div", { class: "row" }, el("span", {}, id), column.description ? info(column.description, `About ${id}`) : null, el("span", { class: "spacer" }), label),
      svg,
      el("div", { class: "tf-values" }, el("span", { class: "muted" }, "Min"), lo, el("span", { class: "muted" }, "Max"), hi),
    );
  }
}

// ---------------------------------------------------------------- plugin

export const plugin: PluginModule = {
  activate(ctx) {
    const style = el("style", {}, STYLE + PLOT_STYLE + TRACTS_STYLE);
    document.head.append(style);
    ctx.subscriptions.push(() => style.remove());
    const groups = new TrackGroups(ctx);
    ctx.subscriptions.push(() => groups.dispose());
    ctx.ui.panel(FILTERING_PANEL, (host) => groups.render(host));
    // Its readers start when it is first shown.
    let tracts: Tracts | undefined;
    ctx.subscriptions.push(() => tracts?.dispose());
    ctx.ui.panel(TRACTS_PANEL, (host) => renderTracts((tracts ??= new Tracts(groups.tractHost())), host));
    ctx.commands.register("trackFiltering.tracts", () => ctx.ui.showPanel(TRACTS_PANEL));
    ctx.commands.register("trackFiltering.pick", () => {
      ctx.ui.showPanel(FILTERING_PANEL);
      groups.place("sphere", true);
    });
    ctx.commands.register("trackFiltering.newGroup", () => groups.newGroup());
    ctx.commands.register("trackFiltering.addSphere", () => groups.addSphere());
    ctx.commands.register("trackFiltering.addBox", () => groups.addBox());
    ctx.commands.register("trackFiltering.sphereAtMouse", () => groups.addAtMouse("sphere"));
    ctx.commands.register("trackFiltering.boxAtMouse", () => groups.addAtMouse("box"));
    ctx.commands.register("trackFiltering.exportCsv", () => groups.exportCsv());
    ctx.commands.register("trackFiltering.saveTrk", () => void groups.saveTrk());
    ctx.commands.register("trackFiltering.densityMap", () => void groups.densityMap());
    ctx.commands.register("trackFiltering.runOnComputer", () => void groups.runOnComputer());
    ctx.commands.register("trackFiltering.exportStatistics", () => groups.exportStatistics());
    ctx.subscriptions.push(ctx.boxes.offer(() => groups.shared()));
    ctx.subscriptions.push(ctx.services.provide("trackFiltering.groups", groups.service()));
  },
};
