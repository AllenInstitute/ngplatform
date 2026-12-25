/**
 * The atlas plugin: the Atlas panel.  A segmentation layer and its lookup
 * table make a tree of regions (./hierarchy.ts), each with its volume, the
 * left beside the right; a layer without a table is looked at to say which
 * of the app's tables fits the values in it (./match.ts), and its values
 * are listed by number meanwhile.  The tree and the views are linked both
 * ways: a region under the pointer is marked in the tree and a click on it
 * in a view chooses it there; a region chosen in the tree is gone to and
 * boxed in the views.  The label image is read in a worker
 * (./label_worker.ts), and only while the panel is shown.
 *
 * The panel is built from the SDK's parts (plugins/README.md, "Building a
 * panel"), drawn once and then set in place from the state: the tree is
 * drawn again only when what it lists changes, not when a region is chosen.
 */
import type { LookupTableInfo, PlatformContext, PluginModule, ViewShapeHandle } from "@ngplatform/sdk";
import { button, card, checkbox, downloadBlob, el, emptyState, field, icon, safeFileName, statusLine } from "@ngplatform/sdk/dom";
import { csv, physicalText } from "@ngplatform/sdk/format";
import { incomplete } from "@ngplatform/sdk/pieces";
import { makeRecord, saveRecord, voxelSizeOf } from "@ngplatform/sdk/record";
import { labelOf } from "@ngplatform/sdk/selected_value";
import { layerSourceUrl } from "@ngplatform/sdk/sources";
import { Lru } from "@ngplatform/sdk/virtual";
import { askUnit } from "@ngplatform/sdk/units";
import { apply, globalSpace, placement } from "../annotations/geometry.js";
import { storeOf } from "../volume-view/sources.js";
import { CellsCard, type CellsClient, type CellTotals } from "./cells_card.js";
import { FitCard } from "./fit_card.js";
import { Atlas, KIND_TEXT, type Region, type Side } from "./hierarchy.js";
import { type Counted, LabelClient, LargeImage } from "./label_client.js";
import { countingLevel, refineLevel } from "./labels.js";
import { ATLAS_PANEL } from "./manifest.js";
import { type Candidate, FEWEST_VALUES, type Fit, type Match, matchTables } from "./match.js";

/** The tree's own look: rows with a caret, a swatch, the name, acronym and volumes.  Everything else is the app's. */
const STYLE = `
.at-top { margin-bottom: var(--sp-4); }
.at-grow { flex: 1 1 140px; min-width: 0; overflow-wrap: anywhere; }
.at-title { font-weight: 600; overflow-wrap: anywhere; }
.at-finding { margin: 0; }
.at-named { color: var(--text); }
.at-cursor { height: calc(2 * var(--ctl-h) - var(--sp-2)); box-sizing: border-box; border: 1px solid var(--line); padding: var(--sp-2) var(--sp-4); display: grid; align-content: center; overflow: hidden; }
.at-cursor > * { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.at-cursor > .at-prompt { white-space: normal; }
.at-browse { grid-template-columns: minmax(0, 1fr); container: at-browse / inline-size; }
.at-list { border: 1px solid var(--line); }
.at-cols { display: flex; align-items: center; gap: var(--sp-2); padding: var(--sp-1) var(--sp-3); border-bottom: 1px solid var(--line); color: var(--muted); font-size: var(--fs-caption); }
.at-cols > :first-child { flex: 1; }
.at-tree { max-height: max(200px, 100vh - 590px); overflow-y: scroll; scrollbar-width: thin; padding: var(--sp-1) 0; box-sizing: border-box; }
.at-cols { overflow-y: scroll; scrollbar-width: thin; scrollbar-color: transparent transparent; }
.at-tree > .empty { padding: var(--sp-3) var(--sp-4); }
.at-item { outline: none; }
.at-item:focus-visible > .at-node { outline: 2px solid var(--accent); outline-offset: -2px; }
.at-node { display: flex; align-items: center; gap: var(--sp-2); padding: var(--sp-1) var(--sp-3) var(--sp-1) 0; cursor: pointer; white-space: nowrap; }
.at-node:hover, .at-item.at-under > .at-node { background: var(--hover); }
.at-item.at-under > .at-node .at-name { color: var(--text-strong); text-decoration: underline; text-underline-offset: 3px; }
.at-item[aria-selected="true"] > .at-node { box-shadow: inset 0 0 0 1px var(--text); }
.at-item.at-match > .at-node .at-name { font-weight: 600; }
.at-caret { display: inline-grid; place-items: center; width: 16px; height: 16px; flex: none; color: var(--faint); }
.at-caret svg { width: 16px; height: 16px; }
.at-swatch { width: 10px; height: 10px; flex: none; border: 1px solid var(--swatch-line); }
.at-name { flex: 1 1 auto; min-width: 5em; overflow: hidden; text-overflow: ellipsis; }
.at-acronym { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--faint); font: var(--fs-caption) var(--mono); }
.at-num { flex: none; width: 6ch; text-align: right; color: var(--muted); font: var(--fs-caption) var(--mono); font-variant-numeric: tabular-nums; }
.at-num.at-both { width: calc(12ch + var(--sp-2)); text-align: center; }
.at-num.at-diff { width: 7ch; }
.at-cols .at-num { font-family: var(--ui); }
@container at-browse (max-width: 300px) { .at-diff { display: none; } }
.at-tree > .at-unseen { padding: var(--sp-2) var(--sp-4) 0; margin: 0; }
.at-chosen { min-height: 92px; }
.at-fit { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--sp-1) var(--sp-4); align-items: center; border-top: 1px solid var(--line); padding-top: var(--sp-4); }
.at-fit > .hint { grid-column: 1 / -1; }
.at-said { overflow-wrap: anywhere; }
.at-fit > .at-sample { grid-column: 1 / -1; overflow-wrap: anywhere; }
`;

const REGION_INFO =
  "Click a region in the tree: the views go to it and a box shows how far it reaches. Double-click: only it is shown. " +
  "Point at a region in a view: its row, or the closest one open, is marked; click it there and the tree opens at it. " +
  "In the tree, the arrow keys move and open regions, Home and End go to the first and last, a letter to the next region starting with it, and Enter chooses. " +
  "A volume is the number of voxels times the size of one, and includes everything under the region. Right − left is given in per cent of the mean of the two.";

/** How many label images' counts are kept, the most recently used. */
const COUNTS_KEPT = 4;

/** Without a table, at most this many values are listed, the largest. */
const VALUES_LISTED = 1000;

/**
 * The unit for a list of volumes (mm³), so that they can be compared down a
 * column: by the largest, cm³ for a person's brain, mm³ for a mouse's.
 */
export function volumeUnit(largest: number): { name: string; size: number } {
  return largest >= 1e5 ? { name: "cm³", size: 1e3 } : largest >= 0.1 ? { name: "mm³", size: 1 } : { name: "µm³", size: 1e-9 };
}

/** A volume (mm³) in a list's unit, to about three figures. */
export function volumeText(mm3: number, unit: { name?: string; size: number }): string {
  const v = mm3 / unit.size;
  if (unit.name === "voxels") return Math.round(v).toLocaleString("en-GB");
  if (v === 0) return "0";
  if (v < 0.01) return "<0.01";
  return v >= 1e6 ? v.toExponential(1).replace("e+", "e") : v >= 1000 ? Math.round(v).toLocaleString("en-GB") : v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2);
}

/** Cells a mm³, to about three figures. */
export const densityText = (d: number) => (d >= 1000 ? Math.round(d).toLocaleString("en-GB") : String(Number(d.toPrecision(3))));

/** Right − left, in per cent of the mean of the two. */
export function differenceText({ left, right }: Record<Side, number>): string {
  const d = (200 * (right - left)) / (left + right);
  const text = Math.abs(d).toFixed(Math.abs(d) >= 9.95 ? 0 : 1);
  return Number(text) === 0 ? "0%" : `${d > 0 ? "+" : "−"}${text}%`;
}

/** An AbortError, as fetch and the worker give. */
const aborted = () => new DOMException("Aborted", "AbortError");
const isAbort = (e: unknown) => (e as Error | undefined)?.name === "AbortError";

/** `promise`, or an AbortError as soon as `signal` aborts (the work itself goes on, for whoever else waits on it). */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(aborted());
    signal.addEventListener("abort", stop, { once: true });
    promise.then(
      (v) => (signal.removeEventListener("abort", stop), resolve(v)),
      (e) => (signal.removeEventListener("abort", stop), reject(e)),
    );
  });
}

/** What the panel asks of the label counter (./label_client.ts): a test gives its own. */
export type Counter = Pick<LabelClient, "count" | "look" | "centre" | "dispose"> & CellsClient;

/** Where the count of the chosen layer's image stands. */
type CountState =
  | { kind: "idle" }
  | { kind: "counting"; percent?: number }
  // Counting again at a finer level, the coarse counts shown meanwhile.
  | { kind: "refining"; level: number; percent?: number }
  | { kind: "cancelled" }
  // Its smallest level is too large to read unasked.
  | { kind: "large"; level: number; voxels: number }
  | { kind: "failed"; message: string }
  | { kind: "unreadable" };

/** Where the search for a table that fits stands. */
type MatchState = { kind: "idle" } | { kind: "reading"; percent?: number } | { kind: "cancelled" } | { kind: "failed"; message: string } | { kind: "done"; match: Match; look: Counted };

type SideChoice = "both" | Side;

const millions = (voxels: number) => (voxels >= 1e9 ? `${Number((voxels / 1e9).toPrecision(2)).toLocaleString()} thousand million` : `${Math.max(1, Math.round(voxels / 1e6)).toLocaleString()} million`);
const voxelsOf = (size: readonly number[]) => size.reduce((a, b) => a * b, 1);

