/**
 * The OME Collections plugin: a tab per collection (a scene of the plugin's
 * own kind) whose viewer shows only its images, each placed by its
 * transforms in the space (coordinate system) chosen, label images as
 * segmentations.  This file is what a tab does: reading a collection,
 * making one of the scene's images, placing the members' layers, changing
 * the document, and saying how each member is.  The panel is ./panel.ts,
 * the Add collection sheet ./sheet.ts, the model ./collection.ts.
 */
import type { PlatformContext, PluginModule } from "@ngplatform/sdk";
import { downloadBlob, safeFileName } from "@ngplatform/sdk/dom";
import { gcsReadable } from "@ngplatform/sdk/sources";
import { framing } from "../scale-navigator/hierarchy.js";
import {
  axesOf,
  chainInto,
  type CollectionNode,
  collectionFromScene,
  displayRangeOf,
  type Edit,
  editCollection,
  endUnits,
  fieldWarp,
  firstLevel,
  graph,
  IDENTITY,
  imageUnit,
  invert,
  isCollection,
  isLabelImage,
  keysOf,
  linkMatrix,
  type Mat4,
  members,
  multiply,
  omeroWindow,
  parentGroups,
  placeInto,
  readCollection,
  refTo,
  sceneSystems,
  stepsMatrix,
  toNumbers,
  transformJson,
  transformSteps,
  unappliedKinds,
  unitOf,
  withFullAddresses,
  zarrGroupUrl,
} from "./collection.js";
import example from "./examples/srb_gallery.json";
import { ADD_COLLECTION, COLLECTION_KIND, COLLECTIONS_PANEL } from "./manifest.js";
import { renderPanel, STYLE } from "./panel.js";
import { Pictures } from "./pictures.js";
import { homeOf, matrixFor, placementIn, samePlace } from "./placing.js";
import { showAddSheet } from "./sheet.js";
import { type Box, boxOf, extentOf, middleOf, moveWords, relations, sizeText, type Vec3, voxelOf } from "./words.js";

export const EXAMPLE_URL = "https://alleninstitute.github.io/ngplatform/collections/srb_gallery.json";

/** How long a read of a collection or an image's metadata may take before it is given up (ms). */
export const READ_TIMEOUT = 15_000;

/**
 * The JSON at `url`: undefined when it is not there (or not JSON); an
 * error, said plainly, when it fails or takes longer than READ_TIMEOUT.
 */
async function readJson(url: string, missing: "undefined" | "throw" = "undefined"): Promise<unknown> {
  try {
    const response = await fetch(gcsReadable(url), { signal: AbortSignal.timeout(READ_TIMEOUT) });
    if (!response.ok) {
      if (missing === "throw") throw new Error(`${response.status} ${response.statusText}`.trim());
      return undefined;
    }
    return missing === "throw" ? await response.json() : await response.json().catch(() => undefined);
  } catch (e) {
    const name = (e as Error)?.name;
    if (name === "TimeoutError" || name === "AbortError") throw new Error(`no answer in ${READ_TIMEOUT / 1000} s`);
    // What a browser says when nothing answered, or the server does not let pages read from it ("Failed to fetch").
    if (e instanceof TypeError) throw new Error("it could not be reached, or does not let web pages read it");
    throw e;
  }
}

/** The URL a document read from `url` resolves its paths against (the page's, for one made here). */
const baseOf = (url: string | undefined): string => (url === undefined || url === "" ? location.href : /\.json$/i.test(url) ? url : `${url.replace(/\/$/, "")}/zarr.json`);

/** How many images' metadata is kept (the oldest let go first); a collection opened lets go of the rest. */
export const GROUPS_KEPT = 256;

/** An image's metadata: its group's zarr.json (or .zattrs), read once per image while kept. */
const groups = new Map<string, Promise<unknown>>();
/** The Zarr version an image's metadata was found in (3: zarr.json, 2: .zattrs), once read. */
const versions = new Map<string, 2 | 3>();
/** Why an image's metadata could not be read, once that is known. */
const unread = new Map<string, string>();
function groupOf(url: string): Promise<unknown> {
  let group = groups.get(url);
  if (group === undefined) {
    let failure = "there is no OME-Zarr image at its address";
    const json = (key: string) => readJson(`${url}/${key}`).catch((e: Error) => void (failure = e.message));
    group = (async () => {
      const v3 = await json("zarr.json");
      if (v3 !== undefined) versions.set(url, 3);
      const v2 = v3 === undefined ? await json(".zattrs") : undefined;
      if (v2 !== undefined) versions.set(url, 2);
      if (v3 === undefined && v2 === undefined) unread.set(url, failure);
      return v3 ?? v2;
    })();
    groups.set(url, group);
    for (const old of groups.keys()) {
      if (groups.size <= GROUPS_KEPT) break;
      letGo(old);
    }
  }
  return group;
}

/** Forgets an image's metadata, so it is read again. */
function letGo(url: string): void {
  groups.delete(url);
  versions.delete(url);
  unread.delete(url);
}

/** An array's metadata in an image (a level's zarr.json, or .zarray). */
async function arrayOf(url: string, level: string | undefined): Promise<unknown> {
  const json = (key: string) => readJson(`${url}/${key}`).catch(() => undefined);
  return level === undefined ? undefined : ((await json(`${level}/zarr.json`)) ?? (await json(`${level}/.zarray`)));
}

/** How many images' metadata is kept now (for tests). */
export const groupsKept = (): number => groups.size;

/** How many members are placed at once. */
export const PLACED_AT_ONCE = 4;
/**
 * How long a member waits for the one before it to be added (ms), so the
 * layers keep the collection's order; after that, a member whose metadata
 * is slow no longer holds the others back, and is added when it comes.
 */
export const ORDER_WAIT = 2000;
/** How long after a collection is opened, or shown in another space, the views may still be fitted to its images (ms). */
const FIT_WITHIN = 5000;