export class AtlasPanel {
  private layer = "";
  private layers: string[] = [];
  /** Image layers whose name or source says they are labels (an atlas opened as an image): offered as segmentations. */
  private labelImages: string[] = [];
  private labelImagesKey = "";
  /** The layer, store and table now shown (`following`), and the layer list's generation last followed. */
  private following = "";
  private store: string | undefined;
  private generation: number | undefined;
  /** The layer's table (its `lut://` URL), and the atlas made from it (or from the image's values, without one). */
  private table: string | undefined;
  private atlas: Atlas | undefined;
  /** Reading the table, or why it could not be read. */
  private tableState: { kind: "idle" } | { kind: "reading" } | { kind: "failed"; message: string; url: string | undefined } = { kind: "idle" };
  private matchState: MatchState = { kind: "idle" };
  /** The tables that fit are asked for, though the layer has one. */
  private rematching = false;
  /** Tables that are downloaded, once the person has had them checked. */
  private readonly checked = new Set<string>();
  private lookAbort: AbortController | undefined;
  /** Counts the searches: one started later takes the earlier one's place. */
  private searches = 0;
  private query = "";
  private onlyPresent = true;
  private expanded = new Set<string>();
  private chosen: Region | undefined;
  private side: SideChoice = "both";
  /** The label image's counts, once read, and each region's voxels (with its descendants'), in all and by side. */
  private counted: Counted | undefined;
  private totals: Map<Region, number> | undefined;
  private sides: Map<Region, Record<Side, number>> | undefined;
  private unit = volumeUnit(1);
  private countState: CountState = { kind: "idle" };
  private readonly counts = new Lru<Counted>(COUNTS_KEPT);
  private readonly looks = new Lru<Counted>(COUNTS_KEPT);
  /** The count under way (first or finer): Cancel, or another layer, aborts it. */
  private countAbort: AbortController | undefined;
  /** The move to a region under way: a new one, or Cancel, aborts it. */
  private going: AbortController | undefined;
  private catalogue: LookupTableInfo[];
  /** The boxes round the region chosen, in the views. */
  private boxes: ViewShapeHandle[] = [];
  /** Bumped when what the tree lists may change: the atlas, the counts, the regions opened. */
  private treeGeneration = 0;
  /** The region whose item is in the tree's tab order (a roving tabindex). */
  private focused: Region | undefined;
  /** What has been typed to jump to a region, and when. */
  private typed = { text: "", at: 0 };
  private parts?: ReturnType<AtlasPanel["build"]>;
  /** Cells counted by region, and whether the tree shows them instead of the volumes. */
  private readonly cells: CellsCard;
  private readonly fit: FitCard;
  private cellTotals: CellTotals | undefined;
  private showCells = false;

  constructor(
    private readonly ctx: PlatformContext,
    private readonly client: Counter = new LabelClient(),
  ) {
    this.catalogue = ctx.viewer.lookupTables.catalogue();
    this.fit = new FitCard(ctx, { choose: (layer) => this.choose(layer) });
    this.cells = new CellsCard(ctx, client, {
      layer: () => this.layer,
      store: () => (ctx.viewer.layers().find((l) => l.name === this.layer)?.bent ? undefined : this.store),
      atlas: () => this.atlas,
      changed: () => {
        this.showCells = this.cells.found !== undefined;
        this.measure();
        this.draw();
      },
    });
    this.layer = ctx.state.get<{ layer?: string }>()?.layer ?? "";
    ctx.subscriptions.push(
      ctx.viewer.onLayersChanged(() => this.sync()),
      ctx.viewer.onStateChanged(() => {
        // A move of the view changes no layer.
        const generation = ctx.viewer.layersGeneration?.();
        if (generation === undefined || generation !== this.generation) this.sync();
      }),
      ctx.viewer.onCursorChanged(() => this.drawCursor()),
      ctx.state.onChanged(() => {
        const layer = ctx.state.get<{ layer?: string }>()?.layer;
        if (layer !== undefined && layer !== this.layer) this.choose(layer);
      }),
      () => this.hide(),
      () => {
        // Switched off: what is stopped now reports nothing.
        this.following = "";
        this.going?.abort();
        this.lookAbort?.abort();
        this.countAbort?.abort();
        this.cells.stop();
        this.fit.dispose();
      },
      () => this.client.dispose(),
    );
  }

  // ------------------------------------------------------------ model

  private storeOf(layer: string): string | undefined {
    return layer === "" ? undefined : storeOf(layerSourceUrl(this.ctx.viewer.layerSpec(layer)));
  }

  /** Follows the scene while the panel is shown: the segmentation layers, the chosen one's table and store. */
  private sync(): void {
    if (this.parts === undefined) return;
    this.generation = this.ctx.viewer.layersGeneration?.();
    const all = this.ctx.viewer.layers();
    this.layers = all.filter((l) => l.type === "segmentation").map((l) => l.name);
    this.labelImages = all.filter((l) => l.type === "image" && looksLikeLabels(l.name, l.sources)).map((l) => l.name);
    if (!this.layers.includes(this.layer)) this.layer = this.layers.find((l) => this.ctx.viewer.lookupTables.of(l) !== undefined) ?? this.layers[0] ?? "";
    const table = this.layer === "" ? undefined : this.ctx.viewer.lookupTables.of(this.layer);
    const store = this.storeOf(this.layer);
    const image = `${this.layer}|${store}`;
    if (this.following !== `${image}|${table}`) {
      if (!this.following.startsWith(`${image}|`)) this.forgetImage();
      this.following = `${image}|${table}`;
      this.store = store;
      this.table = table;
      if (this.layer !== "") void this.load();
    }
    this.draw();
  }

  /** Whether the layer, its store and its table are still those of `following`. */
  private readonly still = (following: string) => this.following === following;
  /** Whether the layer and its store are still those of `following`, whatever the table. */
  private readonly sameImage = (following: string) => this.following !== "" && this.following.slice(0, this.following.lastIndexOf("|")) === following.slice(0, following.lastIndexOf("|"));

  /** The counts, the match and the region chosen belong to the last image. */
  private forgetImage(): void {
    this.countAbort?.abort();
    this.lookAbort?.abort();
    this.going?.abort();
    this.counted = undefined;
    this.countState = { kind: "idle" };
    this.matchState = { kind: "idle" };
    this.rematching = false;
    this.setAtlas(undefined);
  }

  private setAtlas(atlas: Atlas | undefined): void {
    this.atlas = atlas;
    this.expanded.clear();
    // A single root (the Allen ontology's "root") is opened, to show its parts.
    if (atlas?.roots.length === 1) this.expanded.add(atlas.roots[0].key);
    this.chosen = undefined;
    this.focused = undefined;
    this.side = "both";
    this.measure();
  }

  /** The regions' volumes, from the counts and the atlas in force. */
  private measure(): void {
    const { atlas, counted } = this;
    this.totals = this.sides = undefined;
    this.cellTotals = atlas && this.cells.totals(atlas);
    this.treeGeneration++;
    if (atlas === undefined || counted === undefined) return;
    const voxels = this.voxelsPerValue(counted);
    if (atlas.kind !== "values") {
      const values = [...voxels.keys()].filter((v) => v !== 0n && !atlas.names(v)).sort((a, b) => voxels.get(b)! - voxels.get(a)!);
      atlas.addUnnamed(values.slice(0, VALUES_LISTED));
    }
    this.totals = atlas.totals(voxels);
    this.sides = atlas.sides(voxels);
    let largest = 0;
    for (const n of this.totals.values()) largest = Math.max(largest, n);
    // An image whose file states no unit is counted in voxels until it is given one.
    this.unit = this.ctx.viewer.hasUnit?.([this.layer]) === false ? { name: "voxels", size: counted.voxelVolume } : volumeUnit(largest * counted.voxelVolume);
  }

  /**
   * An image layer of labels made a segmentation layer (one undo step): its source kept, its image settings (shader,
   * blending, rendering samples) let go; then chosen here.
   */
  private useAsSegmentation(name: string): void {
    this.ctx.viewer.patchState((ng) => {
      const layer = ((ng.layers as Record<string, unknown>[] | undefined) ?? []).find((l) => l.name === name);
      if (layer === undefined) return;
      layer.type = "segmentation";
      for (const key of ["shader", "shaderControls", "blend", "volumeRendering", "volumeRenderingMode", "volumeRenderingDepthSamples", "volumeRenderingGain", "crossSectionRenderScale"]) delete layer[key];
    });
    this.choose(name);
  }

  private choose(layer: string): void {
    this.layer = layer;
    if (this.ctx.state.get<{ layer?: string }>()?.layer !== layer) this.ctx.state.set({ layer });
    this.sync();
  }

  /** Makes the tree: from the layer's table, or without one from the values in the image, with the tables that fit. */
  private async load(): Promise<void> {
    const { table, following } = this;
    this.rematching = false;
    this.setAtlas(undefined);
    if (table === undefined) {
      this.tableState = { kind: "idle" };
      await this.identify();
      return;
    }
    this.tableState = { kind: "reading" };
    // The counts do not wait for the names.
    void this.count();
    try {
      const atlas = Atlas.fromTable(await this.ctx.viewer.lookupTables.load(table));
      if (!this.still(following)) return;
      this.tableState = { kind: "idle" };
      this.setAtlas(atlas);
      if (this.counted !== undefined && this.countState.kind === "idle") void this.refine(this.counted);
    } catch (e) {
      if (!this.still(following)) return;
      this.tableState = { kind: "failed", message: (e as Error).message, url: table };
    }
    this.draw();
  }

  /**
   * Which of the app's tables fits the values in the image: a small level is
   * read, and every table that comes with the app compared with it, and
   * those downloaded that the person has asked to have checked.
   */
  private async identify(): Promise<void> {
    const { following, store, layer } = this;
    if (store === undefined) {
      this.countState = { kind: "unreadable" };
      return this.draw();
    }
    const search = ++this.searches;
    const mine = () => this.still(following) && search === this.searches;
    const set = (state: MatchState) => {
      this.matchState = state;
      this.drawMatch();
    };
    set({ kind: "reading" });
    try {
      const look = await this.looks.get(
        store,
        () =>
          this.ctx.jobs.run(`Reading which values ${layer} has`, (job) => {
            const controller = new AbortController();
            this.lookAbort = controller;
            return this.client.look(
              store,
              (done, total) => {
                if (job.cancelled) controller.abort();
                job.progress(done / total, `${done} of ${total} chunks`);
                if (mine()) set({ kind: "reading", percent: Math.round((100 * done) / total) });
              },
              controller.signal,
            );
          }),
        () => 1,
      );
      // A small image was read as the count would read it: it need not be read again.
      if (look.part === undefined && look.sizes !== undefined && look.level === countingLevel(look.sizes) && !this.counts.has(store)) this.counts.put(store, look, 1);
      if (!mine()) return;
      if (this.table === undefined) {
        const counted = (await this.counts.peek(store)) ?? (look.part === undefined ? look : undefined);
        if (!mine()) return;
        this.counted = counted;
        const voxels = this.voxelsPerValue(look);
        voxels.delete(0n);
        if (this.atlas === undefined) this.setAtlas(Atlas.fromValues([...voxels.keys()].sort((a, b) => voxels.get(b)! - voxels.get(a)!).slice(0, VALUES_LISTED)));
      }
      this.draw();
      const tables = await Promise.all(
        this.catalogue
          .filter((t) => !t.fetched || this.checked.has(t.url))
          // One that cannot be read is not offered.
          .map(async (t): Promise<Candidate | undefined> => {
            try {
              return { url: t.url, title: t.title, table: await this.ctx.viewer.lookupTables.load(t.url) };
            } catch (e) {
              if (t.fetched) throw e;
              return undefined;
            }
          }),
      );
      if (!mine()) return;
      set({ kind: "done", look, match: matchTables(look.labels, tables.filter((t) => t !== undefined), `${layer} ${store}`) });
    } catch (e) {
      if (mine()) set(isAbort(e) ? { kind: "cancelled" } : { kind: "failed", message: (e as Error).message });
    }
  }

  /** Downloads a table to compare it with the image too. */
  private check(url: string): void {
    this.checked.add(url);
    void this.identify().then(() => {
      // One that could not be downloaded is left out of the next try.
      if (this.matchState.kind === "failed") this.checked.delete(url);
    });
  }

  /** Gives the layer a table (or none), as Render › Lookup table would. */
  private async setTable(url: string | undefined): Promise<void> {
    this.tableState = url === undefined ? { kind: "idle" } : { kind: "reading" };
    this.draw();
    try {
      await this.ctx.viewer.lookupTables.apply(this.layer, url);
    } catch (e) {
      this.tableState = { kind: "failed", message: (e as Error).message, url };
    }
    this.sync();
  }

  private voxelsPerValue(counted: Counted): Map<bigint, number> {
    return new Map([...counted.labels].map(([v, s]) => [v, s.count]));
  }

  /**
   * Counts the label image's voxels, once per store (the last few stores'
   * counts are kept).  A count cancelled or failed is not started again by
   * itself, only when asked: Count again, a region gone to, or choosing the
   * layer.  With `level`, that level is read however large it is.
   */
  private async count(level?: number): Promise<Counted | undefined> {
    const { layer, store, following } = this;
    // Still the count wanted: the same layer, reading the same store (its source may have changed meanwhile).
    const mine = () => this.sameImage(following);
    if (store === undefined) {
      this.countState = { kind: "unreadable" };
      this.drawVolumes();
      return undefined;
    }
    // A count kept settles at once: nothing to report meanwhile.
    if (this.counts.peek(store) === undefined) {
      this.countState = { kind: "counting" };
      this.drawVolumes();
    }
    const counted = this.counts.get(
      store,
      () =>
        this.ctx.jobs.run(`Counting the regions of ${layer}`, async (job) => {
          const controller = new AbortController();
          this.countAbort = controller;
          return this.client.count(
            store,
            (done, total) => {
              if (job.cancelled) controller.abort();
              job.progress(done / total, `${done} of ${total} chunks`);
              if (mine()) {
                this.countState = { kind: "counting", percent: Math.round((100 * done) / total) };
                this.drawVolumes();
              }
            },
            controller.signal,
            level,
          );
        }),
      () => 1,
    );
    try {
      const c = await counted;
      if (!mine()) return c;
      this.useCounts(c);
      void this.refine(c);
      return c;
    } catch (e) {
      if (mine()) {
        this.countState = isAbort(e)
          ? { kind: "cancelled" }
          : e instanceof LargeImage
            ? { kind: "large", level: e.level, voxels: voxelsOf(e.size) }
            : { kind: "failed", message: (e as Error).message };
        this.drawVolumes();
      }
      return undefined;
    }
  }

  private useCounts(c: Counted): void {
    this.counted = c;
    this.countState = { kind: "idle" };
    this.measure();
    this.draw();
  }

  /** The table's regions with a value not seen in a count (none at level 0: every voxel was read). */
  private unseen(c: Counted | undefined = this.counted): number {
    if (c === undefined || c.level === 0 || this.atlas === undefined || this.atlas.kind === "values") return 0;
    let n = 0;
    for (const r of this.atlas.all()) if (r.value !== undefined && r.value !== 0n && !c.labels.has(r.value)) n++;
    return n;
  }

  /**
   * Counts again at a finer level when the table has regions the count did
   * not see (they may be smaller than a voxel there): the finest level read
   * in about REFINE_SECONDS at the first count's rate, or `level` when the
   * user asks (Measure at the finest level: level 0, however long).  The
   * coarse counts show meanwhile; Cancel keeps them.
   */
  private async refine(c: Counted, level?: number): Promise<void> {
    if (level === undefined && this.unseen(c) === 0) return;
    const chosen = level ?? refineLevel(c.sizes ?? [], c.level, c.seconds ?? Infinity);
    if (chosen === undefined || chosen >= c.level) return;
    const { layer, following } = this;
    const mine = () => this.sameImage(following) && this.counted === c;
    this.countAbort?.abort();
    const controller = new AbortController();
    this.countAbort = controller;
    this.countState = { kind: "refining", level: chosen };
    this.drawVolumes();
    try {
      const fine = await this.ctx.jobs.run(`Counting the regions of ${layer} at level ${chosen}`, (job) =>
        this.client.count(
          c.store,
          (done, total) => {
            if (job.cancelled) controller.abort();
            job.progress(done / total, `${done} of ${total} chunks`);
            if (mine()) {
              this.countState = { kind: "refining", level: chosen, percent: Math.round((100 * done) / total) };
              this.drawVolumes();
            }
          },
          controller.signal,
          chosen,
        ),
      );
      // Kept in place of the coarse counts.
      this.counts.put(c.store, fine, 1);
      if (mine()) this.useCounts(fine);
    } catch (e) {
      if (mine()) {
        // Cancelled: the coarse counts stay, with Measure at the finest level beside them.
        this.countState = isAbort(e) ? { kind: "idle" } : { kind: "failed", message: (e as Error).message };
        this.drawVolumes();
      }
    } finally {
      if (this.countAbort === controller) this.countAbort = undefined;
    }
  }

  // ---------------------------------------------------------- actions

  /** The labels acted on: the region's and its descendants', of the side chosen. */
  private values(region: Region): bigint[] {
    const side = region === this.chosen && this.side !== "both" ? this.side : undefined;
    return this.atlas!.values(region, side);
  }

  /** Shows a region and its descendants: only them, or added to those shown. */
  private show(region: Region, mode: "only" | "add"): void {
    const values = this.values(region).map(String);
    const layer = this.layer;
    this.ctx.viewer.patchState((ng) => {
      const spec = ((ng.layers as Record<string, unknown>[] | undefined) ?? []).find((l) => l.name === layer);
      if (spec === undefined) return;
      const wanted = new Set(values);
      // "!id" is a segment listed but hidden: shown now if it is one of the region's.
      const kept = mode === "add" ? ((spec.segments as string[] | undefined) ?? []).filter((s) => !wanted.has(s.replace(/^!/, ""))) : [];
      spec.segments = [...kept, ...values];
      spec.visible = true;
    });
  }

  /**
   * Shows every segment: the table's values and those counted in the image,
   * listed.  An empty list would show them all in the slices but no mesh in
   * the 3-D view, which draws only the segments listed.
   */
  showAll(): void {
    const layer = this.layer;
    const values = new Set<string>();
    for (const r of this.atlas?.all() ?? []) if (r.value !== undefined && r.value !== 0n) values.add(String(r.value));
    for (const v of this.counted?.labels.keys() ?? []) if (v !== 0n) values.add(String(v));
    this.ctx.viewer.patchState((ng) => {
      const spec = ((ng.layers as Record<string, unknown>[] | undefined) ?? []).find((l) => l.name === layer);
      if (spec === undefined) return;
      if (values.size === 0) delete spec.segments;
      else spec.segments = [...values];
      spec.visible = true;
    });
  }