/** Runs `run` on each item, at most `limit` at once, in their order. */
async function eachAtOnce<T>(items: T[], limit: number, run: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await run(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** The contrast range an image (a Zarr group's URL) is shown with by default (`displayRangeOf`). */
async function displayRange(url: string): Promise<[number, number] | undefined> {
  const group = await groupOf(url);
  return displayRangeOf(group, await arrayOf(url, firstLevel(group)));
}

/** The metadata of an image's coarsest level's array. */
async function coarsestOf(url: string): Promise<unknown> {
  const group = (await groupOf(url)) as any;
  const path = (group?.attributes?.ome ?? group?.ome ?? group?.attributes ?? group)?.multiscales?.[0]?.datasets?.at(-1)?.path;
  return arrayOf(url, typeof path === "string" ? path : undefined);
}

/**
 * What the plugin keeps per scene (a collection's tab): where the collection
 * was read from, the document as built here (once made or edited here), and
 * the system it is viewed in.
 */
export interface Saved {
  url?: string;
  doc?: unknown;
  system?: string;
}

/** Something said beside a member that is not as it should be, and what may mend it. */
export interface Problem {
  text: string;
  /** It failed (rather than waits for the person). */
  failed?: boolean;
  actions: { label: string; run: () => void }[];
}

/** An image of the scene, as a collection of it would hold it. */
export interface SceneImage {
  name: string;
  url: string;
  labels: boolean;
  /** Its size and its voxels', in words; "" until known. */
  size: string;
  /** Where it lies: how it is moved from where its file puts it, in words, and its box among the others'. */
  lies: string;
  /** It is on this computer: its address holds only for this visit. */
  local: boolean;
}

/** A member as the panel shows it. */
export interface MemberInfo {
  /** The key the document knows it by, and whether it is the top collection's own (which can be removed here). */
  id: string;
  own: boolean;
  /** Its layer, named after it, and the ids and names a transform may give it. */
  layer: string;
  keys: string[];
  name: string;
  url: string;
  labels: boolean;
  warped: boolean;
  /** Whether its layer shows, or undefined when it has none that can be. */
  visible: boolean | undefined;
  size: string;
  /** Where it lies in the space shown, in words: how it is moved from where its file puts it, and its box among the others'. */
  lies: string;
  problem?: Problem;
}

/** A row of the panel's list: an image, or a collection (or something else) in the tree, `depth` collections down. */
export interface TreeRow {
  depth: number;
  member?: MemberInfo;
  name: string;
  type: string;
  id: string;
  own: boolean;
  /** Where it is, for a collection in a file of its own. */
  url?: string;
}

/** A transform as the panel shows it: from an image's side when it joins one. */
export interface LinkInfo {
  key: string;
  input: string;
  output: string;
  raw: any;
  /** Its place among the top collection's own transforms (which can be changed here), or -1; and the collection it is in. */
  index: number;
  node: string;
  /** The image it places. */
  member?: CollectionNode;
  /** Written from the space to the image: `matrix` is its inverse. */
  reversed: boolean;
  from: string;
  to: string;
  /** What it does to the image (or to places of the first space), mm; undefined when it is not made of moves, turns and scales alone. */
  matrix?: Mat4;
  /** The image's middle as its own file puts it, mm: what it is said to be moved and turned about. */
  centre?: Vec3;
  /** The image is less than a millimetre across: its moves are set in micrometres. */
  small: boolean;
  words: string[];
}

/** Why a member is not shown in a space, and which way out there is. */
interface Hidden {
  why: string;
  /** Its file (or its field) could not be read: asking again may help. */
  failed?: boolean;
  /** Nothing joins it to the space: it can be. */
  loose?: boolean;
}

/** Why a member is hidden in a space: the transforms on its way that cannot be applied, or that nothing joins it to the space. */
function hiddenWhy(root: CollectionNode, node: CollectionNode, space: string): Hidden {
  const kinds = unappliedKinds(root, node);
  return kinds.length
    ? { why: `Not shown: its link is of a kind not applied here (${kinds.join(", ")}).` }
    : { why: `Not shown: nothing joins it to ${space}.`, loose: true };
}

const FIELD_LABELS: Hidden = { why: "Not shown: a label image is not warped through a displacement field." };

/** What is said of an image nothing moves. */
export const AT_HOME = "where its file puts it";

const inMm = (m: Mat4, unit: number): Mat4 => m.map((v, i) => (i % 4 === 3 && i < 12 ? v * unit : v));
const isIdentity = (m: Mat4): boolean => m.every((v, i) => Math.abs(v - IDENTITY[i]) < 1e-9);

export class Collections {
  /** The collection the active tab shows, its document (as read, or as built here) and where it was read from ("" when made here). */
  root: CollectionNode | undefined;
  doc: unknown;
  documentUrl = "";
  /** What `root` was read for (the tab's saved state), so it is read again only when that changes. */
  private loadedKey = "";
  error = "";
  busy = false;
  /** Bumped by each open, edit or choice of space: work for an older one stops at its next step. */
  private generation = 0;
  /** The address typed in the Add sheet (kept while it is drawn again). */
  typed = "";
  readonly pictures: Pictures;
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private layersSeen: number | undefined;
  /** Collections found above the workspace's images: group URL to its name (null: none there). */
  private found = new Map<string, string | null>();
  private looking = new Set<string>();
  /** Members shown warped through a displacement field in the space viewed; members not shown, by layer, with why. */
  private warped = new Set<string>();
  private hidden = new Map<string, Hidden>();
  /** How often each image that could not be read has been asked for again. */
  private readonly tries = new Map<string, number>();
  /** Members being placed now, by layer: a later placing of one takes over from the one before. */
  private placing = new Map<string, object>();
  /** Images a tab was left with, by its scene, before they were placed: placed when the person is back. */
  private readonly unfinished = new Map<string, Set<string>>();
  /** The views are to be fitted to what is shown once it is placed: for which open, and until when (ms), after which the person may have moved them. */
  private fit: { generation: number; until: number; always: boolean } | undefined;
  /** Members' layers, where two of a tree have one name. */
  private layerNames = new Map<CollectionNode, string>();
  /** Where the members lie among each other, in words, for the boxes they were worked out for. */
  private lie: { key: string; words: string[] } = { key: "", words: [] };

  constructor(readonly ctx: PlatformContext) {
    this.pictures = new Pictures(coarsestOf, () => this.later());
    ctx.subscriptions.push(
      ctx.workspace.onChanged(() => {
        void this.follow();
        void this.discover();
        this.changed();
      }),
      ctx.state.onChanged(() => void this.follow()),
      // Layers load, are moved, shown and hidden.
      ctx.viewer.onLayersChanged(() => this.later()),
      ctx.viewer.onStateChanged(() => {
        // Not for each move of the view.
        const now = ctx.viewer.layersGeneration?.();
        if (now === undefined || now !== this.layersSeen) this.later();
        this.layersSeen = now;
      }),
      () => {
        ++this.generation;
        clearTimeout(this.timer);
        this.pictures.dispose();
      },
    );
    void this.follow();
    void this.discover();
  }

  /** Calls `run` whenever what the panel or the sheet shows may have changed, until the function returned is called. */
  onChanged(run: () => void): () => void {
    this.listeners.add(run);
    return () => void this.listeners.delete(run);
  }

  private changed(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const run of [...this.listeners]) run();
  }

  /** `changed`, once for a run of the viewer's changes. */
  private later(): void {
    if (this.listeners.size > 0) this.timer ??= setTimeout(() => this.changed(), 150);
  }

  /** What follows until the person next acts belongs to the undo step just made. */
  private beQuiet(): void {
    this.ctx.viewer.patchState(() => {}, { quiet: true });
  }

  inCollectionScene(): boolean {
    return this.activeScene()?.kind === COLLECTION_KIND;
  }

  activeScene() {
    return this.ctx.workspace.scenes().find((s) => s.active);
  }

  private saved(): Saved {
    return this.ctx.state.get<Saved>() ?? {};
  }

  /** The space the images are shown in. */
  shownIn() {
    const id = this.saved().system;
    return this.root && sceneSystems(this.root).find((s) => s.id === id);
  }

  private keyOf(saved: Saved): string {
    return `${this.activeScene()?.id}|${saved.url ?? ""}|${saved.system ?? ""}|${saved.doc === undefined ? "" : JSON.stringify(saved.doc)}`;
  }

  /** The collection shown from now on. */
  private setRoot(root: CollectionNode | undefined, doc?: unknown, url = ""): void {
    this.root = root;
    this.doc = doc;
    this.documentUrl = url;
    this.layerNames.clear();
    const taken = new Set<string>();
    for (const { node, trail } of root ? members(root) : []) {
      let name = node.name;
      // Names are unique in a collection, not in those it holds.
      if (taken.has(name)) name = trail;
      for (let n = 2; taken.has(name); ++n) name = `${trail} ${n}`;
      taken.add(name);
      this.layerNames.set(node, name);
    }
  }

  layerOf(node: CollectionNode): string {
    return this.layerNames.get(node) ?? node.name;
  }

  /**
   * In a collection's tab, the collection it shows, read again after a
   * reload, a switch of tab or an undo (the layers are the scene's already:
   * only which members are warped or not shown is worked out again).
   */
  async follow(): Promise<void> {
    if (!this.inCollectionScene() || this.busy) return;
    const saved = this.saved();
    const key = this.keyOf(saved);
    if (key === this.loadedKey) return this.finish();
    this.loadedKey = key;
    // What was being placed is another tab's, or from before an undo.
    ++this.generation;
    this.error = "";
    if (saved.doc !== undefined) this.setRoot(this.readOrSay(saved.doc, saved.url), saved.doc, saved.url);
    else if (saved.url !== undefined) {
      const doc = await this.fetchDocument(saved.url);
      // Another tab, or another collection, while it was read: that one's turn.
      if (this.keyOf(this.saved()) !== key) {
        this.loadedKey = "";
        return void this.follow();
      }
      this.setRoot(doc === undefined ? undefined : this.readOrSay(doc, saved.url), doc, saved.url);
    } else this.setRoot(undefined);
    this.mark(saved.system);
    this.changed();
    this.finish();
  }

  /** Places the images this tab was left with before they were. */
  private finish(): void {
    const id = this.activeScene()?.id ?? "";
    const left = this.unfinished.get(id);
    if (left === undefined || this.root === undefined) return;
    this.unfinished.delete(id);
    void this.place(this.saved().system, ++this.generation, left);
  }

  /** Reads the tab's collection again, after it could not be. */
  retry(): void {
    this.loadedKey = "";
    void this.follow();
  }

  /** Which members are warped through a field, and which not shown, in `system` (as `place` finds them, without placing). */
  private mark(system: string | undefined): void {
    this.warped.clear();
    this.hidden.clear();
    const root = this.root;
    const space = this.shownIn();
    if (root === undefined || system === undefined || space === undefined) return;
    for (const { node } of members(root)) {
      if (node.location === undefined || placeInto(root, node, system) !== undefined) continue;
      const layer = this.layerOf(node);
      const steps = chainInto(root, node, system);
      if (steps !== undefined && stepsMatrix(steps) !== undefined) continue;
      if (steps && fieldWarp(steps, 1)) {
        if (this.ctx.viewer.layerSpec(layer)?.type === "segmentation") this.hidden.set(layer, FIELD_LABELS);
        else this.warped.add(layer);
      } else this.hidden.set(layer, hiddenWhy(root, node, space.name ?? space.id));
    }
  }

  /** The collection document at `url` (a .json file, or a Zarr group's zarr.json); undefined, with the error said, when it cannot be read. */
  private async fetchDocument(url: string): Promise<unknown> {
    if (url === EXAMPLE_URL) return example;
    this.busy = true;
    this.error = "";
    this.changed();
    try {
      return await readJson(baseOf(url), "throw");
    } catch (e) {
      this.error = `Could not read the collection at ${url}: ${(e as Error).message}`;
      return undefined;
    } finally {
      this.busy = false;
      this.changed();
    }
  }

  private readOrSay(doc: unknown, url: string | undefined): CollectionNode | undefined {
    try {
      return readCollection(doc, baseOf(url));
    } catch (e) {
      this.error = `Could not read the collection: ${(e as Error).message}`;
      return undefined;
    }
  }

  /** The workspace's datasets' sources, as text. */
  private sources(): string[] {
    return this.ctx.workspace.datasets().map((d) => (typeof d.source === "string" ? d.source : typeof (d.source as { url?: unknown })?.url === "string" ? (d.source as { url: string }).url : ""));
  }

  /**
   * Looks for collections above the workspace's images: a parent Zarr
   * group whose metadata is an OME collection.  Each group is asked once;
   * one that does not answer in time is said in the log.
   */
  async discover(): Promise<void> {
    const sources = this.sources().filter((s) => /^(zarr3?|zarr2|ome-zarr):\/\/|\.zarr\/?$/.test(s));
    for (const source of sources) {
      for (const group of parentGroups(source)) {
        if (this.found.has(group) || this.looking.has(group)) continue;
        this.looking.add(group);
        try {
          const doc = await readJson(`${group}/zarr.json`);
          this.found.set(group, doc !== undefined && isCollection(doc) ? readCollection(doc, `${group}/zarr.json`).name : null);
        } catch (e) {
          this.found.set(group, null);
          this.ctx.log.error(`Looking for a collection at ${group}: ${(e as Error).message}.`);
        } finally {
          this.looking.delete(group);
        }
        if (this.found.get(group)) this.changed();
      }
    }
  }

  /** The collections found for the workspace's images. */
  foundHere(): { url: string; name: string }[] {
    const groups = new Set(this.sources().flatMap((s) => parentGroups(s)));
    return [...this.found].filter(([g, name]) => name && groups.has(g)).map(([url, name]) => ({ url, name: name! }));
  }

  // ------------------------------------------------------------- opening

  /**
   * Opens the collection at `url` in a tab of its own; whether it could be
   * read.  `wait`: also wait for its members to be placed (the Add
   * collection sheet closes once it is read, the members follow).
   */
  async openUrl(url: string, wait = true): Promise<boolean> {
    if (url === "") {
      this.error = "Enter a collection's address (its .json file or Zarr group), or choose the example.";
      this.changed();
      return false;
    }
    const doc = await this.fetchDocument(url);
    if (doc !== undefined) return this.openDocument(doc, url, wait);
    // The tab may have been switched while it was read.
    void this.follow();
    return false;
  }

  /** Opens a collection's .json file from this computer. */
  async openFile(file: File): Promise<boolean> {
    try {
      return await this.openDocument(JSON.parse(await file.text()), undefined, false);
    } catch (e) {
      this.error = `${file.name} is not a collection: ${(e as Error).message}`;
      return false;
    }
  }

  /**
   * Opens a collection document in a new tab (a scene of the plugin's kind,
   * named after it) showing its images in its first space.  `url`: where it
   * was read from (its paths are relative to it); none for one made here,
   * which the tab keeps whole.  `scene`: the state of the scene it was made
   * from, whose view and whose layers' looks the tab starts with.
   */
  async openDocument(doc: unknown, url?: string, wait = true, scene?: Record<string, unknown>): Promise<boolean> {
    const root = this.readOrSay(doc, url);
    if (root === undefined) {
      this.changed();
      return false;
    }
    this.error = "";
    // Images of the collections opened before are let go of.
    for (const old of [...groups.keys()]) letGo(old);
    this.ctx.workspace.newScene({ name: root.name, kind: COLLECTION_KIND });
    const generation = ++this.generation;
    this.beQuiet();
    const system = sceneSystems(root)[0]?.id;
    const saved: Saved = url === undefined ? { doc, system } : { url, system };
    this.setRoot(root, doc, url);
    this.loadedKey = this.keyOf(saved);
    this.ctx.state.set<Saved>(saved);
    if (scene !== undefined) {
      this.ctx.viewer.patchState(
        (ng) => {
          for (const key of Object.keys(ng)) delete ng[key];
          Object.assign(ng, structuredClone(scene));
        },
        { quiet: true },
      );
    }
    this.mark(system);
    this.changed();
    if (scene === undefined) this.fit = { generation, until: performance.now() + FIT_WITHIN, always: true };
    const placing = this.place(system, generation);
    if (wait) await placing;
    else
      placing.catch((e) => {
        this.error = `Could not place the collection's images: ${(e as Error).message}`;
        this.changed();
      });
    return true;
  }

  /** Whether work begun for `generation` may go on: nothing newer was asked for, and a collection's tab is still the scene shown. */
  private current(generation: number): boolean {
    return generation === this.generation && this.inCollectionScene();
  }

  /** Whether a member is a label image: by its node, its place in a `labels` group, or its image's metadata. */
  private async isLabel(node: CollectionNode): Promise<boolean> {
    const url = node.location?.url ?? "";
    return node.label === true || isLabelImage(undefined, url) || isLabelImage(await groupOf(url));
  }

  // ------------------------------------------------------------- placing

  /**
   * An image's address as given to the viewer.  Neuroglancer keeps for the
   * visit that a file was not there; asked for again, the address has a "./"
   * more for each time, which is the same address to a server and another
   * to it.
   */
  private askedAnew(url: string): string {
    return url.replace(/[^/]*$/, (name) => "./".repeat(this.tries.get(url) ?? 0) + name);
  }

  /** The image a layer shows: its source's address. */
  private sourceOf(layer: string): string | undefined {
    const source = this.ctx.viewer.layerSpec(layer)?.source as unknown;
    const first = Array.isArray(source) ? source[0] : source;
    return typeof first === "string" ? first : (first as { url?: string } | undefined)?.url;
  }

  /**
   * A member's layer showing `source` (named after the member): the one
   * there, when it shows that already, else a new one of `kind`; whether it
   * is new.  A warped layer (`warpedFrom`: the member's image) is computed
   * as float32, whose default range would show it white: it keeps the look
   * the layer had, or takes the image's own range.
   */
  private async setSource(layer: string, source: string, kind: "image" | "segmentation", warpedFrom?: string): Promise<boolean> {
    const spec = this.ctx.viewer.layerSpec(layer) as { shader?: unknown; shaderControls?: { normalized?: unknown } } | undefined;
    const now = this.sourceOf(layer);
    // The same image, whichever way its address is written.
    if (spec !== undefined && (now === source || (warpedFrom === undefined && zarrGroupUrl(now) !== undefined && zarrGroupUrl(now) === zarrGroupUrl(source)))) return false;
    this.beQuiet();
    if (spec !== undefined) this.ctx.workspace.removeLayer(layer);
    const id = this.ctx.workspace.addDataset({ source, name: warpedFrom === undefined ? layer : `${layer} (warped)`, kind });
    const added = this.ctx.workspace.sceneDatasets().find((d) => d.id === id)?.layers.at(-1)?.name;
    // Members sharing an image are views of one dataset: name each layer after its member.
    if (added !== undefined && added !== layer) this.ctx.workspace.renameLayer(added, layer);
    if (warpedFrom === undefined) return true;
    const kept = spec?.shaderControls?.normalized !== undefined ? spec.shaderControls : undefined;
    const range = kept === undefined ? ((await this.pictures.of(warpedFrom)).range ?? (await displayRange(warpedFrom))) : undefined;
    if (kept === undefined && range === undefined && typeof spec?.shader !== "string") return true;
    this.ctx.viewer.patchState(
      (ng) => {
        const l = ((ng as { layers?: Record<string, unknown>[] }).layers ?? []).find((x) => x.name === layer);
        if (l === undefined) return;
        if (typeof spec?.shader === "string") l.shader = spec.shader;
        if (kept !== undefined) l.shaderControls = structuredClone(kept);
        else if (range !== undefined) l.shaderControls = { ...((l.shaderControls as object) ?? {}), normalized: { range } };
      },
      { quiet: true },
    );
    return true;
  }

  /** A new image layer's contrast: what its metadata asks for (Neuroglancer applies that), else the range its values mostly lie in. */
  private async setContrast(layer: string, url: string, generation: number): Promise<void> {
    if (omeroWindow(await groupOf(url)) !== undefined) return;
    const { range } = await this.pictures.of(url);
    if (range === undefined || !this.current(generation)) return;
    const spec = this.ctx.viewer.layerSpec(layer);
    // Not one the person has set meanwhile.
    if (spec?.type !== "image" || spec.shaderControls !== undefined || spec.shader !== undefined) return;
    this.ctx.viewer.setImageLook?.(layer, { controls: { normalized: { range } } }, { quiet: true });
  }

  /**
   * Places each member's layer in `system` (or those of `only`), by the
   * chain of transforms to it: affine chains as the layer's transform; a
   * chain through a displacement field as a layer computed as it is viewed
   * (the member resampled back through the chain), placed by the chain's
   * affines; a member with no chain is hidden (its layer there, not shown),
   * with why.  Label images are segmentation layers, and are not warped.
   * A collection that names no space (`system` undefined) has each image
   * where its own file puts it.
   */
  private async place(system: string | undefined, generation: number, only?: ReadonlySet<string>): Promise<void> {
    const root = this.root;
    if (root === undefined || !this.current(generation)) return;
    const placed = members(root)
      .map((m) => m.node)
      .filter((n) => n.location !== undefined && (only === undefined || only.has(this.layerOf(n))));
    // Layers this plugin hid show again once they can be placed; those the person hid stay hidden.
    const unseen = new Set(this.hidden.keys());
    const scene = this.activeScene()?.id;
    const left = new Set(placed.map((n) => this.layerOf(n)));
    const tokens = placed.map(() => ({}));
    placed.forEach((n, i) => {
      this.warped.delete(this.layerOf(n));
      this.hidden.delete(this.layerOf(n));
      this.placing.set(this.layerOf(n), tokens[i]);
    });
    // Members are placed a few at once.  Each waits for the one before it to
    // be added, so the layers keep the collection's order, but only for a
    // while: one whose metadata is slow is then passed by.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((resolve) => (timer = setTimeout(resolve, ORDER_WAIT)));
    const added = placed.map(() => {
      let done!: () => void;
      const promise = new Promise<void>((resolve) => (done = resolve));
      return { promise, done };
    });
    try {
      await eachAtOnce(placed, PLACED_AT_ONCE, async (node, i) => {
        const turn = () => (i === 0 ? Promise.resolve() : Promise.race([added[i - 1].promise, waited]));
        const layer = this.layerOf(node);
        const still = () => this.current(generation) && this.placing.get(layer) === tokens[i];
        try {
          await this.placeMember(root, node, system, generation, still, unseen, turn, added[i].done);
          if (still()) left.delete(layer);
        } catch (e) {
          if (!still()) return;
          this.hidden.set(layer, { why: `Not shown: ${(e as Error).message}`, failed: true });
          this.ctx.log.error(`Could not show ${node.name}: ${(e as Error).message}`);
        } finally {
          added[i].done();
          if (this.placing.get(layer) === tokens[i]) this.placing.delete(layer);
          this.fitOnce();
        }
      });
    } finally {
      clearTimeout(timer);
    }
    if (this.current(generation)) this.changed();
    else if (left.size > 0 && scene !== undefined && this.activeScene()?.id !== scene) this.unfinished.set(scene, new Set([...(this.unfinished.get(scene) ?? []), ...left]));
  }

  /**
   * Places one member's layer in `system` (see `place`), while `still`
   * says so: `turn` settles when its layer may be added, and `addedNow` is
   * called once it is.
   */
  private async placeMember(root: CollectionNode, node: CollectionNode, system: string | undefined, generation: number, still: () => boolean, unseen: ReadonlySet<string>, turn: () => Promise<void>, addedNow: () => void): Promise<void> {
    const layer = this.layerOf(node);
    const { url } = node.location!;
    const space = sceneSystems(root).find((s) => s.id === system);
    const unit = unitOf(space).mm;
    const kind = (await this.isLabel(node)) ? "segmentation" : "image";
    // Named by the Zarr version its metadata (read already) was found in: Neuroglancer then looks for no other's.
    await groupOf(url);
    const version = versions.get(url);
    const plain = `${version === undefined ? "zarr" : `zarr${version}`}://${this.askedAnew(url)}/`;
    if (!still()) return;
    let placement = system === undefined ? IDENTITY : placeInto(root, node, system);
    let source = plain;
    let warped = false;
    let hidden: Hidden | undefined;
    if (placement === undefined && system !== undefined) {
      const steps = chainInto(root, node, system);
      placement = steps && stepsMatrix(steps);
      const shown = placement === undefined && steps !== undefined ? fieldWarp(steps, unit) : undefined;
      if (shown !== undefined && kind === "segmentation") hidden = FIELD_LABELS;
      else if (shown !== undefined) {
        placement = shown.placement;
        try {
          source = await this.ctx.workspace.computed.url({ source: plain, chunk: [64, 64, 64], warp: shown.warp });
          warped = true;
        } catch (e) {
          hidden = { why: `Not shown: it could not be warped: ${(e as Error).message}`, failed: true };
          this.ctx.log.error(`Could not warp ${layer}: ${(e as Error).message}`);
          placement = undefined;
        }
        if (!still()) return;
      }
      if (placement === undefined) hidden ??= hiddenWhy(root, node, space?.name ?? system);
    }
    await turn();
    if (!still()) return;
    if (warped) this.warped.add(layer);
    let fresh = false;
    if (hidden !== undefined) {
      this.hidden.set(layer, hidden);
      // There to be seen in the layer list, not shown.
      if (this.ctx.viewer.layerSpec(layer) === undefined) fresh = await this.setSource(layer, plain, kind);
    } else fresh = await this.setSource(layer, source, kind, warped ? url : undefined);
    addedNow();
    if (!still()) return;
    if (placement === undefined) this.setVisible(layer, false);
    else {
      if (fresh || unseen.has(layer)) this.setVisible(layer, true);
      if (fresh && !warped && kind === "image") void this.setContrast(layer, url, generation);
      // What cannot be read is said at once; Neuroglancer may know a way to it yet.
      const reason = unread.get(url);
      if (reason !== undefined) {
        this.hidden.set(layer, { why: `Its image could not be read: ${reason}.`, failed: true });
        this.later();
      }
      const problem = await this.setPlacement(layer, inMm(placement, unit), still);
      if (!still()) return;
      if (problem === undefined) this.hidden.delete(layer);
      else {
        // Not placed: hidden rather than shown in the wrong place.
        this.hidden.set(layer, reason === undefined ? problem : { ...problem, why: `Its image could not be read: ${reason}.` });
        this.setVisible(layer, false);
      }
    }
    this.later();
  }

  private setVisible(layer: string, visible: boolean): void {
    const spec = this.ctx.viewer.layerSpec(layer);
    if (spec === undefined || (spec.visible !== false) === visible) return;
    this.ctx.viewer.patchState(
      (ng) => {
        const spec = ((ng as { layers?: Record<string, unknown>[] }).layers ?? []).find((l) => l.name === layer);
        if (spec !== undefined) spec.visible = visible;
      },
      { quiet: true },
    );
  }

  /** Puts a layer at `placement` (mm) after what its own file says, once Neuroglancer has read that; why not, when it cannot be. */
  private async setPlacement(layer: string, placement: Mat4, still: () => boolean): Promise<Hidden | undefined> {
    for (let i = 0; i < 100 && still(); ++i) {
      const t = this.ctx.viewer.layerTransform(layer);
      if (t !== undefined) {
        const m = matrixFor(t, placement);
        if (typeof m === "string") {
          this.ctx.log.error(`${layer} is not placed: ${m}.`);
          return { why: `Not shown: it cannot be placed, as ${m}.` };
        }
        if (samePlace(t, m, t.matrix)) return undefined;
        this.beQuiet();
        this.ctx.viewer.setLayerTransform(layer, m);
        return undefined;
      }
      const error = this.ctx.viewer.layers().find((l) => l.name === layer)?.error;
      if (error !== undefined) return { why: `Its image could not be read: ${error.split("\n")[0]}`, failed: true };
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return still() ? { why: "Its image could not be read: no answer in 20 s.", failed: true } : undefined;
  }

  /** Shows the images in another space of the collection's. */
  async choose(system: string): Promise<void> {
    if (system === this.saved().system) return;
    const generation = ++this.generation;
    const saved = { ...this.saved(), system };
    this.loadedKey = this.keyOf(saved);
    this.ctx.state.set<Saved>(saved);
    this.beQuiet();
    this.changed();
    // The images may lie far from where they were: the views follow only when they would be left empty.
    this.fit = { generation, until: performance.now() + FIT_WITHIN, always: false };
    await this.place(system, generation);
  }

  /** Puts a member's layer back where the collection has it, after it was moved in the views. */
  async putBack(layer: string): Promise<void> {
    await this.place(this.saved().system, this.generation, new Set([layer]));
  }

  /** A member's image read, and placed, again (its file may answer now; its layer may have been taken out). */
  async again(node: CollectionNode): Promise<void> {
    const layer = this.layerOf(node);
    const url = node.location?.url;
    if (url === undefined) return;
    if (this.hidden.get(layer)?.failed || this.ctx.viewer.layers().find((l) => l.name === layer)?.error !== undefined) this.tries.set(url, (this.tries.get(url) ?? 0) + 1);
    letGo(url);
    this.pictures.forget(url);
    if (this.ctx.viewer.layerSpec(layer) !== undefined) {
      this.beQuiet();
      this.ctx.workspace.removeLayer(layer);
    }
    await this.place(this.saved().system, this.generation, new Set([layer]));
  }

  // ------------------------------------------------------------- the views

  /** Fits the views once, as soon as every image that can be read is placed (see `fit`). */
  private fitOnce(): void {
    const { fit } = this;
    if (fit === undefined || [...this.placing.keys()].some((l) => !this.hidden.has(l))) return;
    this.fit = undefined;
    if (this.current(fit.generation) && performance.now() < fit.until && (fit.always || !this.inView())) this.frame();
  }

  private part(key: string): unknown {
    const { viewer } = this.ctx;
    return viewer.statePart ? viewer.statePart(key) : (viewer.getState() as Record<string, unknown>)[key];
  }

  /** The boxes of the layers shown (or of `layer`), in the views' coordinates. */
  private boxesShown(layer?: string): { lower: number[]; upper: number[] }[] {
    return this.memberNodes()
      .map((n) => this.layerOf(n))
      .filter((name) => (layer === undefined ? this.ctx.viewer.layerSpec(name)?.visible !== false : name === layer))
      .flatMap((name) => this.ctx.viewer.layerBounds?.(name) ?? []);
  }

  /** Whether the views' middle is in the box of an image shown (or nothing is known of either). */
  private inView(): boolean {
    const position = this.part("position");
    const boxes = this.boxesShown();
    return !Array.isArray(position) || boxes.length === 0 || boxes.some((b) => position.every((p, d) => !(p < b.lower[d]) && !(p > b.upper[d])));
  }

  /** Fits the views to a member's image, or to all of those shown; `quiet`ly when the person did not ask for it. */
  frame(layer?: string, quiet = true): void {
    const boxes = this.boxesShown(layer);
    const dimensions = Object.entries((this.part("dimensions") as Record<string, [number, string]>) ?? {});
    if (boxes.length === 0 || dimensions.length === 0) return;
    const box = { lower: dimensions.map((_, d) => Math.min(...boxes.map((b) => b.lower[d]))), upper: dimensions.map((_, d) => Math.max(...boxes.map((b) => b.upper[d]))) };
    const chosen = this.part("displayDimensions");
    const names = dimensions.map(([name]) => name);
    const display = Array.isArray(chosen) ? chosen.map((n) => names.indexOf(String(n))) : names.slice(0, 3).map((_, d) => d);
    const panels = this.ctx.viewer.panels();
    const flat = panels.filter((p) => p.kind === "2d");
    const sides = (flat.length ? flat : panels).map((p) => p.element.getBoundingClientRect()).map((r) => Math.min(r.width, r.height));
    const f = framing(box, dimensions.map(([, d]) => d[0]), display, sides.length ? Math.max(160, Math.min(...sides)) : 400);
    if (f === undefined) return;
    const position = this.part("position");
    this.ctx.viewer.patchState(
      (ng) => {
        ng.position = f.position.map((x, d) => (Number.isFinite(x) ? x : Array.isArray(position) ? position[d] : 0));
        ng.crossSectionScale = f.crossSectionScale;
        ng.projectionScale = f.projectionScale;
      },
      { quiet },
    );
  }

  /** Goes to a member: its layer shown and selected, the views fitted to it. */
  goTo(layer: string): void {
    this.frame(layer, false);
    this.ctx.viewer.setLayerVisible(layer, true);
    this.ctx.workspace.selectLayer(layer);
  }

  // ------------------------------------------------------------- what the panel shows

  private memberNodes(): CollectionNode[] {
    return this.root ? members(this.root).map((m) => m.node).filter((n) => n.location !== undefined) : [];
  }

  /** Where the document puts a member in the space shown, mm; undefined when it is warped or not placed. */
  private wanted(node: CollectionNode): Mat4 | undefined {
    const space = this.shownIn();
    if (this.root === undefined || space === undefined || this.warped.has(this.layerOf(node))) return undefined;
    const m = placeInto(this.root, node, space.id);
    return m && inMm(m, unitOf(space).mm);
  }

  /** The words for where boxes lie among each other, worked out again when one moves. */
  private relationsOf(images: { name: string; box: Box | undefined }[]): string[] {
    const key = JSON.stringify(images);
    if (key !== this.lie.key) this.lie = { key, words: relations(images) };
    return this.lie.words;
  }

  private static sizeOf(box: Box | undefined): string {
    return box === undefined ? "" : `${sizeText(extentOf(box))}, voxels ${sizeText(voxelOf(box), true)}`;
  }

  /** The members, each with what is known of it now. */
  members(): MemberInfo[] {
    const { viewer } = this.ctx;
    const layers = new Map(viewer.layers().map((l) => [l.name, l]));
    const own = new Set(this.root?.nodes);
    const nodes = this.memberNodes();
    const at = nodes.map((node) => {
      const layer = this.layerOf(node);
      const t = layers.has(layer) ? viewer.layerTransform(layer) : undefined;
      return { t, box: boxOf(t) };
    });
    const lie = this.relationsOf(nodes.map((n, i) => ({ name: n.name, box: this.hidden.has(this.layerOf(n)) ? undefined : at[i].box })));
    return nodes.map((node, i) => {
      const layer = this.layerOf(node);
      const info = layers.get(layer);
      const { t, box } = at[i];
      const home = t && boxOf(t, homeOf(t));
      const wanted = this.wanted(node);
      const moved = this.warped.has(layer)
        ? "warped by a displacement field as it is viewed"
        : wanted && box !== undefined
          ? moveWords(wanted, home && middleOf(home)).join(", ") || AT_HOME
          : "";
      return {
        id: node.id ?? node.name,
        own: own.has(node),
        layer,
        keys: keysOf(node),
        name: node.name,
        url: node.location!.url,
        labels: info === undefined ? node.label === true : info.type === "segmentation",
        warped: this.warped.has(layer),
        visible: this.hidden.has(layer) ? undefined : info?.visible,
        size: Collections.sizeOf(box),
        lies: this.hidden.has(layer) ? "" : [moved, lie[i]].filter(Boolean).join("; "),
        problem: this.problemOf(node, layer, info, t, box),
      };
    });
  }

  /** The tree as rows: the images (as `members` has them now), under the collections that hold them. */
  tree(now: MemberInfo[]): TreeRow[] {
    const root = this.root;
    if (root === undefined) return [];
    const byLayer = new Map(now.map((m) => [m.layer, m]));
    const images = new Set(this.memberNodes());
    const out: TreeRow[] = [];
    const visit = (nodes: CollectionNode[], depth: number) => {
      for (const node of nodes) {
        const member = images.has(node) ? byLayer.get(this.layerOf(node)) : undefined;
        out.push({ depth, member, name: node.name, type: node.type, id: node.id ?? node.name, own: depth === 0, url: node.location?.url });
        // An image's own nodes are its levels.
        if (member === undefined) visit(node.nodes, depth + 1);
      }
    };
    visit(root.nodes, 0);
    return out;
  }

  /** How many images a chain of transforms joins to a space. */
  joinedTo(space: string): number {
    const { root } = this;
    return root === undefined ? 0 : this.memberNodes().filter((n) => placeInto(root, n, space) !== undefined || chainInto(root, n, space) !== undefined).length;
  }

  /** The images' ends of a link to add: what the document knows each by. */
  ends(): { id: string; label: string; space: boolean }[] {
    return this.memberNodes().map((n) => ({ id: refTo(n).id, label: n.name, space: false }));
  }

  /** Whether the collection has been changed here since it was read from its address. */
  changedHere(): boolean {
    return this.saved().doc !== undefined;
  }

  /** What is not as it should be with a member: not read, not shown, its layer gone, or moved in the views since. */
  private problemOf(node: CollectionNode, layer: string, info: { error?: string } | undefined, t: ReturnType<PlatformContext["viewer"]["layerTransform"]>, box: Box | undefined): Problem | undefined {
    const space = this.shownIn();
    const again = { label: "Try again", run: () => void this.again(node) };
    const hidden = this.hidden.get(layer);
    if (hidden !== undefined) return { text: hidden.why, failed: hidden.failed, actions: hidden.failed ? [again] : hidden.loose && space ? [{ label: "Place it as its file says", run: () => void this.join(node) }] : [] };
    if (info?.error !== undefined) return { text: `Its image could not be read: ${unread.get(node.location!.url) ?? info.error.split("\n")[0]}`, failed: true, actions: [again] };
    if (space === undefined) return undefined;
    // Its layer is added a moment after the collection is.
    if (info === undefined) return this.placing.has(layer) ? undefined : { text: "Its layer was taken out of this tab.", actions: [{ label: "Put it back", run: () => void this.again(node) }] };
    const wanted = this.wanted(node);
    const now = t && placementIn(t);
    if (wanted === undefined || box === undefined || now === undefined || typeof now === "string") return undefined;
    const back = invert(wanted);
    const words = back ? moveWords(multiply(now, back), middleOf(boxOf({ ...t!, matrix: matrixFor(t!, wanted) as Float64Array })!)) : [];
    if (words.length === 0) return undefined;
    return {
      text: `Moved in the views since: ${words.join(", ")}.`,
      actions: [
        { label: "Keep", run: () => void this.fromView(node) },
        { label: "Put back", run: () => void this.putBack(layer) },
      ],
    };
  }

  /** The transforms, each from its image's side, in the tree's order (the top collection's own first). */
  links(): LinkInfo[] {
    const root = this.root;
    if (root === undefined) return [];
    const memberAt = new Map<string, CollectionNode>();
    for (const n of this.memberNodes()) for (const k of keysOf(n)) if (!memberAt.has(k)) memberAt.set(k, n);
    const spaces = new Map(sceneSystems(root).map((s) => [s.id, s.name ?? s.id]));
    const own = new Map(root.transforms.map((t, i) => [t.raw, i]));
    const nameOf = (id: string) => memberAt.get(id)?.name ?? spaces.get(id) ?? id;
    return graph(root).transforms.map((t, i) => {
      const reversed = !memberAt.has(t.input) && memberAt.has(t.output);
      const member = memberAt.get(reversed ? t.output : t.input);
      const written = linkMatrix(root, t);
      const matrix = written && (reversed ? invert(written) : written);
      const home = member && this.boxAtHome(member);
      const centre = home && middleOf(home);
      let words: string[];
      if (matrix !== undefined) words = this.wordsOf(matrix, member !== undefined, centre);
      else {
        const steps = transformSteps(t.raw, axesOf(root, t), t.document);
        words = [steps === undefined ? `of a kind not applied here (${t.type})` : "warped by a displacement field"];
      }
      return { key: `${i}|${t.input}|${t.output}`, input: t.input, output: t.output, raw: t.raw, index: own.get(t.raw) ?? -1, node: t.node, member, reversed, from: nameOf(reversed ? t.output : t.input), to: nameOf(reversed ? t.input : t.output), matrix, centre, small: home !== undefined && Math.max(...extentOf(home)) < 1, words };
    });
  }

  /** What a placement does, in words; how far an image's middle goes is left out until its middle is known. */
  private wordsOf(matrix: Mat4, image: boolean, centre: Vec3 | undefined): string[] {
    const words = moveWords(matrix, centre);
    const turns = !isIdentity(matrix.map((v, i) => (i % 4 === 3 ? IDENTITY[i] : v)));
    return image && centre === undefined && turns ? words.filter((w) => !w.startsWith("moved")) : words;
  }

  /** The box of a member's image where its own file puts it. */
  private boxAtHome(node: CollectionNode): Box | undefined {
    const t = this.ctx.viewer.layerTransform(this.layerOf(node));
    return boxOf(t, t && homeOf(t));
  }

  // ------------------------------------------------------------- changing it

  /**
   * Changes the tab's collection: the document edited (kept whole with the
   * tab from now on), read again, and its images shown: the layers of
   * members gone removed, those the change moves placed again (one moved in
   * the views meanwhile is left where it is).  One undo step.
   */
  async edit(change: Edit): Promise<void> {
    const before = this.root;
    if (this.doc === undefined || before === undefined) return;
    let doc: unknown;
    let root: CollectionNode;
    try {
      doc = editCollection(this.doc, change);
      root = readCollection(doc, baseOf(this.documentUrl));
    } catch (e) {
      this.error = `Could not change the collection: ${(e as Error).message}`;
      this.changed();
      return;
    }
    this.error = "";
    const had = new Map(this.memberNodes().map((n) => [this.layerOf(n), JSON.stringify(this.wanted(n))]));
    const shown = this.saved().system;
    const systems = sceneSystems(root);
    const system = systems.some((s) => s.id === shown) ? shown : systems[0]?.id;
    const saved: Saved = { ...(this.documentUrl ? { url: this.documentUrl } : {}), doc, system };
    this.setRoot(root, doc, this.documentUrl);
    this.loadedKey = this.keyOf(saved);
    this.ctx.state.set<Saved>(saved);
    this.beQuiet();
    if (change.op === "rename") {
      const scene = this.activeScene();
      if (scene !== undefined) this.ctx.workspace.renameScene(scene.id, change.name);
    }
    const now = new Map(this.memberNodes().map((n) => [this.layerOf(n), JSON.stringify(this.wanted(n))]));
    for (const layer of had.keys()) {
      if (now.has(layer)) continue;
      this.hidden.delete(layer);
      this.warped.delete(layer);
      if (this.ctx.viewer.layerSpec(layer) !== undefined) this.ctx.workspace.removeLayer(layer);
    }
    const moved = [...now].filter(([layer, at]) => system !== shown || at === undefined || at !== had.get(layer) || this.placing.has(layer)).map(([layer]) => layer);
    const generation = ++this.generation;
    this.changed();
    await this.place(system, generation, new Set(moved));
  }

  /** Adds an image, where its own file puts it in the space shown. */
  async addImage(name: string, url: string): Promise<void> {
    const id = this.activeScene()?.id;
    const group = await groupOf(url);
    if (id !== this.activeScene()?.id) return;
    await this.edit({ op: "addMember", name, url, unit: imageUnit(group), labels: isLabelImage(group, url), into: this.shownIn()?.id });
  }

  /** Joins a member (or a space, by its id) to the space shown, as the same place. */
  async join(from: CollectionNode | string): Promise<void> {
    const space = this.shownIn();
    if (space !== undefined) await this.addLink(typeof from === "string" ? from : refTo(from).id, space.id);
  }

  /** Adds a link between two ends (a member's or a space's id): the same place, until changed; or through the displacement field at `field`. */
  async addLink(input: string, output: string, field?: string): Promise<void> {
    if (this.root === undefined) return;
    const t = { input: { id: input }, output: { id: output } };
    const transform = field === undefined ? transformJson(toNumbers(IDENTITY, ...endUnits(this.root, input, output)), axesOf(this.root, { input, output })) : { type: "displacements", path: field };
    await this.edit({ op: "addTransform", transform: { ...transform, ...t } });
  }

  /** Writes what a link does to its image (or from its first space), mm, the way round the document has it. */
  async setLink(link: LinkInfo, matrix: Mat4): Promise<void> {
    const root = this.root;
    const m = link.reversed ? invert(matrix) : matrix;
    if (root === undefined || link.index === -1) return;
    if (m === undefined || invert(matrix) === undefined) return this.ctx.ui.toast("That would flatten the image: every size must be other than 0.", "error");
    let transform: any;
    try {
      transform = transformJson(toNumbers(m, ...endUnits(root, link.input, link.output)), axesOf(root, link));
    } catch (e) {
      return this.ctx.ui.toast((e as Error).message, "error");
    }
    const { input, output, name } = link.raw;
    await this.edit({ op: "setTransform", index: link.index, transform: { ...transform, ...(name === undefined ? {} : { name }), input, output } });
  }

  /**
   * Writes where a member's layer is now (moved in the views) into the
   * collection: into its link to the space shown, or, when it reaches that
   * space by way of another, into its link to that one; a link is added when
   * it has none that can be written.
   */
  async fromView(node: CollectionNode): Promise<void> {
    const root = this.root;
    const space = this.shownIn();
    if (root === undefined || space === undefined) return;
    const t = this.ctx.viewer.layerTransform(this.layerOf(node));
    const now = t === undefined ? "its image is not read yet" : placementIn(t);
    if (typeof now === "string") return this.ctx.ui.toast(`Where ${node.name} is could not be read from the views: ${now}.`, "error");
    const links = this.links().filter((l) => l.index !== -1 && l.member === node && l.matrix !== undefined);
    const far = (l: LinkInfo) => (l.reversed ? l.input : l.output);
    const link = links.find((l) => far(l) === space.id) ?? links.find((l) => sceneSystems(root).some((s) => s.id === far(l)));
    if (link === undefined) {
      const input = refTo(node).id;
      const transform = transformJson(toNumbers(now, ...endUnits(root, input, space.id)), space.axes);
      return this.edit({ op: "addTransform", transform: { ...transform, input: { id: input }, output: { id: space.id } } });
    }
    // From the space the link leads to on to the one shown: unchanged.
    const wanted = this.wanted(node);
    const home = wanted && invert(link.matrix!);
    const on = home ? multiply(wanted, home) : IDENTITY;
    await this.setLink(link, multiply(invert(on) ?? IDENTITY, now));
  }

  /** The collection as a file holds it: its addresses in full, so it opens from anywhere. */
  json(): string {
    return JSON.stringify(withFullAddresses(this.doc, baseOf(this.documentUrl)), null, 2);
  }

  save(): void {
    if (this.root !== undefined) downloadBlob(new Blob([this.json()], { type: "application/json" }), `${safeFileName(this.root.name, "collection")}.json`);
  }

  // ------------------------------------------------------------- the scene as a collection

  /** The scene's OME-Zarr images as a collection of it would hold them, and the layers it would leave out, with why. */
  sceneImages(): { images: SceneImage[]; left: { name: string; why: string }[] } {
    const { viewer, workspace } = this.ctx;
    const images: (SceneImage & { box: Box | undefined })[] = [];
    const left: { name: string; why: string }[] = [];
    for (const d of workspace.sceneDatasets()) {
      for (const l of d.layers) {
        const url = zarrGroupUrl(l.sources[0] ?? d.source);
        if (url === undefined || (l.type !== "image" && l.type !== "segmentation" && l.type !== "auto")) {
          left.push({ name: l.name, why: "not an OME-Zarr image" });
          continue;
        }
        const t = viewer.layerTransform(l.name);
        const box = boxOf(t);
        const failed = viewer.layers().find((x) => x.name === l.name)?.error !== undefined;
        const placement = t && placementIn(t);
        const home = t && boxOf(t, homeOf(t));
        const moved =
          t === undefined || placement === undefined
            ? ""
            : typeof placement === "string"
              ? samePlace(t, t.matrix, homeOf(t))
                ? ""
                : `moved, which cannot be kept: ${placement}`
              : moveWords(placement, home && middleOf(home)).join(", ");
        images.push({ name: l.name, url, labels: l.type === "segmentation" || isLabelImage(undefined, url), size: failed ? "could not be read" : Collections.sizeOf(box), lies: t === undefined ? "" : moved || AT_HOME, local: workspace.local.locate(url) !== undefined, box });
      }
    }
    const lie = this.relationsOf(images);
    return { images: images.map(({ box: _box, ...image }, i) => ({ ...image, lies: [image.lies, lie[i]].filter(Boolean).join("; ") })), left };
  }

  /**
   * Makes a collection of the scene's `chosen` images, each placed as the
   * scene shows it, its lengths in `unit` (none: the first image's own), and
   * opens it in a tab of its own that looks as the scene does.
   */
  async fromScene(name: string, unit: string | undefined, chosen: ReadonlySet<string>): Promise<boolean> {
    const images = this.sceneImages().images.filter((i) => chosen.has(i.name));
    if (images.length === 0) {
      this.error = "Choose at least one image.";
      return false;
    }
    const waiting = images.filter((i) => i.size === "");
    if (waiting.length > 0) {
      this.error = `Still reading ${waiting.map((i) => i.name).join(", ")}, so where ${waiting.length === 1 ? "it lies is" : "they lie is"} not known yet. Try again in a moment, or untick ${waiting.length === 1 ? "it" : "them"}.`;
      this.changed();
      return false;
    }
    const scene = structuredClone(this.ctx.viewer.getState()) as Record<string, unknown>;
    const placements = images.map((i) => {
      const t = this.ctx.viewer.layerTransform(i.name);
      const p = t && placementIn(t);
      return typeof p === "string" ? undefined : p;
    });
    const id = this.activeScene()?.id;
    const metadata = await Promise.all(images.map((i) => groupOf(i.url)));
    // Another scene while the images' units were read: not what was asked for any more.
    if (this.activeScene()?.id !== id) return false;
    const units = metadata.map(imageUnit);
    const doc = collectionFromScene(
      name,
      { name: "Shared space", unit: unit ?? units.find((u) => u !== undefined) ?? "micrometer" },
      images.map((image, i) => ({ name: image.name, url: image.url, placement: placements[i], unit: units[i], labels: image.labels || isLabelImage(metadata[i]) })),
    );
    scene.layers = ((scene.layers as { name?: string }[] | undefined) ?? []).filter((l) => chosen.has(String(l.name)));
    if (!chosen.has(String((scene.selectedLayer as { layer?: string } | undefined)?.layer))) delete scene.selectedLayer;
    return this.openDocument(doc, undefined, false, scene);
  }
}

export const plugin: PluginModule = {
  activate(ctx: PlatformContext) {
    const style = document.createElement("style");
    style.textContent = STYLE;
    document.head.append(style);
    const collections = new Collections(ctx);
    ctx.subscriptions.push(() => style.remove());
    ctx.subscriptions.push(ctx.commands.register(ADD_COLLECTION, () => showAddSheet(collections)));
    ctx.ui.panel(COLLECTIONS_PANEL, (host) => renderPanel(collections, host));
  },
};