  /**
   * Moves the views to the region's voxel nearest its centre, counting the
   * image first if it is not counted.  A new Go to, or Cancel, stops the
   * one under way.
   */
  async goTo(region: Region): Promise<void> {
    // The layer and table asked about: the answer is dropped if either changes meanwhile.
    const layer = this.layer;
    const atlas = this.atlas;
    if (atlas === undefined) return;
    this.going?.abort();
    const controller = new AbortController();
    this.going = controller;
    const { signal } = controller;
    const mine = () => this.going === controller;
    const status = this.parts?.goStatus;
    const report = (fn: () => void) => void (mine() && fn());
    const retry = { label: "Retry", run: () => void this.goTo(region) };
    this.drawGoing();
    report(() => status?.progress(`Going to ${region.name}…`));
    try {
      const counted = this.counted ?? (await abortable(this.count(), signal));
      if (this.layer !== layer || this.atlas !== atlas) return report(() => status?.clear());
      if (counted === undefined) return report(() => status?.error(`Could not go to ${region.name}: the label image is not counted.`, this.countState.kind === "large" ? undefined : retry));
      const voxel = await this.client.centre(counted, this.values(region), signal, (done, total) =>
        report(() => status?.progress(`Going to ${region.name}… ${Math.round((100 * done) / total)}%`)),
      );
      if (!mine()) return;
      if (this.layer !== layer) return status?.clear();
      if (voxel === undefined) return status?.error(`${region.name} has no voxels in ${layer}.`);
      const space = globalSpace(this.ctx.viewer.getState());
      const placed = placement(this.ctx.viewer.layerTransform(layer), counted.voxelToRas, space);
      if (placed === undefined) return status?.error(`Can't go to ${region.name}: ${layer} has no x, y, z placement in the view.`);
      const at = apply(placed.voxelToGlobal, voxel);
      const position = space.names.map(() => NaN);
      placed.dims.forEach((d, r) => (position[d] = at[r]));
      this.ctx.viewer.setPosition(position);
      status?.clear();
    } catch (e) {
      // Cancelled: nothing to report.
      report(() => (isAbort(e) ? status?.clear() : status?.error(`Could not go to ${region.name}: ${(e as Error).message}`, retry)));
    } finally {
      if (mine()) this.going = undefined;
      this.drawGoing();
    }
  }

  /** Cells a mm³ of a region with its descendants, or "" when its volume is not known. */
  private density(r: Region): number | "" {
    const volume = (this.totals?.get(r) ?? 0) * (this.counted?.voxelVolume ?? 0);
    return volume > 0 && this.unit.name !== "voxels" ? Number(((this.cellTotals?.cells.get(r) ?? 0) / volume).toPrecision(5)) : "";
  }

  private async saveCsv(): Promise<void> {
    const asked = askUnit(this.ctx.viewer, [this.layer]);
    if (asked && (await asked)) {
      // Its voxels have another size now: read again.
      this.sync();
      await this.load();
      await this.count();
    } else if (asked) this.ctx.ui.toast(`“${this.layer}” has no unit: its regions are saved in voxels, without volumes.`);
    const { atlas, counted, totals, sides, cellTotals } = this;
    if (atlas === undefined || counted === undefined || totals === undefined) return;
    const found = cellTotals && this.cells.found;
    const cellsOf = new Map(Array.from(found?.labels ?? [], (v, i) => [BigInt(v), i]));
    const own = this.voxelsPerValue(counted);
    const known = this.unit.name !== "voxels";
    const volume = (voxels: number) => (known ? voxels * counted.voxelVolume : "");
    const rows: (string | number)[][] = [["value", "acronym", "name", "path", "voxels", "volume_mm3", "voxels_with_descendants", "volume_with_descendants_mm3", "level_counted", "left_mm3", "right_mm3"]];
    for (const r of atlas.all()) {
      const total = totals.get(r) ?? 0;
      const n = r.value === undefined ? 0 : (own.get(r.value) ?? 0);
      const s = sides?.get(r);
      rows.push([r.value?.toString() ?? "", r.acronym ?? "", r.name, atlas.pathText(r, " > "), n, volume(n), total, volume(total), counted.level, s ? volume(s.left) : "", s ? volume(s.right) : ""]);
    }
    // The cells counted, with a row for those in no region, so that the column adds up to all of them.
    if (found !== undefined) {
      rows[0].push("cells", "cells_near_border", "cells_with_descendants", "cells_with_descendants_near_border", "cells_per_mm3_with_descendants");
      atlas.all().forEach((r, i) => {
        const at = r.value === undefined ? undefined : cellsOf.get(r.value);
        rows[i + 1].push(at === undefined ? 0 : found.counts[at], at === undefined ? 0 : found.near[at], cellTotals!.cells.get(r) ?? 0, cellTotals!.near.get(r) ?? 0, this.density(r));
        if (at !== undefined) cellsOf.delete(r.value!);
      });
      const rest = [["(no region)", found.empty, found.emptyNear], ["(outside the image)", found.beyond, 0], ...[...cellsOf].map(([v, at]) => [`Value ${v}`, found.counts[at], found.near[at]])] as [string, number, number][];
      for (const [what, count, near] of rest) rows.push(["", "", what, ...rows[0].slice(3, 11).map(() => ""), count, near, "", "", ""]);
    }
    // A column of its own, only when there is something to say.
    const note = incomplete(counted.unread);
    if (note) rows.forEach((row, i) => row.push(i === 0 ? "note" : note));
    const name = `${safeFileName(this.layer, "atlas")}_regions.csv`;
    const record = makeRecord(this.ctx, {
      tool: "Atlas: region volumes",
      settings: { regions: atlas.all().length, left_and_right: sides !== undefined },
      images: [{ layer: this.layer, level: counted.level, voxelSize: known ? voxelSizeOf(counted.voxelToRas) : undefined }],
    });
    downloadBlob(new Blob([csv(rows)], { type: "text/csv" }), name);
    void saveRecord(this.ctx, record, name);
    if (found !== undefined) void saveRecord(this.ctx, this.cells.record(), name.replace("_regions.csv", "_cells.csv"));
  }

  /** The region under the pointer in the views. */
  private under(): { value: bigint; region: Region | undefined } | undefined {
    if (this.atlas === undefined || this.layer === "") return undefined;
    const value = labelOf(this.ctx.viewer.cursor().values[this.layer]);
    return value === undefined || value === 0n ? undefined : { value, region: this.atlas.regionOf(value) };
  }

  /** A click in a view (not a drag) on a region: chosen, and the tree opened at it.  The view's own click still happens. */
  private onViewClick(e: MouseEvent, from: { x: number; y: number } | undefined): void {
    if (e.button !== 0 || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
    if (from === undefined || Math.hypot(e.clientX - from.x, e.clientY - from.y) > 4) return;
    const target = e.target as Node | null;
    if (!this.ctx.viewer.panels().some((p) => p.element.contains(target)) || this.ctx.viewer.annotationInProgress()) return;
    const region = this.under()?.region;
    if (region !== undefined) this.find(region);
  }

  /** Chooses a region where it is, and opens the tree at it. */
  private find(region: Region): void {
    const atlas = this.atlas!;
    if (this.query.trim() !== "" && !atlas.search(this.query).shown.has(region)) {
      this.query = "";
      if (this.parts) this.parts.search.value = "";
    }
    for (const r of atlas.path(region).slice(0, -1)) this.expanded.add(r.key);
    this.treeGeneration++;
    this.focused = region;
    this.setChosen(region);
    this.parts?.rows.get(region)?.querySelector(".at-node")?.scrollIntoView({ block: "nearest" });
  }

  private setChosen(region: Region): void {
    // The move under way was to another region.
    this.going?.abort();
    this.chosen = region;
    this.side = "both";
    this.drawTree();
    this.drawChosen();
    this.drawBoxes();
  }

  /** Chooses a region in the tree: its row marked, its volumes below, the views taken to it. */
  pick(region: Region): void {
    this.setChosen(region);
    // One with no voxels says so where its volume would be.
    if (this.totals === undefined || this.totals.has(region)) void this.goTo(region);
  }

  /** Boxes round the region chosen, in the views while the panel is shown: one a side when it has two. */
  private drawBoxes(): void {
    for (const b of this.boxes) b.dispose();
    this.boxes = [];
    const { chosen, counted, atlas } = this;
    if (this.parts === undefined || chosen === undefined || counted === undefined || atlas === undefined) return;
    const space = globalSpace(this.ctx.viewer.getState());
    const placed = placement(this.ctx.viewer.layerTransform(this.layer), counted.voxelToRas, space);
    if (placed === undefined) return;
    const s = this.sides?.get(chosen);
    const parts: SideChoice[] = this.side !== "both" ? [this.side] : s && s.left > 0 && s.right > 0 ? ["left", "right"] : ["both"];
    for (const part of parts) {
      const lo = [Infinity, Infinity, Infinity];
      const hi = [-Infinity, -Infinity, -Infinity];
      let n = 0;
      for (const v of atlas.values(chosen, part === "both" ? undefined : part)) {
        const stats = counted.labels.get(v);
        if (stats === undefined) continue;
        n += stats.count;
        for (let k = 0; k < 3; ++k) {
          lo[k] = Math.min(lo[k], stats.lo[k] - 0.5);
          hi[k] = Math.max(hi[k], stats.hi[k] + 0.5);
        }
      }
      if (n === 0) continue;
      const lower = space.names.map(() => 0);
      const upper = space.names.map(() => 0);
      for (const d of placed.dims) (lower[d] = Infinity), (upper[d] = -Infinity);
      // The layer may be turned: the box that holds all eight corners.
      for (let c = 0; c < 8; ++c) {
        const at = apply(placed.voxelToGlobal, [0, 1, 2].map((k) => (c & (1 << k) ? hi : lo)[k]));
        placed.dims.forEach((d, r) => {
          lower[d] = Math.min(lower[d], at[r]);
          upper[d] = Math.max(upper[d], at[r]);
        });
      }
      // Two boxes sit side by side: their captions say the side, the panel the region.
      const text = parts.length === 1 ? chosen.name : part === "left" ? "Left" : "Right";
      this.boxes.push(
        this.ctx.views.add({ kind: "box", id: `region-${part}`, lower, upper, editable: false, caption: { text, value: `${volumeText(n * counted.voxelVolume, this.unit)} ${this.unit.name}` } }),
      );
    }
  }

  // ------------------------------------------------------------ views

  /** The panel's parts, made once per showing. */
  private build() {
    const empty = emptyState("No segmentation in this scene.", { label: "Open data…", run: () => void this.ctx.commands.invoke("dataset.add") });

    const layer = el("select", { class: "text-input", "aria-label": "Segmentation layer" });
    layer.addEventListener("change", () => this.choose(layer.value));
    // The catalogue's tables, grouped, and one more for a table of the layer's own (a file).
    const own = el("option", { value: "", hidden: true });
    const table = el("select", { class: "text-input", "aria-label": "Atlas" }, el("option", { value: "" }, "None (numbers only)"), own);
    for (const group of new Set(this.catalogue.map((t) => t.group))) {
      table.append(
        el("optgroup", { label: group }, ...this.catalogue.filter((t) => t.group === group).map((t) => el("option", { value: t.url }, t.fetched ? `${t.title} (downloaded)` : t.title))),
      );
    }
    table.addEventListener("change", () => void this.setTable(table.value === "" ? undefined : table.value));
    const layerField = field("Layer", layer);
    const head = el("div", { class: "grid-2" }, layerField, field("Names from", table));
    const tableStatus = statusLine();
    // Values of the image the table does not name.
    const misfitText = el("span", { class: "hint at-grow" });
    const misfit = el(
      "div",
      { class: "row" },
      misfitText,
      button("Which table fits?", () => {
        this.rematching = true;
        void this.identify();
      }),
    );

    const matchStatus = statusLine();
    const cancelLook = button("Cancel", () => this.lookAbort?.abort());
    const finding = el("p", { class: "at-finding" });
    const fits = el("div", { class: "stack" });
    const matchBadge = el("span");

    const cursor = el("div", { class: "at-cursor readout", "aria-live": "polite" });
    const search = el("input", { class: "text-input", type: "search", placeholder: "Find a region: name, acronym or value", "aria-label": "Find a region", value: this.query });
    search.addEventListener("input", () => {
      this.query = search.value;
      this.drawTree();
    });
    const only = checkbox("Only regions in the image", this.onlyPresent, (v) => {
      this.onlyPresent = v;
      // The filter needs the counts: a count cancelled starts again.
      if (v && this.counted === undefined && (this.countState.kind === "cancelled" || this.countState.kind === "failed")) void this.count();
      this.drawTree();
    });
    const shownText = el("span", { class: "hint" });
    const shown = el("div", { class: "row" }, shownText, el("span", { class: "spacer" }), button("Show all", () => this.showAll(), "Shows every region again, meshes in the 3-D view too"));
    // What the tree's columns say, once cells are counted.
    const kinds = (["volumes", "cells"] as const).map((k) => el("button", { type: "button", "data-kind": k, onclick: () => this.setColumns(k === "cells") }, k === "cells" ? "Cells" : "Volumes"));
    const columnsBy = el("div", { class: "segmented", role: "group", "aria-label": "Columns" }, ...kinds);
    const cols = el("div", { class: "at-cols", "aria-hidden": "true" });
    const tree = el("div", { class: "at-tree", role: "tree", "aria-label": "Regions" });
    tree.addEventListener("keydown", (e) => this.onTreeKey(e));
    const regionsBadge = el("span");

    const noChoice = el("p", { class: "hint" }, "Click a region here or in a view: its volumes show here, and a box round it in the views.");
    const chosenName = el("div", { class: "at-title" });
    const chosenPath = el("p", { class: "hint" });
    const chosenVolume = el("div", { class: "readout" });
    const chosenCells = el("div", { class: "readout" });
    const act = (fn: (r: Region) => void) => () => void (this.chosen && fn(this.chosen));
    const sideButtons = (["both", "left", "right"] as const).map((s) =>
      el("button", { type: "button", onclick: () => this.setSide(s), "data-side": s }, s === "both" ? "Both" : s === "left" ? "Left" : "Right"),
    );
    const sides = el("div", { class: "segmented", role: "group", "aria-label": "Side" }, ...sideButtons);
    const cancelGo = button("Cancel", () => this.going?.abort());
    const goStatus = statusLine();
    const chosen = el(
      "div",
      { class: "stack" },
      el("div", {}, chosenName, chosenPath, chosenVolume, chosenCells),
      el(
        "div",
        { class: "row" },
        sides,
        button("Show only", act((r) => this.show(r, "only")), "Hides every other region of this layer"),
        button("Also show", act((r) => this.show(r, "add")), "Shows this region with those shown already"),
      ),
      el("div", { class: "row" }, goStatus, cancelGo),
    );

    const grid = el("p", { class: "hint at-grow" });
    const saveCsv = button("Save CSV", () => void this.saveCsv(), "Every region's voxels and volume, its own, with everything under it, and by side");
    const countStatus = statusLine();
    const largeText = el("span", { class: "hint at-grow" });
    const large = el("div", { class: "row" }, largeText, button("Count them all", () => void (this.countState.kind === "large" && this.count(this.countState.level))));
    const cancelCount = button("Cancel", () => this.countAbort?.abort(), "Stop counting (the counts already made stay)");
    const fullCount = button("Measure at the finest level", () => void (this.counted && this.refine(this.counted, 0)));
    const browse = el(
      "div",
      { class: "stack at-browse" },
      search,
      cursor,
      shown,
      columnsBy,
      el("div", { class: "at-list" }, cols, tree),
      el("div", { class: "stack at-chosen" }, noChoice, chosen),
      el("div", { class: "row" }, grid, fullCount, saveCsv),
      only,
    );

    const cards = {
      match: card("atlas.match", "Which atlas is this?", { open: true, badge: matchBadge }, el("div", { class: "row" }, matchStatus, cancelLook), finding, fits),
      regions: card("atlas.regions", "Regions", { open: true, badge: regionsBadge, info: REGION_INFO }, el("div", { class: "row" }, countStatus, cancelCount), large, browse),
    };
    // Image layers of labels: offered as segmentations (the Atlas reads segmentation layers).
    const asLabels = el("div", { class: "stack at-as-labels" });
    const top = el("div", { class: "stack at-top" }, head, tableStatus, misfit);
    return {
      ...{ asLabels, empty, top, head, layer, layerField, own, table, tableStatus, misfit, misfitText, matchStatus, cancelLook, finding, fits, matchBadge, cursor, browse, columnsBy, kinds, search, only, shown, shownText, cols, tree, regionsBadge },
      ...{ noChoice, chosen, chosenName, chosenPath, chosenVolume, chosenCells, sides, sideButtons, cancelGo, goStatus, grid, saveCsv, large, largeText, countStatus, cancelCount, fullCount, cards },
      rows: new Map<Region, HTMLElement>(),
      items: new Map<HTMLElement, Region>(),
      /** What each table offered calls the value named in it. */
      samples: [] as { fit: Fit; text: HTMLElement }[],
      marked: undefined as HTMLElement | undefined,
      treeKey: "",
      layersKey: undefined as string | undefined,
    };
  }

  render(host: HTMLElement): () => void {
    const parts = this.build();
    this.parts = parts;
    host.append(parts.empty, parts.asLabels, parts.top, ...Object.values(parts.cards), this.cells.render(), this.fit.render());
    let from: { x: number; y: number } | undefined;
    const down = (e: MouseEvent) => (from = { x: e.clientX, y: e.clientY });
    const click = (e: MouseEvent) => this.onViewClick(e, from);
    document.addEventListener("mousedown", down, true);
    document.addEventListener("click", click, true);
    this.sync();
    this.drawBoxes();
    return () => {
      document.removeEventListener("mousedown", down, true);
      document.removeEventListener("click", click, true);
      if (this.parts === parts) this.hide();
    };
  }

  /** The panel is no longer shown: nothing of it stays in the views. */
  private hide(): void {
    this.parts = undefined;
    this.cells.hide();
    this.fit.hide();
    this.drawBoxes();
  }

  private setColumns(cells: boolean): void {
    this.showCells = cells;
    this.treeGeneration++;
    this.draw();
  }

  private setSide(side: SideChoice): void {
    this.side = side;
    this.drawChosen();
    this.drawBoxes();
    if (this.chosen !== undefined) void this.goTo(this.chosen);
  }

  /** Sets every part from the state. */
  private draw(): void {
    const p = this.parts;
    if (p === undefined) return;
    const none = this.layer === "";
    p.empty.hidden = !none;
    p.top.hidden = none;
    this.drawLabelImages();
    p.cards.regions.hidden = none || (this.atlas === undefined && this.table === undefined && this.countState.kind !== "unreadable");
    p.browse.hidden = this.atlas === undefined;
    p.columnsBy.hidden = this.cellTotals === undefined;
    for (const b of p.kinds) b.setAttribute("aria-pressed", String((b.getAttribute("data-kind") === "cells") === this.showCells));
    this.cells.sync();
    this.fit.sync();
    this.drawHead();
    this.drawMatch();
    this.drawTree();
    this.drawCursor();
    this.drawShown();
    this.drawChosen();
    this.drawVolumes();
    this.drawGoing();
    if (this.chosen !== undefined) this.drawBoxes();
  }

  /** The image layers that look like labels, each with Use as segmentation (drawn again only when they change). */
  private drawLabelImages(): void {
    const p = this.parts;
    if (p === undefined) return;
    const key = this.labelImages.join("\n");
    if (key === this.labelImagesKey && p.asLabels.childElementCount > 0 === this.labelImages.length > 0) return;
    this.labelImagesKey = key;
    p.asLabels.hidden = this.labelImages.length === 0;
    p.asLabels.replaceChildren(
      ...(this.labelImages.length === 0
        ? []
        : [
            el("p", { class: "hint" }, this.labelImages.length === 1 ? "This image layer looks like a label image (an atlas). The Atlas reads segmentation layers:" : "These image layers look like label images (atlases). The Atlas reads segmentation layers:"),
            ...this.labelImages.map((name) =>
              el("div", { class: "row" }, el("span", { class: "muted at-grow" }, name), button("Use as segmentation", () => this.useAsSegmentation(name), `Make “${name}” a segmentation layer (one undo step) and show its regions here`)),
            ),
          ]),
    );
  }

  private drawHead(): void {
    const p = this.parts;
    if (p === undefined) return;
    // The layer's options, replaced only when the layers change (an open select stays open).
    const key = this.layers.join("\n");
    if (p.layersKey !== key) {
      p.layersKey = key;
      p.layer.replaceChildren(...this.layers.map((name) => el("option", { value: name }, name)));
    }
    if (p.layer.value !== this.layer) p.layer.value = this.layer;
    // One layer is no choice.
    p.layerField.hidden = this.layers.length < 2;
    p.head.className = this.layers.length < 2 ? "stack" : "grid-2";
    const custom = this.table !== undefined && !this.catalogue.some((t) => t.url === this.table);
    p.own.hidden = !custom;
    if (custom) {
      p.own.value = this.table!;
      p.own.textContent = this.ctx.viewer.lookupTables.title(this.table!);
    }
    const value = this.table ?? "";
    if (p.table.value !== value) p.table.value = value;
    p.table.title = this.atlas ? `Listed as ${KIND_TEXT[this.atlas.kind]}` : "";
    const t = this.tableState;
    if (t.kind === "reading") p.tableStatus.progress("Reading the table…");
    else if (t.kind === "failed") p.tableStatus.error(`Could not read the table: ${t.message}`, { label: "Retry", run: () => void this.setTable(t.url) });
    else p.tableStatus.clear();
    // How much of the image the table names.
    const { atlas, counted } = this;
    let named = 0;
    let all = 0;
    if (atlas !== undefined && counted !== undefined && this.table !== undefined) {
      for (const v of counted.labels.keys()) {
        if (v === 0n) continue;
        all++;
        if (atlas.names(v)) named++;
      }
    }
    p.misfit.hidden = named === all || this.rematching;
    p.misfitText.textContent = `This table names ${named.toLocaleString()} of the ${all.toLocaleString()} values in the image.`;
    const present = all > 0 ? all : (counted?.labels.size ?? 0) - (counted?.labels.has(0n) ? 1 : 0);
    p.regionsBadge.textContent = atlas === undefined ? "" : counted !== undefined ? `${present.toLocaleString()} in the image` : atlas.all().filter((r) => r.value !== undefined && r.value !== 0n).length.toLocaleString();
    p.only.set(this.onlyPresent);
    p.only.hidden = atlas?.kind === "values";
  }

  /** Which of the app's tables fits an image without one. */
  private drawMatch(): void {
    const p = this.parts;
    if (p === undefined) return;
    const s = this.matchState;
    p.cards.match.hidden = this.layer === "" || s.kind === "idle" || (this.table !== undefined && !this.rematching);
    if (p.cards.match.hidden) return;
    if (s.kind === "reading") p.matchStatus.progress(`Reading which values the image has…${s.percent === undefined ? "" : ` ${s.percent}%`}`);
    else if (s.kind === "cancelled") p.matchStatus.error("Cancelled.", { label: "Look again", run: () => void this.identify() });
    else if (s.kind === "failed") p.matchStatus.error(`Could not compare the tables: ${s.message}`, { label: "Retry", run: () => void this.identify() });
    else p.matchStatus.clear();
    p.cancelLook.hidden = s.kind !== "reading";
    p.finding.hidden = p.fits.hidden = s.kind !== "done";
    p.matchBadge.textContent = s.kind === "done" ? badgeText(s.match.fits) : "";
    p.samples = [];
    if (s.kind !== "done") return;
    const { match, look } = s;
    p.finding.textContent = findingText(match);
    const rows: HTMLElement[] = match.fits.map((fit) => {
      const text = el("div", { class: "at-sample readout" });
      p.samples.push({ fit, text });
      const only = match.fits.length === 1 && fit.clear;
      return el(
        "div",
        { class: "at-fit" },
        el("span", { class: "at-title" }, fit.title),
        button("Use these names", () => void this.setTable(fit.url), `Gives ${this.layer} this table's names and colours (one undo step)`, only ? "btn primary small" : "btn outline small"),
        el("p", { class: "hint" }, evidenceText(fit)),
        text,
      );
    });
    const clear = match.fits.some((f) => f.clear);
    if (!clear && match.values >= FEWEST_VALUES) {
      for (const t of this.catalogue.filter((t) => t.fetched && !this.checked.has(t.url))) {
        rows.push(el("div", { class: "at-fit" }, el("span", {}, `${t.title}: not compared, as it has to be downloaded`), button("Download and compare", () => this.check(t.url))));
      }
    }
    const { size, level, part } = look;
    rows.push(
      el(
        "p",
        { class: "hint" },
        part ? `Read from ${part.join(" × ")} voxels in the middle of level ${level} (${size.join(" × ")}), which is too large to read whole.` : level > 0 ? `Read at level ${level}${this.ctx.viewer.hasUnit?.([this.layer]) === false ? "" : ` (${physicalText(Math.cbrt(look.voxelVolume))} voxels)`}: regions smaller than that may be missing.` : "",
        clear ? "" : `${part || level > 0 ? " " : ""}A table of your own: in the layer’s Rendering tab, File… beside Lookup table.`,
      ),
    );
    p.fits.replaceChildren(...rows);
    this.drawSamples();
  }

  /** What each table offered calls the region under the pointer, else the largest one. */
  private drawSamples(): void {
    const p = this.parts;
    const s = this.matchState;
    if (p === undefined || p.samples.length === 0 || s.kind !== "done") return;
    let value = labelOf(this.ctx.viewer.cursor().values[this.layer]);
    const pointed = value !== undefined && value !== 0n;
    if (!pointed) {
      let most = 0;
      for (const [v, { count }] of s.look.labels) if (v !== 0n && count > most) (most = count), (value = v);
    }
    for (const { fit, text } of p.samples) {
      const name = value === undefined ? undefined : fit.names.get(value);
      text.textContent = `${pointed ? "Under the pointer" : "The largest region"}, ${value}: ${name ?? "not in this table"}`;
    }
  }

  private drawCursor(): void {
    const p = this.parts;
    if (p === undefined) return;
    this.drawSamples();
    const u = this.under();
    if (u === undefined) {
      p.cursor.replaceChildren(el("span", { class: "faint at-prompt" }, "Point at a region in a view to see its name; click it to find it in the list."));
    } else if (u.region === undefined) {
      p.cursor.replaceChildren(el("span", {}, `${u.value} (not in the ${this.table === undefined ? "list" : "table"})`));
    } else {
      const r = u.region;
      const path = this.atlas!.path(r).slice(0, -1);
      p.cursor.replaceChildren(
        el("span", { class: "at-named" }, r.name, r.acronym ? ` ${r.acronym}` : "", r.name === `Value ${r.value}` ? "" : ` · ${r.value}`),
        path.length > 0 ? el("span", { class: "hint" }, path.map((x) => x.name).join(" › ")) : "",
      );
    }
    this.markUnder();
  }

  /** Marks the row of the region under the pointer, or the closest one above it that is open. */
  private markUnder(): void {
    const p = this.parts!;
    let row: HTMLElement | undefined;
    for (let r = this.under()?.region; r !== undefined && row === undefined; r = r.parent) row = p.rows.get(r);
    if (row === p.marked) return;
    p.marked?.classList.remove("at-under");
    row?.classList.add("at-under");
    p.marked = row;
  }

  /** How many of the image's regions the layer shows, when not all. */
  private drawShown(): void {
    const p = this.parts;
    if (p === undefined) return;
    const listed = this.layer === "" ? [] : ((this.ctx.viewer.layerSpec(this.layer)?.segments as unknown[] | undefined) ?? []).map(String);
    const shown = new Set(listed.filter((s) => !s.startsWith("!")));
    const present = this.counted ? [...this.counted.labels.keys()].filter((v) => v !== 0n).map(String) : (this.atlas?.all() ?? []).filter((r) => r.value !== undefined && r.value !== 0n).map((r) => String(r.value));
    const n = present.filter((v) => shown.has(v)).length;
    p.shown.hidden = shown.size === 0 || n === present.length;
    p.shownText.textContent = `The views show ${n.toLocaleString()} of ${present.length.toLocaleString()} regions.`;
  }

  /**
   * The tree: drawn again only when what it lists changes (the atlas, the
   * counts, the search), not when a region is chosen (its item is marked in
   * place) or opened (its children are added under it).
   */
  private drawTree(): void {
    const p = this.parts;
    if (p === undefined) return;
    const atlas = this.atlas;
    const key = `${this.treeGeneration}|${this.onlyPresent}|${this.query}`;
    if (atlas !== undefined && key !== p.treeKey) {
      p.treeKey = key;
      this.listRegions(atlas, p.tree);
    }
    for (const [r, item] of p.rows) item.setAttribute("aria-selected", String(r === this.chosen));
    this.markUnder();
    this.rove();
  }

  /** What the tree lists of `r`'s children, and whether `r` is open, for the counts and search in force. */
  private shape(atlas: Atlas): { children(r: Region): Region[]; open(r: Region): boolean; listed(r: Region): boolean; matches: Set<Region> } {
    const totals = this.onlyPresent && this.totals ? { has: (r: Region) => this.totals!.has(r) || this.cellTotals?.cells.has(r) === true } : undefined;
    const searching = this.query.trim() !== "";
    const { matches, shown } = atlas.search(this.query);
    const listed = (r: Region) => (totals === undefined || totals.has(r)) && (!searching || shown.has(r));
    return {
      matches,
      listed,
      children: (r) => r.children.filter((c) => totals === undefined || totals.has(c)),
      open: (r) => (searching ? r.children.some((c) => shown.has(c)) : this.expanded.has(r.key)),
    };
  }

  private listRegions(atlas: Atlas, tree: HTMLElement): void {
    const p = this.parts!;
    const scroll = tree.scrollTop;
    // The tree had the focus: the same region's item takes it back once drawn.
    const had = tree.contains(document.activeElement);
    p.rows.clear();
    p.items.clear();
    p.marked = undefined;
    this.drawColumns();
    const shape = this.shape(atlas);
    tree.replaceChildren();
    for (const r of atlas.roots) if (shape.listed(r)) tree.append(this.item(atlas, r, 0, shape));
    const totals = this.onlyPresent ? this.totals : undefined;
    const unseen = totals === undefined ? 0 : this.unseen();
    if (p.rows.size === 0) tree.append(el("p", { class: "empty" }, this.query.trim() !== "" ? "No region matches." : unseen > 0 ? "No regions seen at this level." : "No regions in the image."));
    // A coarse count may miss small regions: they are said to be unseen, not absent.
    if (unseen > 0 && this.counted) tree.append(el("p", { class: "hint at-unseen" }, `${unseen.toLocaleString()} more not seen at level ${this.counted.level}; they may be smaller than a voxel there.`));
    const unlisted = this.counted === undefined ? 0 : [...this.counted.labels.keys()].filter((v) => v !== 0n && atlas.regionOf(v) === undefined).length;
    if (unlisted > 0) tree.append(el("p", { class: "hint at-unseen" }, `Of the values without a name, the largest ${VALUES_LISTED.toLocaleString()} are listed; ${unlisted.toLocaleString()} more are not.`));
    tree.scrollTop = scroll;
    if (had) this.rove()?.focus();
  }

  /** A region's item in the tree: its row, and its children's items in a group when it is open. */
  private item(atlas: Atlas, r: Region, depth: number, shape: ReturnType<AtlasPanel["shape"]>): HTMLElement {
    const p = this.parts!;
    const children = shape.children(r).filter(shape.listed);
    const open = children.length > 0 && shape.open(r);
    const { cells, text } = this.volumes(r);
    const caret = el("span", { class: "at-caret", "aria-hidden": "true" }, children.length === 0 ? null : icon(open ? "chevron-down" : "chevron-right"));
    // Without a table, the colour the views give the value.
    const colour = r.colour ?? (atlas.kind === "values" && r.value !== undefined ? this.ctx.viewer.segmentColour(this.layer, r.value)?.map((c) => Math.round(255 * c)) : undefined);
    const row = el(
      "div",
      {
        class: "at-node",
        // The indent is the row's depth; the swatch the region's own colour.
        style: `padding-left: ${4 + depth * 10}px`,
        title: atlas.pathText(r),
      },
      caret,
      colour ? el("span", { class: "at-swatch", style: `background: rgb(${colour.join(",")})` }) : null,
      el("span", { class: "at-name" }, r.name),
      r.acronym ? el("span", { class: "at-acronym" }, r.acronym) : null,
      ...cells,
    );
    const item = el(
      "div",
      {
        class: `at-item${shape.matches.has(r) ? " at-match" : ""}`,
        role: "treeitem",
        tabindex: -1,
        "aria-level": depth + 1,
        "aria-expanded": children.length === 0 ? undefined : String(open),
        "aria-selected": String(r === this.chosen),
        // Its own name, not its children's.
        "aria-label": [r.name, r.acronym, text].filter(Boolean).join(", "),
      },
      row,
    );
    if (children.length > 0) caret.addEventListener("click", (e) => (e.stopPropagation(), this.toggle(r, !this.isOpen(r))));
    row.addEventListener("click", () => this.pick(r));
    row.addEventListener("dblclick", () => this.show(r, "only"));
    p.rows.set(r, item);
    p.items.set(item, r);
    if (open) item.append(this.group(atlas, children, depth + 1, shape));
    return item;
  }

  /** The columns' names, over the tree. */
  private drawColumns(): void {
    const p = this.parts!;
    const cells = this.showCells ? this.cellTotals : undefined;
    if (cells !== undefined) {
      p.cols.hidden = false;
      p.cols.replaceChildren(...(cells.sides.size > 0 ? [el("span", {}, "Cells"), el("span", { class: "at-num" }, "Left"), el("span", { class: "at-num" }, "Right"), el("span", { class: "at-num at-diff" }, "R − L")] : [el("span", {}, ""), el("span", { class: "at-num" }, "Cells"), el("span", { class: "at-num at-diff" }, "/ mm³")]));
      return;
    }
    p.cols.hidden = this.totals === undefined;
    const sided = (this.sides?.size ?? 0) > 0;
    p.cols.replaceChildren(
      el("span", {}, sided ? `Volume, ${this.unit.name}` : ""),
      ...(sided ? [el("span", { class: "at-num" }, "Left"), el("span", { class: "at-num" }, "Right"), el("span", { class: "at-num at-diff" }, "R − L")] : [el("span", {}, `Volume, ${this.unit.name}`)]),
    );
  }

  /** A region's volumes, for its row (left, right and their difference, when the atlas has sides) and in words. */
  private volumes(r: Region): { cells: HTMLElement[]; text: string | undefined } {
    const cell = (text: string, more = "") => el("span", { class: `at-num${more}` }, text);
    const counts = this.showCells ? this.cellTotals : undefined;
    if (counts !== undefined) {
      const all = counts.cells.get(r) ?? 0;
      const whole = (v: number) => (v >= 1e6 ? v.toExponential(1).replace("e+", "e") : v.toLocaleString("en-GB"));
      const words = `${all.toLocaleString("en-GB")} cell${all === 1 ? "" : "s"}`;
      if (counts.sides.size === 0) {
        const d = this.density(r);
        return { cells: [cell(whole(all)), cell(d === "" ? "" : densityText(d), " at-diff")], text: d === "" ? words : `${words}, ${densityText(d)} per mm³` };
      }
      const s = counts.sides.get(r);
      if (s === undefined) return { cells: [cell(whole(all), " at-both"), cell("", " at-diff")], text: words };
      const both = s.left > 0 && s.right > 0;
      return { cells: [cell(s.left > 0 || r.side === undefined ? whole(s.left) : ""), cell(s.right > 0 || r.side === undefined ? whole(s.right) : ""), cell(both ? differenceText(s) : "", " at-diff")], text: both ? `left ${s.left}, right ${s.right} cells` : words };
    }
    const n = this.totals?.get(r);
    const mm3 = this.counted?.voxelVolume;
    if (mm3 === undefined || this.totals === undefined) return { cells: [], text: undefined };
    const size = (voxels: number) => volumeText(voxels * mm3, this.unit);
    if ((this.sides?.size ?? 0) === 0) return { cells: [cell(size(n ?? 0))], text: `${size(n ?? 0)} ${this.unit.name}` };
    const s = this.sides!.get(r);
    if (s === undefined) return { cells: [cell(size(n ?? 0), " at-both"), cell("", " at-diff")], text: `${size(n ?? 0)} ${this.unit.name}` };
    const both = s.left > 0 && s.right > 0;
    // A label of one side has nothing to say of the other.
    const of = (side: Side) => (s[side] > 0 ? size(s[side]) : r.side !== undefined ? "" : "0");
    return {
      cells: [cell(of("left")), cell(of("right")), cell(both ? differenceText(s) : "", " at-diff")],
      text: both ? `left ${size(s.left)}, right ${size(s.right)} ${this.unit.name}` : `${size(s.left + s.right)} ${this.unit.name}`,
    };
  }

  private group(atlas: Atlas, children: Region[], depth: number, shape: ReturnType<AtlasPanel["shape"]>): HTMLElement {
    return el("div", { role: "group" }, ...children.map((c) => this.item(atlas, c, depth, shape)));
  }

  private isOpen(r: Region): boolean {
    return this.parts?.rows.get(r)?.getAttribute("aria-expanded") === "true";
  }

  /** Opens or closes a region in place: its children's items added under it, or taken away. */
  private toggle(r: Region, open: boolean): void {
    const p = this.parts;
    const atlas = this.atlas;
    const item = p?.rows.get(r);
    if (p === undefined || atlas === undefined || item === undefined || item.getAttribute("aria-expanded") === null) return;
    // While searching, what is open follows the search.
    if (this.query.trim() !== "" || this.isOpen(r) === open) return;
    if (open) this.expanded.add(r.key);
    else this.expanded.delete(r.key);
    const shape = this.shape(atlas);
    const group = item.querySelector("[role=group]");
    if (open) item.append(this.group(atlas, shape.children(r).filter(shape.listed), Number(item.getAttribute("aria-level")), shape));
    else if (group !== null) {
      const had = group.contains(document.activeElement);
      for (const sub of group.querySelectorAll("[role=treeitem]")) {
        const gone = p.items.get(sub as HTMLElement);
        p.items.delete(sub as HTMLElement);
        if (gone !== undefined) p.rows.delete(gone);
        if (gone === this.focused) this.focused = r;
      }
      group.remove();
      if (had) item.focus();
    }
    item.setAttribute("aria-expanded", String(open));
    item.querySelector(".at-caret")!.replaceChildren(icon(open ? "chevron-down" : "chevron-right"));
    this.markUnder();
    this.rove();
  }

  /** Puts one item in the tab order: the one last focused, else the region chosen, else the first; returns it. */
  private rove(): HTMLElement | undefined {
    const p = this.parts;
    if (p === undefined) return undefined;
    const first = this.visible()[0];
    const target = (this.focused && p.rows.get(this.focused)) ?? (this.chosen && p.rows.get(this.chosen)) ?? first;
    for (const item of p.rows.values()) item.setAttribute("tabindex", item === target ? "0" : "-1");
    return target;
  }

  /** The items shown, top to bottom. */
  private visible(): HTMLElement[] {
    return (this.parts?.tree.querySelectorAll("[role=treeitem]") ?? []) as unknown as HTMLElement[];
  }

  private focusOn(item: HTMLElement | undefined): void {
    const r = item && this.parts?.items.get(item);
    if (item === undefined || r === undefined) return;
    this.focused = r;
    this.rove();
    item.focus();
    (item as Partial<HTMLElement>).scrollIntoView?.({ block: "nearest" });
  }

  /**
   * The tree's keys, after the WAI-ARIA tree pattern: Up and Down move,
   * Right opens a region or goes to its first child, Left closes it or goes
   * to its parent, Home and End go to the first and last, Enter or Space
   * chooses, and a letter goes to the next region whose name starts with
   * what has been typed.
   */
  private onTreeKey(e: KeyboardEvent): void {
    const p = this.parts;
    const item = e.target as HTMLElement;
    const r = p?.items.get(item);
    if (p === undefined || r === undefined) return;
    const list = [...this.visible()];
    const i = list.indexOf(item);
    let to: HTMLElement | undefined;
    switch (e.key) {
      case "ArrowDown":
        to = list[i + 1];
        break;
      case "ArrowUp":
        to = list[i - 1];
        break;
      case "Home":
        to = list[0];
        break;
      case "End":
        to = list[list.length - 1];
        break;
      case "ArrowRight":
        if (item.getAttribute("aria-expanded") === "false") this.toggle(r, true);
        else if (item.getAttribute("aria-expanded") === "true") to = item.querySelector<HTMLElement>("[role=treeitem]") ?? undefined;
        else return;
        break;
      case "ArrowLeft":
        if (item.getAttribute("aria-expanded") === "true" && this.query.trim() === "") this.toggle(r, false);
        else if ((to = r.parent && p.rows.get(r.parent)) === undefined) return;
        break;
      case "Enter":
      case " ":
        this.focused = r;
        this.pick(r);
        break;
      default: {
        if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey || !/\S/.test(e.key)) return;
        const now = Date.now();
        this.typed = { text: now - this.typed.at < 700 ? this.typed.text + e.key.toLowerCase() : e.key.toLowerCase(), at: now };
        const name = (x: HTMLElement) => p.items.get(x)!.name.toLowerCase();
        // The next region starting with what was typed, from this one when adding to it, else from the one after.
        const from = this.typed.text.length > 1 ? i : i + 1;
        const order = [...list.slice(from), ...list.slice(0, from)];
        to = order.find((x) => name(x).startsWith(this.typed.text));
        if (to === undefined) return;
      }
    }
    e.preventDefault();
    if (to !== undefined) this.focusOn(to);
  }

  private drawChosen(): void {
    const p = this.parts;
    if (p === undefined) return;
    const { chosen: r, atlas, counted: c } = this;
    p.noChoice.hidden = r !== undefined;
    p.chosen.hidden = r === undefined || atlas === undefined;
    if (r === undefined || atlas === undefined) return;
    p.chosenName.textContent = `${r.name}${r.acronym ? ` ${r.acronym}` : ""}${r.value !== undefined && r.name !== `Value ${r.value}` ? ` · ${r.value}` : ""}`;
    // Where it sits: the regions above it (none for one at the top).
    const above = atlas.path(r).slice(0, -1);
    p.chosenPath.hidden = above.length === 0;
    p.chosenPath.textContent = above.map((x) => x.name).join(" › ");
    const counts = this.cellTotals;
    p.chosenCells.hidden = counts === undefined;
    if (counts !== undefined) {
      const [cells, near, d] = [counts.cells.get(r) ?? 0, counts.near.get(r) ?? 0, this.density(r)];
      p.chosenCells.textContent = `${cells.toLocaleString("en-GB")} cell${cells === 1 ? "" : "s"}${d === "" || cells === 0 ? "" : `, ${densityText(d)} per mm³`}${near === 0 ? "" : `; ${near.toLocaleString("en-GB")} near a border`}.`;
    }
    const n = this.totals?.get(r) ?? (c ? 0 : undefined);
    const s = this.sides?.get(r);
    const both = s !== undefined && s.left > 0 && s.right > 0;
    p.sides.hidden = !both;
    for (const b of p.sideButtons) b.setAttribute("aria-pressed", String(b.getAttribute("data-side") === this.side));
    p.chosenVolume.hidden = n === undefined || c === undefined;
    if (n === undefined || c === undefined) return;
    if (n === 0) {
      p.chosenVolume.textContent = c.level > 0 ? `Not seen at level ${c.level}: it may be smaller than a voxel there.` : "Not in this image.";
      return;
    }
    const known = this.unit.name !== "voxels";
    const size = (voxels: number) => (known ? `${Number(((voxels * c.voxelVolume) / this.unit.size).toPrecision(4))} ${this.unit.name}` : `${voxels.toLocaleString("en-GB")} voxel${voxels === 1 ? "" : "s"}`);
    const inVoxels = known ? ` (${n.toLocaleString()} voxel${n === 1 ? "" : "s"})` : "";
    const difference = s && differenceText(s);
    const larger = !both || s.left === s.right ? "" : ` The ${s.right > s.left ? "right" : "left"} is larger by ${difference!.slice(1)} of their mean.`;
    p.chosenVolume.textContent = both
      ? `Left ${size(s.left)}, right ${size(s.right)}.${difference === "0%" ? " The same to 0.1%." : larger} ${s.left + s.right < n ? "With what is on neither side" : "Together"} ${size(n)}${inVoxels}.`
      : `${size(n)}${inVoxels}.`;
  }

  private drawGoing(): void {
    const p = this.parts;
    if (p === undefined) return;
    p.cancelGo.hidden = this.going === undefined;
  }

  private drawVolumes(): void {
    const p = this.parts;
    if (p === undefined) return;
    const s = this.countState;
    const again = { label: s.kind === "cancelled" ? "Count again" : "Retry", run: () => void this.count() };
    if (s.kind === "counting") p.countStatus.progress(`Counting the voxels…${s.percent === undefined ? "" : ` ${s.percent}%`}`);
    else if (s.kind === "refining") p.countStatus.progress(`Counting at level ${s.level}${s.level === 0 ? " (the finest)" : ""}…${s.percent === undefined ? "" : ` ${s.percent}%`}`);
    else if (s.kind === "cancelled") p.countStatus.error("Counting cancelled.", again);
    else if (s.kind === "failed") p.countStatus.error(`Could not count the voxels: ${s.message}`, again);
    else if (s.kind === "unreadable") p.countStatus.error("Volumes, and going to a region, need an OME-Zarr, N5, NIfTI, MGH or precomputed label image.");
    else p.countStatus.clear();
    p.large.hidden = s.kind !== "large";
    if (s.kind === "large") p.largeText.textContent = `No volumes yet: the smallest level of this image has ${millions(s.voxels)} voxels.`;
    const c = this.counted;
    const finest = c?.sizes && voxelsOf(c.sizes[0]);
    p.grid.textContent = c ? `Measured at level ${c.level}${c.level === 0 ? ", the finest" : ", not the finest"}: ${c.size.join(" × ")} voxels${this.unit.name === "voxels" ? "" : ` of ${physicalText(Math.cbrt(c.voxelVolume))}`}. ${incomplete(c.unread)}`.trimEnd() : "";
    p.saveCsv.disabled = c === undefined || this.totals === undefined;
    p.cancelCount.hidden = s.kind !== "counting" && s.kind !== "refining";
    p.fullCount.hidden = c === undefined || c.level === 0;
    p.fullCount.disabled = s.kind === "refining" || s.kind === "counting";
    if (finest !== undefined && c !== undefined) p.fullCount.title = `Reads all ${millions(finest)} voxels of level 0${c.seconds ? `: about ${durationText((c.seconds * finest) / voxelsOf(c.size))} at the speed of the last count` : ""}`;
  }
}

const badgeText = (fits: readonly Fit[]) =>
  fits.length === 0 ? "none fits" : fits.length > 1 ? `${fits.length} tables ${fits[0].clear ? "fit" : "may fit"}` : fits[0].clear ? "1 table fits" : "1 table may fit";

/** What was found, in a sentence or two. */
function findingText({ fits, values, run, nearest }: Match): string {
  const n = values.toLocaleString();
  if (values < FEWEST_VALUES) return values === 0 ? "No labels were seen in this image." : `This image has ${values === 1 ? "one value" : `${n} values`}: a mask or a few objects, not an atlas.`;
  if (fits.length === 0) return `None of the tables that come with the app fits the ${n} values in this image${nearest ? ` (the nearest, ${nearest.title}, has ${nearest.matched.toLocaleString()} of them)` : ""}. They are listed below by number.`;
  if (fits.length > 1) return `${fits.length} tables fit, and the image can’t tell which it was made with. Point at a region you know in a view to compare the names they give it.`;
  if (fits[0].clear) return "The values in this image fit one table:";
  return `One table has these values, but ${run ? `any list numbered 1 to ${n} would` : "others could too"}. Point at a region you know in a view to check its name before using it.`;
}

/** Why a table is offered. */
function evidenceText(f: Fit): string {
  const n = f.values.toLocaleString();
  const has = f.matched === f.values ? `Has all ${n} values in the image` : `Has ${f.matched.toLocaleString()} of the ${n} values in the image (${(100 * f.voxels).toFixed(0)}% of its labelled voxels)`;
  const sides = f.sides === undefined ? "" : `; ${f.sides.apart} of ${f.sides.of} left and right names are on their own side`;
  const rest = !f.clear && f.used < f.entries ? `; ${(f.entries - f.used).toLocaleString()} more of its regions are not in the image` : "";
  const same = f.same.length > 0 ? ` ${f.same.join(" and ")} would give the same names.` : "";
  return `${has}${sides}${rest}.${same}`;
}

const durationText = (seconds: number) => (seconds < 90 ? `${Math.max(1, Math.round(seconds))} s` : seconds < 5400 ? `${Math.round(seconds / 60)} min` : `${Math.round(seconds / 3600)} hours`);

export const plugin: PluginModule = {
  activate(ctx: PlatformContext) {
    const style = document.createElement("style");
    style.textContent = STYLE;
    document.head.append(style);
    ctx.subscriptions.push(() => style.remove());
    const atlas = new AtlasPanel(ctx);
    ctx.ui.panel(ATLAS_PANEL, (host) => atlas.render(host));
  },
};

/**
 * Whether an image layer is likely a label image: its name or source says labels, a segmentation or a
 * parcellation (labels, seg, dseg, aseg, aparc, parc, atlas, synthseg, supersynth).
 */
export function looksLikeLabels(name: string, sources: readonly string[]): boolean {
  const text = [name, ...sources.map((s) => s.replace(/\/+$/, "").split("/").pop() ?? s)].join(" ").toLowerCase();
  return /(^|[^a-z])(labels?|seg|dseg|aseg|aparc|parc\w*|atlas|synthseg|supersynth\w*|segmentation)([^a-z]|$)/.test(text);
}
