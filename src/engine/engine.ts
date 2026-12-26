/**
 * The Neuroglancer engine, with its views and nothing for managing data.
 *
 * Inside the viewer stays what is about looking: the views, the position in
 * the top left and each panel's own controls (layout buttons, sections,
 * scale) in its top right, as in standard Neuroglancer.  The layer bar,
 * side panels and dialogs are off; what they offered is reached through this
 * class and shown by the platform, which mounts Neuroglancer's own widgets
 * (layer controls, settings, help, statistics) in its docks and dialogs.
 */
import { type ColourByLook, layerColourLook } from "./colour_shader.js";
import { setSurfaceOverlay } from "./inspector/surface.js";
import type { Drawer3d, LayerBounds, RenderedLevel, VisibleSegments } from "../sdk/types.js";
import { draw3d } from "./draw3d.js";
import {
  addPerspectivePanelToggle,
  changeLayerName,
  deleteLayer,
  EventActionMap,
  getBaseObjectColor,
  getDefaultPerspectivePanelBindings,
  getDefaultSliceViewPanelBindings,
  getStatusMessageContainers,
  ImageUserLayer,
  InputEventBindingHelpDialog,
  LayerGroupViewer,
  NavigationLinkType,
  StackLayoutComponent,
  initializeLayerFromSpecShowErrorStatus,
  makeMinimalViewer,
  ManagedUserLayer,
  SegmentationUserLayer,
  setScreenshotOverlay,
  type SidePanelManager,
  TrackableBoolean,
  type Viewer,
  setNamedPanelOrientation,
} from "./neuroglancer.js";
import { looksAnatomical, type PanelConvention, panelRotations, standardView, wantsXyz } from "./anatomical.js";
import { applyLookupTable, layerLookupSource } from "./lookup_tables.js";
import { keptBy, readAgain, reopen, reopenFailed } from "./kept.js";
import { addMomentum } from "./momentum.js";
import { mountInspector, mountSource } from "./inspector/index.js";
import { sizeMemoryLimits } from "./memory.js";
import type { SourceSpace } from "../core/image_units.js";
import { stepAt } from "../core/steps.js";
import { isGrouped, settleLayout } from "../core/linked_scenes.js";
import { VIEW_MARGIN, VIEW_OUTLINE } from "../core/view_defaults.js";
import { ViewBackgrounds, type ViewGround } from "./backgrounds.js";
import { type ChunkSourceStatistics, chunkStatistics, mountViewSettings } from "./view_settings.js";
import { guardSelectedValues, type SelectedValues } from "./selected_values.js";
import { watchOutlines } from "./outlines.js";
import { watchSwitchGroups } from "./switch_fold.js";
import { type Wipe, Wipes, type WipeTarget } from "./wipe.js";
import { type ColourGroup, type SegmentColours, TemporarySegmentColours } from "./segment_colours.js";
import "./large_sets.js";
import { type CaptureOptions, type CapturePanel, captureDimensions, capturePanels, CaptureSession } from "./capture.js";

export type Json = Record<string, unknown>;

/** How a view beside others moves: with them, with them but from its own place, or by itself. */
export type ViewLink = "linked" | "relative" | "unlinked";

/** One of the views that have layers of their own. */
export interface GroupView {
  element: HTMLElement;
  layers: string[];
  link: ViewLink;
  setLink(link: ViewLink): void;
}

export interface LayerTransformInfo {
  rank: number;
  input: { names: string[]; scales: number[]; units: string[]; stored?: string[] };
  output: { names: string[]; scales: number[]; units: string[] };
  matrix: Float64Array;
  defaultMatrix: Float64Array;
}

interface WatchableTransformLike {
  value: {
    rank: number;
    inputSpace: { names: readonly string[]; scales: Float64Array; units: readonly string[]; bounds: { lowerBounds: Float64Array; upperBounds: Float64Array } };
    outputSpace: { names: readonly string[]; scales: Float64Array; units: readonly string[]; bounds?: { lowerBounds: Float64Array; upperBounds: Float64Array } };
    transform: Float64Array;
  };
  defaultTransform: {
    transform: Float64Array;
    inputSpace?: { scales: Float64Array; units: readonly string[] };
    outputSpace?: { names: readonly string[]; scales: Float64Array; units: readonly string[] };
  };
  transform: Float64Array;
}

/** What the engine reads of a layer's resolution histogram (Neuroglancer's render_scale_statistics.ts). */
interface RenderScaleHistogramLike {
  visibility: { visible: boolean };
  numBins: number;
  value: Uint32Array;
  spatialScales: Map<number, number>;
  /** The fork's: every level declared or seen, and the last pixel size. */
  levels?: Set<number>;
  pixelSize?: number;
}

interface ProjectionLike {
  viewProjectionMat: Float32Array;
  displayDimensionRenderInfo: { displayDimensionIndices: Int32Array | number[] };
}

/** A view panel and where a point of the global space is in it. */
export interface ViewPanel {
  kind: "2d" | "3d";
  element: HTMLElement;
  /**
   * Where a global position (all global dimensions) shows: CSS pixels from
   * the panel's top left, and depth (-1..1 within the view; for a 2-D view,
   * within its section's thickness).  Undefined behind the camera.
   */
  project(global: ArrayLike<number>): { x: number; y: number; depth: number } | undefined;
  projection(): (global: ArrayLike<number>) => { x: number; y: number; depth: number } | undefined;
}
export type Disposer = () => void;
export type { ChunkSourceStatistics } from "./view_settings.js";

export interface LayerInfo {
  name: string;
  /** Neuroglancer layer type, or "new" while the source is still resolving. */
  type: string;
  visible: boolean;
  archived: boolean;
  /** Data source URLs, as written in the layer's specification. */
  sources: string[];
  /** Bent as it is viewed ("transformSource"): shown elsewhere than where its sources put it. */
  bent?: boolean;
  ready: boolean;
  /** One line describing a load error, when there is one. */
  error?: string;
}

export interface CursorInfo {
  active: boolean;
  position: number[];
  names: string[];
  units: string[];
  scales: number[];
  values: Record<string, unknown>;
}

export interface SegmentProperties {
  ids: BigUint64Array;
  numeric: { id: string; description: string | undefined; values: ArrayLike<number>; min: number; max: number }[];
  /** Columns of text ("" where a segment has none): names, descriptions, categories. */
  text: { id: string; description: string | undefined; values: string[] }[];
  /** Tags: each segment's `values[i]` lists its tags as character codes indexing `names`. */
  tags: { names: string[]; descriptions: string[]; values: string[] } | undefined;
}

export interface NavigationInfo {
  names: string[];
  units: string[];
  scales: number[];
  position: number[];
  crossSectionScale: number;
  projectionScale: number;
  layout: string;
}

/** Layouts Neuroglancer names; layer-group layouts are kept as "custom". */
export const LAYOUTS: [string, string][] = [
  // The 3-D view bottom right, as Freeview and most viewers place it (see the engine's constructor).
  ["4panel-alt", "4 panels"],
  ["xy-3d", "XY + 3D"],
  ["xz-3d", "XZ + 3D"],
  ["yz-3d", "YZ + 3D"],
  ["3d", "3D"],
  ["xy", "XY"],
  ["xz", "XZ"],
  ["yz", "YZ"],
];

/**
 * Runs `callback` after Neuroglancer's own change handling, at most once per
 * frame, and never lets it throw into Neuroglancer: a listener that throws
 * inside a layer-change dispatch makes Neuroglancer drop the layer.
 */
/** A segment id no store uses: the temporary set that hides a segmentation layer's drawing. */
// No object has this id, so a layer's drawing shows nothing; the Zarr Vectors layer reads nothing then (its NO_OBJECT).
const HIDDEN_SEGMENTS = new BigUint64Array([0xffffffffffffffffn]);
const segmentColourScratch = new Float32Array(4);

export function deferred(callback: () => void): () => void {
  let pending = false;
  return () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      try {
        callback();
      } catch (e) {
        console.error("ngplatform listener failed", e);
      }
    });
  };
}

/**
 * Global keys that act on the view only.  Neuroglancer's defaults also bind
 * layer actions (toggle or select a layer by number, add a layer, open its
 * help and statistics panels); those are platform commands instead.
 */
function viewKeyBindings(): EventActionMap {
  const map = new EventActionMap();
  map.set("keys", "toggle-show-slices");
  map.set("keyb", "toggle-scale-bar");
  map.set("keyv", "toggle-default-annotations");
  map.set("keya", "toggle-axis-lines");
  map.set("keyo", "toggle-orthographic-projection");
  map.set("space", "toggle-layout");
  map.set("shift+space", "toggle-layout-alternative");
  // Tools the user bound to letters in a layer's controls.
  for (let i = 0; i < 26; ++i) {
    const lowercase = String.fromCharCode(97 + i);
    const uppercase = String.fromCharCode(65 + i);
    map.set(`alt?+control?+shift+key${lowercase}`, `tool-${uppercase}`);
  }
  return map;
}

/** What Neuroglancer's side panels ask of their manager: only drag hooks. */
const DOCKED_PANEL_MANAGER = {
  startDrag() {},
  endDrag() {},
} as unknown as SidePanelManager;

/** A Neuroglancer side panel shown in a platform dock instead. */
interface DockablePanel {
  element: HTMLElement;
  dispose(): void;
}

function dockPanel(host: HTMLElement, panel: DockablePanel): Disposer {
  panel.element.draggable = false;
  panel.element.classList.add("ngp-docked-panel");
  host.append(panel.element);
  return () => {
    panel.element.remove();
    panel.dispose();
  };
}

/** Unpacks a uint32 voxel's bytes as red, green and blue. */
const RGB_SHADER = `void main() {
  uint v = getDataValue().value;
  emitRGB(vec3(float(v & 255u), float((v >> 8u) & 255u), float((v >> 16u) & 255u)) / 255.0);
}
`;

/** Whether a layer's source is an OME-Zarr image whose metadata says its voxels are packed colours. */
async function packedColour(spec: Json): Promise<boolean> {
  const source = Array.isArray(spec.source) ? spec.source[0] : spec.source;
  const url = typeof source === "string" ? source : (source as { url?: string } | undefined)?.url;
  const base = url === undefined ? undefined : /^zarr3?:\/\/(.*?)\/?$/.exec(url)?.[1];
  if (base === undefined) return false;
  try {
    const response = await fetch(`${base}/zarr.json`);
    if (!response.ok) return false;
    const group = (await response.json()) as { attributes?: { ngplatform?: { rendering?: string } } };
    return group.attributes?.ngplatform?.rendering === "rgb";
  } catch {
    return false;
  }
}

/** What the engine reads of a loaded source: one that failed to load has no transform. */
interface LoadedSourceLike {
  transform?: WatchableTransformLike;
  /** An N5 volume's own attributes among its parts. */
  dataSource?: { subsources?: { subsource?: { volume?: { dataType?: number; multiscaleMetadata?: { attributes?: Json }; multiscale?: { scales?: { metadata?: { dimensionNames?: (string | null)[] } }[] } } } }[] };
}

/** A source's transform as plain data; `sized`: the user may have said how large its file's steps are. */
function transformInfo(t: WatchableTransformLike, sized: boolean): LayerTransformInfo {
  const { rank, inputSpace, outputSpace, transform } = t.value;
  const space = (s: { names: readonly string[]; scales: Float64Array; units: readonly string[] }) => ({ names: [...s.names], scales: Array.from(s.scales), units: [...s.units] });
  const { lowerBounds, upperBounds } = inputSpace.bounds;
  const bounds = Array.from(lowerBounds).every(Number.isFinite) && Array.from(upperBounds).every(Number.isFinite) ? { lower: Array.from(lowerBounds), upper: Array.from(upperBounds) } : undefined;
  // The source's own transform, in the output space's scales as the current one is: Neuroglancer
  // keeps it in the source's (a 2 mm image's translation in 2 mm steps), and rescales only the
  // translation between them (coordinate_transform.ts, convertTransformOutputScales).
  const defaultMatrix = Float64Array.from(t.defaultTransform.transform);
  const { outputSpace: own, inputSpace: ownInput } = t.defaultTransform;
  const n = rank + 1;
  for (let r = 0; r < rank && own !== undefined; ++r) {
    if (own.names[r] !== outputSpace.names[r] || !(own.scales[r] > 0) || !(outputSpace.scales[r] > 0)) continue;
    // An image given a unit or a voxel size its file does not state is that much larger, its offset with it.
    let along = 0;
    for (let i = 1; i < rank; ++i) if (Math.abs(defaultMatrix[n * i + r]) > Math.abs(defaultMatrix[n * along + r])) along = i;
    const larger = sized && ownInput !== undefined && ownInput.scales[along] > 0 ? inputSpace.scales[along] / ownInput.scales[along] : 1;
    defaultMatrix[n * rank + r] *= (own.scales[r] * larger) / outputSpace.scales[r];
  }
  return { rank, input: { ...space(inputSpace), ...(bounds ? { bounds } : {}) }, output: space(outputSpace), matrix: Float64Array.from(transform), defaultMatrix };
}

/**
 * The metres Neuroglancer takes one step of a file for that states no unit
 * for x, y and z: one, or a nanometre for an N5 image, which it gives that
 * unit itself (datasource/n5/frontend.ts).  Undefined when the file states one.
 */
function noUnitOf({ transform, dataSource }: LoadedSourceLike): number | undefined {
  const space = transform?.defaultTransform.outputSpace;
  const units = space?.names.flatMap((name, i) => (/^[xyz]$/.test(name) ? [space.units[i]] : [])) ?? [];
  if (units.length === 0) return undefined;
  if (units.every((unit) => unit === "")) return 1;
  for (const { subsource } of dataSource?.subsources ?? []) {
    const attributes = subsource?.volume?.multiscaleMetadata?.attributes;
    if (attributes !== undefined) return attributes.units === undefined && attributes.pixelResolution === undefined ? 1e-9 : undefined;
  }
  return undefined;
}

function layerSources(managed: ManagedUserLayer): string[] {
  return managed.layer?.dataSources.map((d) => d.spec.url).filter((u) => u.length > 0) ?? [];
}

function layerError(managed: ManagedUserLayer): string | undefined {
  for (const source of managed.layer?.dataSources ?? []) {
    const state = source.loadState;
    if (state !== undefined && "error" in state && state.error !== undefined) {
      return (state.error as Error).message ?? String(state.error);
    }
  }
  return undefined;
}

const PANEL_CONVENTION_KEY = "ngplatform.panelConvention";
const MOMENTUM_KEY = "ngplatform.momentum";

function readMomentum(): boolean {
  try {
    return localStorage.getItem(MOMENTUM_KEY) !== "off";
  } catch {
    return true;
  }
}

function readPanelPreference(): PanelConvention | "auto" {
  try {
    const v = localStorage.getItem(PANEL_CONVENTION_KEY);
    if (v === "radiological" || v === "neurological" || v === "neuroglancer") return v;
  } catch {
    // No storage: the default.
  }
  return "auto";
}

function setAttribute(element: HTMLElement, name: string, value: string): void {
  if (element.getAttribute(name) !== value) element.setAttribute(name, value);
}

export class Engine {
  readonly viewer: Viewer;
  private readonly disposers: Disposer[] = [];

  constructor(readonly host: HTMLElement) {
    this.viewer = makeMinimalViewer({
      target: host,
      // Position (top left) and each panel's controls (top right) only.
      showUIControls: true,
      showTopBar: true,
      showLocation: true,
      showAnnotationToolStatus: true,
      showPanelControls: true,
      showHelpButton: false,
      showSettingsButton: false,
      showEditStateButton: false,
      showScreenshotButton: false,
      showToolPaletteButton: false,
      showLayerListPanelButton: false,
      showSelectionPanelButton: false,
      showLayerSidePanelButton: false,
      showCopyUrlButton: false,
      showLayerPanel: false,
      showLayerHoverValues: false,
      showLayerDialog: false,
      // An empty scene keeps its layout and position.
      resetStateWhenEmpty: false,
      externalSidePanels: true,
      showPanelBorders: true,
    });
    // GPU and system memory by the computer's memory, not Neuroglancer's 1 GB and 2 GB everywhere.
    sizeMemoryLimits(this.viewer);
    styleScaleBar(this.viewer);
    guardSelectedValues(this.viewer.layerSelectedValues as unknown as SelectedValues);
    this.viewer.coordinateSpace.changed.add(() => {
      this.preferXyz();
      this.applyPanelConvention();
    });
    // Four panels have the 3-D view bottom right here, as in Freeview: Neuroglancer's
    // "4panel" (3-D bottom left), from a link or its own panel buttons, becomes "4panel-alt".
    this.viewer.layout.changed.add(() => {
      // Not of views side by side, which cannot be read while one of them is being taken away.
      if (this.viewer.layout.container.component instanceof StackLayoutComponent) return;
      if (this.viewer.layout.toJSON() === "4panel") this.viewer.layout.restoreState("4panel-alt");
    });
    addMomentum(host, this.viewer.perspectiveNavigationState.pose.orientation, () => this.momentum);
    const bindings = this.viewer.inputEventBindings;
    bindings.global.addParent(viewKeyBindings(), Number.NEGATIVE_INFINITY);
    bindings.sliceView.addParent(getDefaultSliceViewPanelBindings(), Number.NEGATIVE_INFINITY);
    bindings.perspectiveView.addParent(getDefaultPerspectivePanelBindings(), Number.NEGATIVE_INFINITY);
    // Right-drag and ctrl-wheel belong to the views; the rest of the page
    // keeps its context menu and page zoom.
    const noMenu = (e: Event) => e.preventDefault();
    const noZoom = (e: WheelEvent) => {
      if (e.ctrlKey) e.preventDefault();
    };
    host.addEventListener("contextmenu", noMenu);
    host.addEventListener("wheel", noZoom, { passive: false });
    this.disposers.push(() => {
      host.removeEventListener("contextmenu", noMenu);
      host.removeEventListener("wheel", noZoom);
    });
    // The views' grounds, for what is drawn over them: kept on the panels (made afresh with the layout) and the overlays.
    this.backgrounds = new ViewBackgrounds({ sections: this.viewer.crossSectionBackgroundColor, view3d: this.viewer.perspectiveViewBackgroundColor }, () => this.markViewGround());
    this.disposers.push(
      () => this.backgrounds.dispose(),
      this.viewer.display.updateFinished.add(() => this.markViewGround()),
    );
    // Segmentations drawn as outlines keep their outline layers' colours in step.
    this.disposers.push(watchOutlines(this));
    // The plugins' switches fold into one View menu beside Sections.
    this.switchGroups = watchSwitchGroups(
      host,
      () => this.toggles.map((t) => ({ label: t.label, title: t.title, get: () => t.value.value, set: (v: boolean) => (t.value.value = v) })),
      () => this.panels().filter((p) => p.kind === "3d").map((p) => p.element),
    );
    this.disposers.push(() => this.switchGroups?.dispose());
    // Segmentation layers whose drawing a plugin hides stay hidden when made afresh.
    const lm = this.viewer.layerManager;
    for (const signal of [lm.layersChanged, lm.readyStateChanged, lm.specificationChanged]) {
      this.disposers.push(
        signal.add(() => {
          if (this.hiddenSegments.size > 0) this.rehideSegments();
          this.temporaryColours.reapply();
        }),
      );
    }
  }

  // ------------------------------------------------------------- state

  getState(): Json {
    const ng = this.viewer.state.toJSON() as Json;
    // A background set for a while (by a plugin, or the light ground) is saved as it was.
    const saved = this.backgrounds.saved();
    if (saved !== undefined) {
      for (const [key, json] of [
        ["crossSectionBackgroundColor", saved.sections],
        ["perspectiveViewBackgroundColor", saved.view3d],
      ] as const) {
        if (json === undefined) delete ng[key];
        else ng[key] = json as Json[string];
      }
    }
    // A layer whose drawing a plugin hides is saved as it was.
    if (this.hiddenDrawing.size > 0 && Array.isArray(ng.layers)) {
      for (const layer of ng.layers as Json[]) {
        const hidden = this.hiddenDrawing.get(String(layer.name));
        if (hidden === undefined) continue;
        if (hidden.json === undefined) delete layer.opacity;
        else layer.opacity = hidden.json;
      }
    }
    // A segmentation layer whose drawing a plugin hides keeps its notSelectedAlpha.
    if (this.hiddenFaint.size > 0 && Array.isArray(ng.layers)) {
      for (const layer of ng.layers as Json[]) {
        const hidden = this.hiddenFaint.get(String(layer.name));
        if (hidden === undefined) continue;
        if (hidden.json === undefined || hidden.json === 0) delete layer.notSelectedAlpha;
        else layer.notSelectedAlpha = hidden.json;
      }
    }
    return ng;
  }

  /** The views' backgrounds, and those shown over them for a while (./backgrounds.ts). */
  private readonly backgrounds: ViewBackgrounds;

  /**
   * Sets the 2-D views' background for a while (Luxar's splats in place of an
   * image need black), or (`undefined`) puts it back: not saved in the link.
   * Shown over the light theme's ground.
   */
  setTemporaryBackground(rgb: [number, number, number] | undefined): void {
    this.backgrounds.setPlugin(rgb);
  }

  /**
   * Shows the views on another ground for a while (`sections` behind the
   * 2-D views, `view3d` behind the 3-D view: the light theme's), or
   * (`undefined`) puts back the backgrounds the state has: never saved in
   * the link, whatever the scene carries.
   */
  setViewGround(ground: { sections: [number, number, number]; view3d: [number, number, number] } | undefined): void {
    this.backgrounds.setGround(ground);
  }

  /** Whether the 2-D views and the 3-D view are on a dark or a light ground, as shown now. */
  viewGrounds(): { sections: ViewGround; view3d: ViewGround } {
    return this.backgrounds.grounds();
  }

  /** Elements over the views that carry the grounds (the overlays), beside the panels. */
  private readonly grounded = new Set<HTMLElement>();

  /**
   * Marks the views with their grounds, for what is drawn over them to read on
   * (src/ui/styles.css): each panel by its kind, each overlay with both
   * (data-view-ground for the 2-D views, data-view-ground-3d for elements over the 3-D view).
   */
  private markViewGround(): void {
    const grounds = this.viewGrounds();
    for (const element of this.grounded) {
      setAttribute(element, "data-view-ground", grounds.sections);
      setAttribute(element, "data-view-ground-3d", grounds.view3d);
    }
    for (const panel of this.panels()) setAttribute(panel.element, "data-view-ground", panel.kind === "3d" ? grounds.view3d : grounds.sections);
  }

  /**
   * Whether an annotation is being drawn: a tool that places it in steps
   * (a polyline, a line, a box, an ellipsoid) has started one.  Restoring the
   * layer's annotations meanwhile would lose it.
   */
  annotationInProgress(): boolean {
    return this.viewer.layerManager.managedLayers.some((managed) => {
      const tool = (managed.layer as unknown as { tool?: { value?: { inProgressAnnotation?: { value?: unknown } } } } | null)?.tool?.value;
      return tool?.inProgressAnnotation?.value !== undefined;
    });
  }

  /** Shows a surface map as a surface layer's overlay (Display → Surface's Overlay); false when the layer is not a surface. */
  setSurfaceOverlay(name: string, map: string): boolean {
    const layer = this.segmentationLayer(name);
    return layer !== undefined && setSurfaceOverlay(layer, map);
  }

  /** Layers whose own drawing a plugin hides: their opacity as it was (its value, and as saved). */
  private readonly hiddenDrawing = new Map<string, { value: number; json: Json[string]; off: () => void; target: object }>();

  /**
   * Hides an image layer's own drawing (its opacity 0), or shows it again,
   * for a plugin that draws the layer itself (Luxar's splats).  Not saved:
   * the state keeps the opacity the layer had, and a change to it while
   * hidden (an undo, the opacity slider) becomes the opacity it returns to.
   * A segmentation layer's segments are shown as a temporary set naming no
   * object instead (see `hiddenSegments`), and an annotation layer, which
   * has no opacity, is left out of the views (./wipe.ts).
   */
  hideDrawing(name: string, hide: boolean): void {
    if (this.managed(name)?.layer?.type === "annotation" || (!hide && this.annotationsHidden.has(name))) {
      if (hide) this.annotationsHidden.add(name);
      else this.annotationsHidden.delete(name);
      this.wipeLayer(name, hide ? "hidden" : undefined);
      return;
    }
    if (this.segmentationLayer(name) !== undefined || this.hiddenSegments.has(name)) {
      this.hideSegmentDrawing(name, hide);
      return;
    }
    const known = this.hiddenDrawing.get(name);
    if (!hide) {
      if (known === undefined) return;
      known.off();
      this.hiddenDrawing.delete(name);
      const opacity = this.opacityOf(name);
      if (opacity !== undefined) opacity.value = known.value;
      return;
    }
    const opacity = this.opacityOf(name);
    if (opacity === undefined || known?.target === opacity) return;
    // A layer made afresh (its sources changed) is hidden again, keeping the opacity it had.
    known?.off();
    const json = known !== undefined ? known.json : (this.managed(name)?.toJSON() as Json | undefined)?.opacity;
    const entry = { value: known !== undefined && opacity.value === 0 ? known.value : opacity.value, json, off: () => {}, target: opacity as object };
    this.hiddenDrawing.set(name, entry);
    const rezero = () => {
      const now = this.opacityOf(name);
      if (now === undefined || now.value === 0) return;
      entry.value = now.value;
      entry.json = now.value;
      now.value = 0;
    };
    entry.off = opacity.changed.add(rezero);
    opacity.value = 0;
  }

  /** Layers drawn only right of a line in the sections (./wipe.ts). */
  private readonly wipes = new Wipes((name) => (this.managed(name)?.layer?.renderLayers ?? []) as unknown as WipeTarget[]);
  private wipesFollowed = false;
  /** Annotation layers a plugin hides. */
  private readonly annotationsHidden = new Set<string>();

  /**
   * Draws a layer only from `at` (0 to 1 across each section) to the right,
   * for a while (a plugin's before and after), or whole again with
   * undefined.  Not saved in the link; by name, so it holds while the layer
   * is made afresh (its source changed).
   */
  wipeLayer(name: string, at: Wipe | undefined): void {
    if (!this.wipesFollowed) {
      this.wipesFollowed = true;
      this.viewer.display.updateStarted.add(() => {
        if (this.wipes.any) this.wipes.apply();
      });
    }
    this.wipes.set(name, at);
  }

  /**
   * Changes how an image layer is drawn in place, as its own controls do
   * (setState makes a layer whose specification changed afresh, which
   * reads and draws it again from nothing): see the SDK's
   * ViewerApi.setImageLook.
   */
  setImageLook(name: string, look: { shader?: string | null; opacity?: number | null; controls?: Json }): boolean {
    const layer = this.managed(name)?.layer;
    if (!(layer instanceof ImageUserLayer)) return false;
    if (look.shader === null) layer.fragmentMain.reset();
    else if (look.shader !== undefined) layer.fragmentMain.value = look.shader;
    if (look.opacity === null) layer.opacity.reset();
    else if (look.opacity !== undefined) layer.opacity.value = look.opacity;
    if (look.controls !== undefined) layer.shaderControlState.restoreState({ ...((layer.shaderControlState.toJSON() as Json | undefined) ?? {}), ...look.controls });
    return true;
  }

  private opacityOf(name: string): { value: number; changed: { add(f: () => void): () => void } } | undefined {
    const layer = this.managed(name)?.layer as unknown as { opacity?: { value: number; changed: { add(f: () => void): () => void } } } | null | undefined;
    return typeof layer?.opacity?.value === "number" ? layer.opacity : undefined;
  }

  /**
   * Restores a whole Neuroglancer state, changing only what differs.  Keys
   * absent from `ng` return to their defaults; layers are matched by name
   * and kept when unchanged (see the fork's incremental layer restore), so
   * undo, redo and switching scenes do not reload data.
   */
  setState(ng: Json): void {
    // Saved with x, y and z shown, it is as if they were set here.
    this.xyzOurs = String(ng.displayDimensions ?? "x,y,z") === "x,y,z";
    const { state } = this.viewer;
    // A segmentation layer whose drawing a plugin hides, restored with the
    // notSelectedAlpha getState saved for it, is restored as it is now (0):
    // the same specification, so the layer is kept, not made afresh (which
    // would drop a plugin's temporary visible set).  Copies: `ng` may be a
    // state kept for undo.
    if (this.hiddenFaint.size > 0 && Array.isArray(ng.layers)) {
      ng = {
        ...ng,
        layers: (ng.layers as Json[]).map((layer) => {
          const faint = this.hiddenFaint.get(String(layer.name));
          if (faint === undefined || layer.notSelectedAlpha === undefined || layer.notSelectedAlpha !== faint.json) return layer;
          const copy = { ...layer };
          delete copy.notSelectedAlpha;
          return copy;
        }),
      };
    }
    // Backgrounds set for a while stay over the state's own (the state restored has the ones saved).
    this.backgrounds.under(() => {
      for (const [key, child] of state.children) {
        if (Object.prototype.hasOwnProperty.call(ng, key) && ng[key] !== undefined) continue;
        if (key === "layers") child.restoreState([]);
        else child.reset();
      }
      // Restoring the dimensions or the layout makes every panel anew, whatever they say (the dimensions are
      // unsettled for a moment): only when they differ, or a camera move, written frame by frame, would rebuild
      // the views at each frame.  The layout last, once the layers it may name are there.
      const { dimensions, layout: given, ...rest } = ng;
      // Views with layers of their own hold those layers: right for the layers there are, and made again when a
      // layer is made afresh, or they would go on showing the old one.
      let layout = given;
      const before = new Set(this.viewer.layerManager.managedLayers);
      if (isGrouped(given)) {
        const had = new Set([...before].map((l) => l.name));
        const names = (Array.isArray(ng.layers) ? (ng.layers as Json[]) : []).map((l) => String(l.name));
        const same = JSON.stringify(this.viewer.layout.toJSON()) === JSON.stringify(given);
        layout = settleLayout(given, names, same ? names.filter((n) => !had.has(n)) : []);
      }
      const differs = (key: string, value: unknown) => value !== undefined && JSON.stringify(state.children.get(key)?.toJSON()) !== JSON.stringify(value);
      state.restoreState(differs("dimensions", dimensions) ? { dimensions, ...rest } : rest);
      const afresh = isGrouped(layout) && this.viewer.layerManager.managedLayers.some((l) => !before.has(l));
      if (afresh || differs("layout", layout)) state.restoreState({ layout });
    });
    // Layers whose drawing a plugin hides stay hidden (their layer objects may be new).
    for (const [name, hidden] of [...this.hiddenDrawing]) {
      const opacity = this.opacityOf(name);
      hidden.off();
      this.hiddenDrawing.delete(name);
      if (opacity !== undefined) this.hideDrawing(name, true);
    }
  }

  /**
   * Asks again for what could not be read, in the layers whose source's
   * address contains `within` (all of them by default); returns how many
   * sources were opened again (see src/engine/kept.ts).
   */
  reopenFailed(within = ""): number {
    const sources = this.viewer.layerManager.managedLayers.flatMap((managed) => managed.layer?.dataSources ?? []);
    return reopenFailed(sources, keptBy(this.viewer.chunkManager), within);
  }

  /** Reads the pieces of the images whose address contains `url` again: those shown, and those that failed. */
  reloadData(url: string): void {
    readAgain(keptBy(this.viewer.chunkManager), url);
  }

  /** Opens an image's sources again in their layers, its description read anew. */
  reopen(source: string): number {
    const sources = this.viewer.layerManager.managedLayers.flatMap((managed) => managed.layer?.dataSources ?? []);
    return reopen(sources, keptBy(this.viewer.chunkManager), source);
  }

  onStateChanged(callback: () => void): Disposer {
    this.stateListeners.add(callback);
    const off = this.viewer.state.changed.add(
      deferred(() => {
        if (this.held > 0) this.missedChanges = true;
        else callback();
      }),
    );
    return () => {
      off();
      this.stateListeners.delete(callback);
    };
  }

  private readonly stateListeners = new Set<() => void>();
  private held = 0;
  private missedChanges = false;

  /**
   * Keeps state changes from the workspace's listeners (each would be an
   * undo step and a new address) until the returned function is called,
   * which tells them once if anything changed: a capture moves the view
   * frame by frame and puts it back.
   */
  holdStateChanges(): () => void {
    this.held++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.held > 0 || !this.missedChanges) return;
      this.missedChanges = false;
      for (const listener of this.stateListeners) {
        try {
          listener();
        } catch (e) {
          console.error("ngplatform listener failed", e);
        }
      }
    };
  }

  // ------------------------------------------------------------ layers

  private managed(name: string): ManagedUserLayer | undefined {
    return this.viewer.layerManager.getLayerByName(name);
  }

  layers(): LayerInfo[] {
    return this.viewer.layerManager.managedLayers.map((managed) => ({
      name: managed.name,
      type: managed.layer?.type ?? "new",
      visible: managed.visible,
      archived: managed.archived,
      sources: layerSources(managed),
      ...(managed.layer?.dataSources.some((d) => d.spec.transformSource !== undefined) ? { bent: true } : {}),
      ready: managed.isReady() === true,
      error: layerError(managed),
    }));
  }

  /**
   * An object that changes whenever the layer named `name` is replaced or
   * changes type, so mounted controls know to mount again.
   */
  layerToken(name: string): object | undefined {
    return this.managed(name)?.layer ?? undefined;
  }

  /** Changes whenever a layer, or the list of layers, changes; not when the view moves (see ViewerApi.layersGeneration). */
  layersGeneration(): number {
    const lm = this.viewer.layerManager;
    return lm.layersChanged.count + lm.specificationChanged.count + lm.readyStateChanged.count;
  }

  /** One top-level key of the state, without writing out the layers (see ViewerApi.statePart). */
  statePart(key: string): unknown {
    if (key === "layers" || key === "crossSectionBackgroundColor") return (this.getState() as Json)[key];
    const child = this.viewer.state.children.get(key) as { toJSON?(): unknown } | undefined;
    return child?.toJSON?.();
  }

  /** A layer's specification, as it would appear in the state's layer list. */
  layerSpec(name: string): Json | undefined {
    return this.managed(name)?.toJSON() as Json | undefined;
  }

  onLayersChanged(callback: () => void): Disposer {
    const lm = this.viewer.layerManager;
    const run = deferred(callback);
    const a = lm.layersChanged.add(run);
    const b = lm.readyStateChanged.add(run);
    const c = lm.specificationChanged.add(run);
    return () => {
      a();
      b();
      c();
    };
  }

  /** Adds one layer, leaving every other layer untouched. */
  addLayer(spec: Json, options: { index?: number; select?: boolean } = {}): string {
    const lm = this.viewer.layerManager;
    const requested = typeof spec.name === "string" && spec.name !== "" ? spec.name : "layer";
    const name = lm.getUniqueLayerName(requested);
    const managed = new ManagedUserLayer(name, this.viewer.layerSpecification);
    this.viewer.layerSpecification.add(managed, options.index);
    // Views with layers of their own show a new one too.
    const views = this.groupViewers();
    for (const view of views) view.layerSpecification.add(managed.addRef());
    // The last layer's removal took the last view with it.
    if (views.length === 0 && this.viewer.layout.container.component instanceof StackLayoutComponent) this.setLayout("4panel-alt");
    initializeLayerFromSpecShowErrorStatus(managed, { ...spec, name });
    if (options.select) this.selectLayer(name);
    return name;
  }

  removeLayer(name: string): void {
    const managed = this.managed(name);
    if (managed !== undefined) deleteLayer(managed);
  }

  renameLayer(name: string, newName: string): string | undefined {
    const managed = this.managed(name);
    if (managed === undefined) return undefined;
    changeLayerName(managed, newName);
    return managed.name;
  }

  setLayerVisible(name: string, visible: boolean): void {
    this.managed(name)?.setVisible(visible);
  }

  /** Moves a layer to `index` in the layer list (draw order). */
  moveLayer(name: string, index: number): void {
    const lm = this.viewer.layerManager;
    const managed = this.managed(name);
    if (managed === undefined) return;
    lm.reorderManagedLayer(lm.managedLayers.indexOf(managed), Math.max(0, Math.min(index, lm.managedLayers.length - 1)));
  }

  selectedLayer(): string | undefined {
    return this.viewer.selectedLayer.layer?.name;
  }

  /**
   * Makes `name` the selected layer: the one tools and annotation act on.
   * Its controls show in the platform's inspector, never inside the viewer.
   */
  selectLayer(name: string | undefined): void {
    const selected = this.viewer.selectedLayer;
    if (name === undefined) {
      selected.layer = undefined;
      return;
    }
    const managed = this.managed(name);
    if (managed !== undefined && selected.layer !== managed) selected.layer = managed;
  }

  onSelectionChanged(callback: () => void): Disposer {
    return this.viewer.selectedLayer.changed.add(deferred(callback));
  }

  // ---------------------------------------------------------- pointer

  cursor(): CursorInfo {
    const { mouseState, coordinateSpace } = this.viewer;
    const space = coordinateSpace.value;
    let values: Record<string, unknown> = {};
    try {
      values = this.viewer.layerSelectedValues.toJSON();
    } catch {
      values = {};
    }
    return {
      active: mouseState.active,
      position: Array.from(mouseState.position),
      names: [...space.names],
      units: [...space.units],
      scales: Array.from(space.scales),
      values,
    };
  }

  /** Whether a layer's voxels are colours packed in one number (its shader unpacks them). */
  isColour(name: string): boolean {
    const layer = this.managed(name)?.layer;
    return layer instanceof ImageUserLayer && layer.fragmentMain.value === RGB_SHADER;
  }

  onCursorChanged(callback: () => void): Disposer {
    return this.viewer.mouseState.changed.add(deferred(callback));
  }

  // -------------------------------------------------------- navigation

  navigation(): NavigationInfo {
    const v = this.viewer;
    const space = v.coordinateSpace.value;
    return {
      names: [...space.names],
      units: [...space.units],
      scales: Array.from(space.scales),
      position: Array.from(v.position.value),
      crossSectionScale: v.crossSectionScale.value,
      projectionScale: v.projectionScale.value,
      layout: this.layout(),
    };
  }

  onNavigationChanged(callback: () => void): Disposer {
    const v = this.viewer;
    const run = deferred(callback);
    const offs = [
      v.navigationState.changed.add(run),
      v.perspectiveNavigationState.changed.add(run),
      v.coordinateSpace.changed.add(run),
      v.layout.changed.add(run),
    ];
    return () => offs.forEach((off) => off());
  }

  setPosition(position: number[]): void {
    const { position: pos } = this.viewer;
    const value = new Float32Array(pos.value);
    position.forEach((x, i) => {
      if (i < value.length && Number.isFinite(x)) value[i] = x;
    });
    pos.value = value;
  }

  /**
   * A layer's local dimensions (those its sources name `t'`, out of the
   * global ones) and its position along them, in their coordinates;
   * undefined until the layer has loaded.
   */
  localPosition(name: string): { names: string[]; scales: number[]; units: string[]; position: number[] } | undefined {
    const layer = this.managed(name)?.layer;
    if (layer === null || layer === undefined) return undefined;
    const space = layer.localCoordinateSpace.value;
    if (!space.valid) return undefined;
    return { names: [...space.names], scales: Array.from(space.scales), units: [...space.units], position: Array.from(layer.localPosition.value) };
  }

  /** Moves a layer's local position (NaN leaves a dimension where it is). */
  setLocalPosition(name: string, position: number[]): void {
    const layer = this.managed(name)?.layer;
    if (layer === null || layer === undefined) return;
    const pos = layer.localPosition;
    const value = new Float32Array(pos.value);
    position.forEach((x, i) => {
      if (i < value.length && Number.isFinite(x)) value[i] = x;
    });
    pos.value = value;
  }

  /** Multiplies the 2D and 3D zoom (a scale is the size of one screen pixel). */
  zoom(factor: number): void {
    const v = this.viewer;
    v.crossSectionScale.value *= factor;
    v.projectionScale.value *= factor;
  }

  setScales(crossSection?: number, projection?: number): void {
    const v = this.viewer;
    if (crossSection !== undefined && crossSection > 0) v.crossSectionScale.value = crossSection;
    if (projection !== undefined && projection > 0) v.projectionScale.value = projection;
  }

  /**
   * Centres the view on the data and zooms the sections and the 3D view to
   * show all of it.
   */
  fitToData(): void {
    const v = this.viewer;
    const space = v.coordinateSpace.value;
    if (!space.valid || space.rank === 0) return;
    v.position.reset();
    v.position.snapToVoxel();
    v.projectionScale.reset();
    v.projectionScale.handleCoordinateSpaceChanged();
    // The largest extent across the displayed axes, in canonical voxels (the zoom's unit).
    const { canonicalVoxelFactors, displayDimensionIndices } = v.navigationState.displayDimensionRenderInfo.value;
    const { lowerBounds, upperBounds } = space.bounds;
    let extent = 0;
    canonicalVoxelFactors.forEach((factor, i) => {
      const dim = displayDimensionIndices[i];
      if (dim !== -1) extent = Math.max(extent, (upperBounds[dim] - lowerBounds[dim]) * factor);
    });
    const panel = this.host.parentElement?.querySelector<HTMLElement>(".neuroglancer-rendered-data-panel");
    const pixels = Math.max(160, Math.min(panel?.clientWidth ?? 400, panel?.clientHeight ?? 400));
    const scale = (extent * 1.1) / pixels;
    if (Number.isFinite(scale) && scale > 0) v.crossSectionScale.value = scale;
  }

  /** Fits the view to the data (fitToData) once layer `name` has loaded. */
  fitWhenLoaded(name: string): void {
    this.whenLoaded(name, () => this.viewer.coordinateSpace.value.valid, () => this.fitToData());
  }

  /**
   * Sets an image layer's contrast from its source's channel metadata (OME's
   * omero window) once it has loaded, unless its shader or contrast is set.
   */
  contrastWhenLoaded(name: string): void {
    this.whenLoaded(name, () => true, async () => {
      const layer = this.managed(name)?.layer;
      if (!(layer instanceof ImageUserLayer)) return;
      const chosen = () => {
        const { shader, shaderControls } = layer.toJSON() as Json;
        return shader !== undefined || (shaderControls as Json | undefined)?.normalized !== undefined;
      };
      if (chosen()) return;
      const spec = layer.toJSON() as Json;
      // A colour image packed one uint32 a voxel (this app's TIFF and NIfTI stores say so): unpacked to RGB.
      const packed = await packedColour(spec);
      // Meanwhile the engine may have made a layer of each channel, with its own colour and contrast.
      if (chosen()) return;
      if (packed) {
        // The shader is still the default: the spec has none.
        layer.fragmentMain.value = RGB_SHADER;
        return;
      }
      const load = layer.dataSources[0]?.loadState;
      const channel = load !== undefined && load.error === undefined ? load.dataSource.channelMetadata?.channels?.[0] : undefined;
      if (channel?.range === undefined) return;
      layer.shaderControlState.restoreState({ ...((layer.toJSON() as Json).shaderControls as Json | undefined), normalized: { range: Array.from(channel.range), ...(channel.window ? { window: Array.from(channel.window) } : {}) } });
    });
  }

  /**
   * Neuroglancer sets an image whose type it finds out up as one channel of
   * several: at full opacity, added to what lies under it, so that two scans
   * add up to white.  One with a single channel is drawn over the others
   * instead, as one opened by its type is.
   */
  overWhenLoaded(name: string): void {
    const managed = this.managed(name);
    if (managed === undefined) return;
    const { display, layerManager } = this.viewer;
    const off = display.multiChannelSetupFinished.add(() => {
      // (Said before the last of the setting up: after it.)
      setTimeout(() => {
        const { layer } = managed;
        if (done || !(layer instanceof ImageUserLayer)) return;
        finish();
        const url = layer.dataSources[0]?.spec.url;
        const channels = layerManager.managedLayers.filter((l) => l.layer instanceof ImageUserLayer && l.layer.dataSources[0]?.spec.url === url && l.name.startsWith(name));
        if (channels.length !== 1 || layer.blendMode.toJSON() !== "additive") return;
        layer.blendMode.reset();
        layer.opacity.reset();
      }, 0);
    });
    let done = false;
    const timer = setTimeout(() => finish(), 120_000);
    const finish = () => {
      done = true;
      clearTimeout(timer);
      off();
    };
  }

  /**
   * Draws a new image or segmentation layer's bounding box in the view's
   * outline grey (--view-outline) once it has loaded and its type is known,
   * unless its annotation colour is set.  For layers the platform adds, not
   * those a link carries (src/core/view_defaults.ts).
   */
  outlineWhenLoaded(name: string): void {
    this.whenLoaded(name, () => true, () => {
      const layer = this.managed(name)?.layer;
      if (!(layer instanceof ImageUserLayer || layer instanceof SegmentationUserLayer)) return;
      if ((layer.toJSON() as Json).annotationColor !== undefined) return;
      layer.annotationDisplayState.color.restoreState(VIEW_OUTLINE);
    });
  }

  /** What gives a label image its table, in the app (src/ui/default_tables.ts). */
  giveTable: ((name: string) => void) | undefined;

  tableWhenLoaded(name: string): void {
    this.whenLoaded(name, () => true, () => {
      if (this.plainLabels(name)) this.giveTable?.(name);
    });
  }

  /** Whether a layer is a segmentation with no table, names or colours of its own. */
  plainLabels(name: string): boolean {
    const layer = this.segmentationLayer(name);
    if (layer === undefined || layerLookupSource(layer) !== undefined) return false;
    const { segmentPropertyMap, segmentStatedColors, segmentDefaultColor } = layer.displayState as unknown as { segmentPropertyMap: { value: unknown }; segmentStatedColors: { value: { size: number } }; segmentDefaultColor: { value: unknown } };
    return segmentPropertyMap.value === undefined && segmentStatedColors.value.size === 0 && segmentDefaultColor.value === undefined;
  }

  /** Runs `run` once layer `name` is ready and `also` holds, if within `timeout` ms. */
  private whenLoaded(name: string, also: () => boolean, run: () => void | Promise<void>, timeout = 120_000): void {
    const v = this.viewer;
    const offs: Disposer[] = [];
    let done = false;
    const finish = () => {
      done = true;
      offs.forEach((off) => off());
    };
    const check = () => {
      if (done) return;
      const managed = this.managed(name);
      if (managed === undefined) return finish();
      if (managed.isReady() !== true || !also()) return;
      finish();
      void run();
    };
    const timer = setTimeout(finish, timeout);
    offs.push(v.layerManager.readyStateChanged.add(check), v.layerManager.layersChanged.add(check), v.coordinateSpace.changed.add(check), () => clearTimeout(timer));
    check();
  }

  /** Back to the standard views: the panels as their convention shows them, the 3-D view as its standard (`standardView`). */
  resetOrientation(): void {
    this.viewer.navigationState.pose.orientation.reset();
    const standard = standardView(this.appliedConvention);
    const orientation = this.viewer.perspectiveNavigationState.pose.orientation;
    if (standard === undefined) orientation.reset();
    else orientation.restoreState(standard);
  }

  /**
   * Which way up the cross-section panels show the data (see anatomical.ts):
   * a choice remembered in this browser, or "auto": as Freeview does
   * (radiological) for anatomy in RAS, as Neuroglancer does otherwise.
   */
  panelConvention(): { preference: PanelConvention | "auto"; applied: PanelConvention } {
    return { preference: this.panelPreference, applied: this.appliedConvention };
  }

  setPanelConvention(preference: PanelConvention | "auto"): void {
    this.panelPreference = preference;
    try {
      localStorage.setItem(PANEL_CONVENTION_KEY, preference);
    } catch {
      // Not remembered; it still applies now.
    }
    this.applyPanelConvention();
  }

  private panelPreference: PanelConvention | "auto" = readPanelPreference();

  /** Whether the 3-D view keeps turning after a drag (see momentum.ts); remembered in the browser. */
  get momentum(): boolean {
    return this.momentumOn;
  }

  set momentum(on: boolean) {
    this.momentumOn = on;
    try {
      localStorage.setItem(MOMENTUM_KEY, on ? "on" : "off");
    } catch {
      // Not remembered; it still applies now.
    }
  }

  private momentumOn = readMomentum();
  private appliedConvention: PanelConvention = "neuroglancer";

  /**
   * Shows x, y and z, in that order, when the space has them: OME-Zarr
   * images list their axes z, y, x (slowest first), and a scene whose first
   * data is one would otherwise show the z-y plane in the panel named xy,
   * and the anatomical orientation (applyPanelConvention) would not apply.
   * Left alone when the scene chose its display dimensions itself.
   */
  private preferXyz(): void {
    const space = this.viewer.coordinateSpace.value;
    const display = this.viewer.displayDimensions;
    if (!space.valid) return;
    const { displayRank, displayDimensionIndices } = display.value;
    const shown = Array.from(displayDimensionIndices.slice(0, displayRank)).map((i) => space.names[i]);
    if (!wantsXyz(space.names, shown, display.toJSON() as string[] | undefined, this.xyzOurs)) return;
    this.xyzOurs = true;
    display.restoreState(["x", "y", "z"]);
  }

  /** The scene's shown axes were set by `preferXyz`, not by the scene. */
  private xyzOurs = false;

  private applyPanelConvention(): void {
    const space = this.viewer.coordinateSpace.value;
    const want: PanelConvention =
      this.panelPreference !== "auto"
        ? this.panelPreference
        : space.valid && looksAnatomical(space.names, Array.from(space.scales), space.units, Array.from(space.bounds.upperBounds, (b, i) => b - space.bounds.lowerBounds[i]))
          ? "radiological"
          : "neuroglancer";
    if (want === this.appliedConvention) return;
    // The 3-D view as the convention before left it (not turned since, nor set by a link): this one's standard view.
    const orientation = this.viewer.perspectiveNavigationState.pose.orientation;
    const was = standardView(this.appliedConvention) ?? [0, 0, 0, 1];
    if (Array.from(orientation.orientation).every((v, i) => Math.abs(v - was[i]) < 1e-6)) {
      const standard = standardView(want);
      if (standard === undefined) orientation.reset();
      else orientation.restoreState(standard);
    }
    this.appliedConvention = want;
    const rotations = panelRotations(want);
    for (const axes of ["xy", "xz", "yz"] as const) {
      const q = rotations[axes];
      setNamedPanelOrientation(axes, q === undefined ? undefined : (Float32Array.from(q) as unknown as Parameters<typeof setNamedPanelOrientation>[1]));
    }
    // Panels take their rotation when made: make the layout again.
    const layout = this.viewer.layout.toJSON();
    this.viewer.layout.restoreState(layout === "3d" ? "xy" : "3d");
    this.viewer.layout.restoreState(layout);
  }

  layout(): string {
    const layout = this.viewer.layout.toJSON();
    return typeof layout === "string" ? layout : "custom";
  }

  setLayout(layout: string): void {
    this.viewer.layout.restoreState(layout);
  }

  /** The views that have layers of their own (scenes side by side), in order; none in an ordinary layout. */
  private groupViewers(): LayerGroupViewer[] {
    const walk = (component: unknown): LayerGroupViewer[] =>
      component instanceof LayerGroupViewer ? [component] : component instanceof StackLayoutComponent ? [...component].flatMap((c) => walk(c.component)) : [];
    return walk(this.viewer.layout.container.component);
  }

  groupViews(): GroupView[] {
    return this.groupViewers().map((view) => {
      const { position, crossSectionOrientation, crossSectionScale, projectionOrientation, projectionScale } = view.viewerNavigationState;
      const links = [position, crossSectionOrientation, crossSectionScale, projectionOrientation, projectionScale].map((l) => l.link);
      return {
        element: view.element,
        layers: view.layerManager.managedLayers.map((l) => l.name),
        link: NavigationLinkType[position.link.value].toLowerCase() as ViewLink,
        setLink: (to) => {
          for (const link of links) link.value = NavigationLinkType[to.toUpperCase() as "LINKED" | "RELATIVE" | "UNLINKED"];
        },
      };
    });
  }

  /** Display switches the platform shows as checkboxes. */
  private viewOptionTrackables() {
    const v = this.viewer;
    return {
      showAxisLines: v.showAxisLines,
      showScaleBar: v.showScaleBar,
      showSlices: v.showPerspectiveSliceViews,
      showDefaultAnnotations: v.showDefaultAnnotations,
      wireFrame: v.wireFrame,
      enableAdaptiveDownsampling: v.enableAdaptiveDownsampling,
    };
  }

  viewOptions(): Record<string, boolean> {
    return Object.fromEntries(Object.entries(this.viewOptionTrackables()).map(([k, t]) => [k, t.value]));
  }

  /** The views' defaults for a new, empty viewer (src/core/view_defaults.ts): a near-black margin around the sections. */
  applyViewDefaults(): void {
    this.backgrounds.under(() => this.viewer.crossSectionBackgroundColor.restoreState(VIEW_MARGIN));
  }

  setViewOption(key: string, value: boolean): void {
    const trackable = (this.viewOptionTrackables() as Record<string, { value: boolean }>)[key];
    if (trackable !== undefined) trackable.value = value;
  }

  /** Runs one of Neuroglancer's named viewer actions, e.g. "toggle-axis-lines". */
  action(name: string): void {
    this.viewer.element.dispatchEvent(new CustomEvent(`action:${name}`, { bubbles: true, cancelable: true }));
  }

  // ----------------------------------------- Neuroglancer widgets, docked

  /**
   * Mounts a layer's settings (Source, Render, Segments, Annotations…,
   * whatever its type offers) into `host`, as the platform's own inspector;
   * the tabs in `without` are left out.
   */
  mountLayerControls(host: HTMLElement, name: string, without: readonly string[] = []): Disposer {
    const userLayer = this.managed(name)?.layer;
    if (userLayer == null) return () => {};
    return mountInspector(host, userLayer, without);
  }

  /** Mounts a layer's data sources (its Source tab's contents) into `host` on their own. */
  mountLayerSource(host: HTMLElement, name: string): Disposer {
    const userLayer = this.managed(name)?.layer;
    if (userLayer == null) return () => {};
    return mountSource(host, userLayer);
  }

  // ----------------------------------------------------- segment state

  private segmentationLayer(name: string): SegmentationUserLayer | undefined {
    const layer = this.managed(name)?.layer;
    return layer instanceof SegmentationUserLayer ? layer : undefined;
  }

  /**
   * A segmentation layer's segment properties (numeric columns and tags), as
   * plain arrays, once its source has supplied them.
   */
  segmentProperties(name: string): SegmentProperties | undefined {
    const map = this.segmentationLayer(name)?.displayState.segmentPropertyMap.value;
    const inline = map?.segmentPropertyMap.inlineProperties;
    if (map === undefined || inline === undefined) return undefined;
    return {
      ids: inline.ids,
      numeric: map.numericalProperties.map((p) => ({
        id: p.id,
        description: p.description,
        values: p.values,
        min: Number(p.bounds[0]),
        max: Number(p.bounds[1]),
      })),
      text: inline.properties.flatMap((p) => (p.type === "string" || p.type === "label" || p.type === "description" ? [{ id: p.id, description: p.description, values: p.values }] : [])),
      tags:
        map.tags === undefined
          ? undefined
          : { names: map.tags.tags, descriptions: map.tags.tagDescriptions, values: map.tags.values },
    };
  }

  /** Calls back when a layer's segment properties arrive or change. */
  onSegmentPropertiesChanged(name: string, callback: () => void): Disposer {
    let current: Disposer | undefined;
    let layer: SegmentationUserLayer | undefined;
    const run = deferred(callback);
    const bind = () => {
      const next = this.segmentationLayer(name);
      if (next === layer) return;
      current?.();
      layer = next;
      current = next?.displayState.segmentPropertyMap.changed.add(run);
      run();
    };
    const off = this.viewer.layerManager.layersChanged.add(bind);
    bind();
    return () => {
      off();
      current?.();
    };
  }

  /** The `lut://` source naming a segmentation layer's lookup table, if it has one. */
  lookupTable(name: string): string | undefined {
    const layer = this.segmentationLayer(name);
    return layer && layerLookupSource(layer);
  }

  /** Gives a segmentation layer a lookup table, as its Display tab does (see lookup_tables.ts). */
  async setLookupTable(name: string, url: string | undefined): Promise<void> {
    const layer = this.segmentationLayer(name);
    if (layer === undefined) throw new Error(`${name} is not a segmentation layer`);
    await applyLookupTable(layer, url);
  }

  /**
   * Temporary visible sets plugins asked for (`setTemporaryVisibleSegments`),
   * with the layer state each was set on: a layer made afresh forgets its
   * set, as Neuroglancer's own does.
   */
  private readonly temporarySegments = new Map<string, { group: object; ids: BigUint64Array; set?: Set<bigint> }>();
  /**
   * Segmentation layers whose own drawing a plugin hides (Luxar draws them),
   * with the layer state it was hidden on: their segments are shown as a
   * temporary set naming no object, which Neuroglancer neither draws nor
   * reads chunks for, while `visibleSegments` still says what they show.
   */
  private readonly hiddenSegments = new Map<string, object | undefined>();
  /** Called when a layer's claimed temporary set changes (listeners of `onSegmentsChanged`). */
  private readonly segmentListeners = new Map<string, Set<() => void>>();

  /**
   * Shows only `ids` in a segmentation layer, through its temporary visible
   * set: not saved in the state, so a filter result never bloats the link.
   * `undefined` returns the layer to its ordinary visible segments.  While
   * the layer's drawing is hidden (`hideDrawing`) the set is kept and
   * reported by `visibleSegments`, and shown when the drawing is.
   */
  setTemporaryVisibleSegments(name: string, ids: BigUint64Array | undefined): void {
    const group = this.segmentationLayer(name)?.displayState.segmentationGroupState.value;
    if (group === undefined) return;
    if (ids === undefined) this.temporarySegments.delete(name);
    else this.temporarySegments.set(name, { group, ids: BigUint64Array.from(ids) });
    this.applySegments(name);
    for (const listener of this.segmentListeners.get(name) ?? []) listener();
  }

  /** Colours plugins gave segments for a while, over the layer's own (./segment_colours.ts). */
  private readonly temporaryColours = new TemporarySegmentColours((name) => this.segmentationLayer(name)?.displayState.segmentationColorGroupState.value as unknown as ColourGroup | undefined);

  setTemporarySegmentColours(name: string, colours: SegmentColours | undefined): void {
    this.temporaryColours.set(name, colours);
  }

  /** A segmentation layer's own segment colours, without a plugin's temporary ones. */
  ownSegmentColours(group: object): Iterable<[bigint, bigint]> {
    return this.temporaryColours.own(group as ColourGroup) ?? (group as ColourGroup).segmentStatedColors;
  }

  /**
   * Lights a segment up as the mouse over it does (until the mouse next
   * moves over a view), and brings it to the centre where Neuroglancer knows
   * its place (it has a mesh); says whether it did.
   */
  showSegment(name: string, id: bigint): boolean {
    const layer = this.segmentationLayer(name);
    if (layer === undefined) return false;
    const at = () => Array.from(this.viewer.position.value);
    const before = at();
    layer.moveToSegment(id);
    layer.displayState.segmentSelectionState.set(id);
    return at().some((v, i) => v !== before[i]);
  }

  /** Puts a layer's temporary visible set as it should be: none, a plugin's set, or (hidden) no object. */
  private applySegments(name: string): void {
    const group = this.segmentationLayer(name)?.displayState.segmentationGroupState.value;
    if (group === undefined) return;
    const claim = this.temporarySegments.get(name);
    const hidden = this.hiddenSegments.has(name);
    if (hidden) this.hiddenSegments.set(name, group);
    const ids = hidden ? HIDDEN_SEGMENTS : claim?.group === group ? claim.ids : undefined;
    group.temporaryVisibleSegments.clear();
    if (ids === undefined) {
      group.useTemporaryVisibleSegments.value = false;
      return;
    }
    // Sized once for the whole set (here and in the workers' copies): adding
    // hundreds of thousands of ids to a table that grows as it fills
    // rehashes it again and again.
    const set = group.temporaryVisibleSegments;
    set.reserve(Math.ceil(ids.length / set.hashTable.loadFactor));
    set.add(ids);
    group.useTemporaryVisibleSegments.value = true;
  }

  /** Hides a segmentation layer's drawing or shows it again (see `hiddenSegments`). */
  private hideSegmentDrawing(name: string, hide: boolean): void {
    if (hide === this.hiddenSegments.has(name)) {
      // Hidden already: again only on a layer made afresh.
      const group = this.segmentationLayer(name)?.displayState.segmentationGroupState.value;
      if (!hide || group === undefined || this.hiddenSegments.get(name) === group) return;
    }
    if (hide) this.hiddenSegments.set(name, undefined);
    else this.hiddenSegments.delete(name);
    this.applySegments(name);
    this.zeroNotSelected(name, hide);
  }

  /** Hides again the segmentation layers made afresh (an undo, a source changed) while hidden. */
  private rehideSegments(): void {
    for (const [name, group] of this.hiddenSegments) {
      const now = this.segmentationLayer(name)?.displayState.segmentationGroupState.value;
      if (now !== undefined && now !== group) this.applySegments(name);
      this.zeroNotSelected(name, true);
    }
  }

  /**
   * Segmentation layers whose drawing a plugin hides, with their
   * notSelectedAlpha as it was (its value, and as saved): Neuroglancer would
   * draw every object not chosen at that strength, the hidden temporary set
   * included, so it is kept at 0 meanwhile.  A change to it while hidden
   * (the "Opacity (off)" slider, an undo) becomes the value reported and
   * put back.
   */
  private readonly hiddenFaint = new Map<string, { value: number; json: Json[string]; off: () => void; target: object }>();

  private zeroNotSelected(name: string, hide: boolean): void {
    const known = this.hiddenFaint.get(name);
    const alpha = this.segmentationLayer(name)?.displayState.notSelectedAlpha;
    if (!hide) {
      if (known === undefined) return;
      known.off();
      this.hiddenFaint.delete(name);
      if (alpha !== undefined) alpha.value = known.value;
      return;
    }
    if (alpha === undefined || known?.target === alpha) return;
    // A layer made afresh: hidden again, keeping the value it had unless the new one says otherwise.
    known?.off();
    const keep = known !== undefined && alpha.value === 0;
    const json = keep ? known.json : (this.managed(name)?.toJSON() as Json | undefined)?.notSelectedAlpha;
    const entry = { value: keep ? known.value : alpha.value, json, off: () => {}, target: alpha as object };
    this.hiddenFaint.set(name, entry);
    let zeroing = false;
    const rezero = () => {
      if (zeroing) return;
      entry.value = alpha.value;
      entry.json = alpha.value;
      if (alpha.value === 0) return;
      zeroing = true;
      alpha.value = 0;
      zeroing = false;
    };
    entry.off = alpha.changed.add(rezero);
    zeroing = true;
    alpha.value = 0;
    zeroing = false;
  }

  /**
   * What a segmentation layer shows, as Neuroglancer would draw it (were its
   * drawing not hidden): every object (`all`: no segment chosen and
   * `ignoreNullVisibleSet`), or those `has` says.  The segments are a
   * plugin's temporary set when one is set, else the layer's own.
   */
  visibleSegments(name: string): VisibleSegments | undefined {
    const layer = this.segmentationLayer(name);
    if (layer === undefined) return undefined;
    const { displayState } = layer;
    const group = displayState.segmentationGroupState.value;
    const claim = this.temporarySegments.get(name);
    const ignoreNull = displayState.ignoreNullVisibleSet.value;
    // The layer's own, also while its drawing is hidden (and it is kept at 0).
    const notSelectedAlpha = this.hiddenFaint.get(name)?.value ?? displayState.notSelectedAlpha.value;
    if (claim !== undefined && claim.group === group) {
      const set = (claim.set ??= new Set(claim.ids));
      return { all: set.size === 0 && ignoreNull, size: set.size, has: (id) => set.has(id), ids: () => BigUint64Array.from(set), notSelectedAlpha };
    }
    // A temporary set Neuroglancer itself made (not ours to hide behind).
    const own = (!this.hiddenSegments.has(name) && group.useTemporaryVisibleSegments.value ? group.temporaryVisibleSegments : group.visibleSegments) as typeof group.visibleSegments & Iterable<bigint>;
    return { all: own.size === 0 && ignoreNull, size: own.size, has: (id) => own.has(id), ids: () => BigUint64Array.from(own), notSelectedAlpha };
  }

  /**
   * A segment's colour in a segmentation layer, as Neuroglancer colours it
   * (a colour stated for it, the layer's default colour, or the hash of its
   * id with the layer's seed), with the layer's saturation.  RGB, 0 to 1.
   */
  segmentColour(name: string, id: bigint): [number, number, number] | undefined {
    const layer = this.segmentationLayer(name);
    if (layer === undefined) return undefined;
    const ds = layer.displayState;
    const c = getBaseObjectColor(ds as unknown as Parameters<typeof getBaseObjectColor>[0], id, segmentColourScratch);
    const s = ds.saturation.value;
    return [c[0] * s + 1 - s, c[1] * s + 1 - s, c[2] * s + 1 - s];
  }

  /**
   * A Zarr Vectors layer's Colour by look as it draws now: its shader (the
   * one in effect, the default a store chose included, which the state
   * leaves out) and its low and high as last dragged; undefined when it
   * colours by segment or with a shader of its own.
   */
  colourLook(name: string): ColourByLook | undefined {
    const options = (this.segmentationLayer(name)?.displayState as unknown as { skeletonRenderingOptions?: { shader: { value: string }; shaderControlState: { toJSON(): unknown } } } | undefined)?.skeletonRenderingOptions;
    if (options === undefined) return undefined;
    return layerColourLook({ skeletonRendering: { shader: options.shader.value, shaderControls: options.shaderControlState.toJSON() } });
  }

  /**
   * Calls back when what a segmentation layer shows or how its segments are
   * coloured changes: its segments, a plugin's temporary set, the colours,
   * or the layer made afresh.
   */
  onSegmentsChanged(name: string, callback: () => void): Disposer {
    const run = deferred(callback);
    let bound: object | undefined;
    let offs: (() => void)[] = [];
    const unbind = () => {
      offs.forEach((off) => off());
      offs = [];
    };
    const bind = () => {
      const layer = this.segmentationLayer(name);
      const groupState = layer?.displayState.segmentationGroupState.value;
      const colours = layer?.displayState.segmentationColorGroupState.value;
      const token = layer === undefined ? undefined : [layer, groupState, colours];
      if (token !== undefined && bound !== undefined && (bound as unknown[]).every((v, i) => v === token[i])) return;
      unbind();
      bound = token;
      run();
      if (layer === undefined) return;
      const ds = layer.displayState;
      for (const signal of [
        groupState!.visibleSegments.changed,
        groupState!.temporaryVisibleSegments.changed,
        groupState!.useTemporaryVisibleSegments.changed,
        ds.ignoreNullVisibleSet.changed,
        ds.notSelectedAlpha.changed,
        ds.saturation.changed,
        colours!.segmentColorHash.changed,
        colours!.segmentStatedColors.changed,
        colours!.segmentDefaultColor.changed,
      ]) {
        offs.push(signal.add(run));
      }
      // The layer's group (a link to another layer's) changing.
      offs.push(ds.segmentationGroupState.changed.add(bind), ds.segmentationColorGroupState.changed.add(bind));
    };
    const lm = this.viewer.layerManager;
    const offLayers = [lm.layersChanged.add(bind), lm.readyStateChanged.add(bind), lm.specificationChanged.add(bind)];
    let listeners = this.segmentListeners.get(name);
    if (listeners === undefined) this.segmentListeners.set(name, (listeners = new Set()));
    listeners.add(run);
    bind();
    return () => {
      offLayers.forEach((off) => off());
      unbind();
      const set = this.segmentListeners.get(name);
      set?.delete(run);
      if (set?.size === 0) this.segmentListeners.delete(name);
    };
  }

  /** A layer's first source's transform (see the SDK's ViewerApi.layerTransform). */
  layerTransform(name: string): LayerTransformInfo | undefined {
    const loaded = this.loadedSource(name);
    if (loaded?.transform === undefined) return undefined;
    const info = transformInfo(loaded.transform, noUnitOf(loaded) !== undefined);
    const stored = loaded.dataSource?.subsources?.[0]?.subsource?.volume?.multiscale?.scales?.[0]?.metadata?.dimensionNames;
    if (stored?.length === info.rank && stored.every((n) => typeof n === "string" && n !== "")) info.input.stored = stored as string[];
    return info;
  }

  /** The type of a layer's voxels ("uint16"), once it has loaded; undefined for one without voxels. */
  voxelType(name: string): string | undefined {
    const type = this.loadedSource(name)?.dataSource?.subsources?.[0]?.subsource?.volume?.dataType;
    return type === undefined ? undefined : ["uint8", "int8", "uint16", "int16", "uint32", "int32", "uint64", "float32"][type];
  }

  /**
   * The step the pointer is in along each global dimension, by the number of
   * its middle: images of files have their voxels' middles at whole numbers
   * (the space's bounds then end in a half), others their corners.
   */
  pointerStep(): { name: string; value: string }[] | undefined {
    const { mouseState, coordinateSpace } = this.viewer;
    const { rank, names, bounds } = coordinateSpace.value;
    if (!mouseState.active || mouseState.position.length < rank) return undefined;
    return Array.from({ length: rank }, (_, i) => ({ name: names[i], value: String(stepAt(mouseState.position[i], bounds.lowerBounds[i])) }));
  }

  /** Each loaded source of a layer: where it is put, and what its own file says of its axes (src/core/image_units.ts). */
  sourceSpaces(name: string): SourceSpace[] {
    return (this.managed(name)?.layer?.dataSources ?? []).flatMap((source, index) => {
      const loaded = source.loadState as unknown as LoadedSourceLike | undefined;
      const own = loaded?.transform?.defaultTransform.inputSpace;
      if (own === undefined) return [];
      const noUnit = noUnitOf(loaded!);
      return [{ index, url: source.spec.url, transform: transformInfo(loaded!.transform!, noUnit !== undefined), stated: { scales: Array.from(own.scales), units: [...own.units] }, noUnit }];
    });
  }

  setLayerTransform(name: string, matrix: Float64Array): void {
    const t = this.transformOf(name);
    if (t !== undefined) t.transform = Float64Array.from(matrix);
  }

  private loadedSource(name: string): LoadedSourceLike | undefined {
    return this.viewer.layerManager.getLayerByName(name)?.layer?.dataSources[0]?.loadState as unknown as LoadedSourceLike | undefined;
  }

  private transformOf(name: string) {
    return this.loadedSource(name)?.transform;
  }

  /** A layer's resolution histogram for the cross-sections (image and segmentation layers). */
  private sliceHistogram(name: string): RenderScaleHistogramLike | undefined {
    const layer = this.managed(name)?.layer as { sliceViewRenderScaleHistogram?: RenderScaleHistogramLike } | null | undefined;
    return layer?.sliceViewRenderScaleHistogram;
  }

  /** The levels a histogram knows, finest first. */
  private static histogramLevels(h: RenderScaleHistogramLike): number[] {
    return [...(h.levels ?? h.spatialScales.keys())].filter(Number.isFinite).sort((a, b) => a - b);
  }

  /**
   * Where a layer lies in the global space, its finest voxel and its
   * pyramid's levels (see the SDK's ViewerApi.layerBounds).  Read from each
   * loaded source's transform: its output space's bounds (the source's box
   * carried through the transform) and the transform's linear part, which
   * relates physical lengths (a source voxel's side i is `M[o, i] *
   * inputScale[i]` along each output dimension o).
   */
  layerBounds(name: string): LayerBounds | undefined {
    const layer = this.managed(name)?.layer;
    const space = this.viewer.coordinateSpace.value;
    if (layer === null || layer === undefined || !space.valid) return undefined;
    const rank = space.rank;
    const lower = new Array<number>(rank).fill(Infinity);
    const upper = new Array<number>(rank).fill(-Infinity);
    const voxelSize = new Array<number>(rank).fill(Infinity);
    let found = false;
    for (const source of layer.dataSources) {
      const t = (source.loadState as unknown as { transform?: WatchableTransformLike } | undefined)?.transform;
      if (t === undefined) continue;
      const { rank: r, inputSpace, outputSpace, transform } = t.value;
      const bounds = outputSpace.bounds;
      if (bounds === undefined) continue;
      for (let o = 0; o < r; ++o) {
        const g = space.names.indexOf(outputSpace.names[o]);
        if (g === -1 || outputSpace.units[o] !== space.units[g] || !(space.scales[g] > 0)) continue;
        const k = outputSpace.scales[o] / space.scales[g];
        const lo = bounds.lowerBounds[o] * k;
        const hi = bounds.upperBounds[o] * k;
        if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue;
        // The side of a voxel that lies nearest this dimension: its whole length, however the image is tilted.
        const part = (i: number, k: number) => transform[i * (r + 1) + k] * (inputSpace.scales[i] ?? 0);
        let near = 0;
        for (let i = 1; i < r; ++i) if (Math.abs(part(i, o)) > Math.abs(part(near, o))) near = i;
        const alike = Array.from({ length: r }, (_, k) => k).filter((k) => outputSpace.units[k] === outputSpace.units[o]);
        const step = part(near, o) === 0 ? 0 : Math.hypot(...alike.map((k) => part(near, k)));
        lower[g] = Math.min(lower[g], lo);
        upper[g] = Math.max(upper[g], hi);
        if (step > 0) voxelSize[g] = Math.min(voxelSize[g], step);
        found = true;
      }
    }
    if (!found) return undefined;
    for (let g = 0; g < rank; ++g) {
      if (lower[g] > upper[g]) {
        lower[g] = -Infinity;
        upper[g] = Infinity;
      }
      if (!Number.isFinite(voxelSize[g])) voxelSize[g] = NaN;
    }
    const h = this.sliceHistogram(name);
    const levels = h === undefined ? [] : Engine.histogramLevels(h).map((v) => ({ voxelSize: v }));
    return { lower, upper, voxelSize, units: [...space.units], levels };
  }

  /**
   * The level Neuroglancer drew of a layer's pyramid in the cross-sections
   * in its last frame (see the SDK's ViewerApi.renderedLevel): read from
   * the layer's resolution histogram, which the sections fill as they draw,
   * a row per level with the chunks on screen and those still wanted.
   */
  renderedLevel(name: string): RenderedLevel | undefined {
    const managed = this.managed(name);
    const h = this.sliceHistogram(name);
    if (managed === undefined || h === undefined || !managed.visible || !h.visibility.visible) return undefined;
    const levels = Engine.histogramLevels(h);
    let drawn: number | undefined;
    let wanted: number | undefined;
    let waiting = 0;
    const { numBins, value } = h;
    for (const [scale, row] of h.spatialScales) {
      if (!Number.isFinite(scale)) continue;
      let present = 0;
      let missing = 0;
      const base = row * numBins * 2;
      for (let i = 0; i < numBins; ++i) {
        present += value[base + i];
        missing += value[base + numBins + i];
      }
      waiting += missing;
      if (present + missing > 0 && (wanted === undefined || scale < wanted)) wanted = scale;
      if (present > 0 && (drawn === undefined || scale < drawn)) drawn = scale;
    }
    const index = (scale: number | undefined) => {
      if (scale === undefined) return undefined;
      const i = levels.findIndex((l) => Math.abs(l - scale) <= 1e-6 * scale);
      return i === -1 ? undefined : i;
    };
    const info = this.viewer.navigationState.displayDimensionRenderInfo.value;
    // The histogram's pixel size is the last frame's that drew: the view's own when nothing did.
    const pixelSize = (wanted !== undefined ? h.pixelSize : undefined) ?? this.viewer.crossSectionScale.value * info.canonicalVoxelPhysicalSize;
    const target = (this.managed(name)?.layer as { sliceViewRenderScaleTarget?: { value: number } } | null | undefined)?.sliceViewRenderScaleTarget?.value ?? 1;
    return { levels, drawn: index(drawn), wanted: index(wanted), missing: waiting, pixelSize, renderScaleTarget: target };
  }

  /** The view panels shown now, 2-D and 3-D. */
  panels(): ViewPanel[] {
    const out: ViewPanel[] = [];
    for (const panel of this.viewer.display.panels) {
      const any = panel as unknown as {
        element?: HTMLElement;
        sliceView?: { projectionParameters: { value: ProjectionLike } };
        projectionParameters?: { value: ProjectionLike };
      };
      const projection = any.sliceView?.projectionParameters.value ?? any.projectionParameters?.value;
      const element = any.element;
      if (projection?.viewProjectionMat === undefined || element === undefined || !element.isConnected) continue;
      const now = (): ((global: ArrayLike<number>) => { x: number; y: number; depth: number } | undefined) => {
        const p = any.sliceView?.projectionParameters.value ?? any.projectionParameters!.value;
        const dims = Array.from(p.displayDimensionRenderInfo.displayDimensionIndices);
        const m = Float64Array.from(p.viewProjectionMat);
        const { width, height } = element.getBoundingClientRect();
        return (global) => {
          const [x, y, z] = [0, 1, 2].map((i) => (dims[i] === -1 ? 0 : (global[dims[i]] ?? 0)));
          const w = m[3] * x + m[7] * y + m[11] * z + m[15];
          if (w <= 0) return undefined;
          const c = (r: number) => (m[r] * x + m[4 + r] * y + m[8 + r] * z + m[12 + r]) / w;
          return { x: ((c(0) + 1) / 2) * width, y: ((1 - c(1)) / 2) * height, depth: c(2) };
        };
      };
      out.push({ kind: any.sliceView !== undefined ? "2d" : "3d", element, project: (global) => now()(global), projection: now });
    }
    return out;
  }

  /** Calls back after each frame Neuroglancer draws. */
  onRendered(callback: () => void): Disposer {
    return this.viewer.display.updateFinished.add(callback);
  }

  /**
   * A small picture of the 3-D view (else the first view; with `view` "3d",
   * of the 3-D view only), cropped to fill `width` × `height`, once what it
   * shows has loaded (or after a few seconds): see ViewerApi.thumbnail.
   */
  thumbnail(width: number, height: number, view: "3d" | "any" = "any"): Promise<string | undefined> {
    type Shown = { sliceView?: unknown; element?: HTMLElement; isReady?(): boolean; canvasRelativeClippedLeft: number; canvasRelativeClippedTop: number; renderViewport: { width: number; height: number } };
    const display = this.viewer.display;
    const shown = [...display.panels].filter((p) => {
      const any = p as unknown as Shown;
      return any.renderViewport !== undefined && any.element?.isConnected === true && "canvasRelativeClippedLeft" in any && any.renderViewport.width > 0;
    }) as unknown as Shown[];
    const panel = shown.find((p) => p.sliceView === undefined) ?? (view === "3d" ? undefined : shown[0]);
    if (panel === undefined) return Promise.resolve(undefined);
    const begun = performance.now();
    return new Promise((resolve) => {
      let wait: ReturnType<typeof setTimeout> | undefined;
      const off = display.updateFinished.add(() => {
        // Not until the view has drawn what it shows (a view just shown, or just moved, is still loading).
        if (panel.isReady?.() === false && performance.now() - begun < 4000) {
          clearTimeout(wait);
          wait = setTimeout(() => display.scheduleRedraw(), 100);
          return;
        }
        off();
        clearTimeout(timer);
        clearTimeout(wait);
        // Copied at once, while the drawing buffer still holds the frame just drawn.
        const { width: w, height: h } = panel.renderViewport;
        const scale = Math.max(width / w, height / h);
        const sw = width / scale;
        const sh = height / scale;
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        if (context === null) return resolve(undefined);
        context.fillStyle = "#000";
        context.fillRect(0, 0, width, height);
        context.drawImage(display.canvas, panel.canvasRelativeClippedLeft + (w - sw) / 2, panel.canvasRelativeClippedTop + (h - sh) / 2, sw, sh, 0, 0, width, height);
        const webp = canvas.toDataURL("image/webp", 0.7);
        resolve(webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/png"));
      });
      const timer = setTimeout(() => {
        off();
        clearTimeout(wait);
        resolve(undefined);
      }, 6000);
      display.scheduleRedraw();
    });
  }

  private readonly screenshotPainters = new Set<(context: CanvasRenderingContext2D, canvas: HTMLCanvasElement) => void>();

  /** Paints on top of Neuroglancer's screenshots (see the fork's screenshot_manager), until disposed. */
  addScreenshotOverlay(paint: (context: CanvasRenderingContext2D, canvas: HTMLCanvasElement) => void): Disposer {
    this.screenshotPainters.add(paint);
    setScreenshotOverlay((context, canvas) => {
      for (const painter of this.screenshotPainters) painter(context, canvas);
    });
    return () => this.screenshotPainters.delete(paint);
  }

  /** Paints the overlays plugins add to screenshots (labels) onto a capture. */
  paintOverlays(context: CanvasRenderingContext2D, canvas: HTMLCanvasElement): void {
    for (const painter of this.screenshotPainters) painter(context, canvas);
  }

  /** Starts capturing frames (see ./capture.ts); end the session to put the view back. */
  beginCapture(options: CaptureOptions): CaptureSession {
    return new CaptureSession(this, options);
  }

  /** The views a capture can be cropped to. */
  capturePanels(): CapturePanel[] {
    return capturePanels(this.viewer);
  }

  /** The dimensions a capture can sweep. */
  captureDimensions(): ReturnType<typeof captureDimensions> {
    return captureDimensions(this.viewer);
  }

  /** An element over the views, for drawing beside them in HTML (labels, say). */
  addOverlay(): { element: HTMLElement; dispose(): void } {
    const element = document.createElement("div");
    element.className = "view-overlay";
    this.host.parentElement!.append(element);
    this.grounded.add(element);
    this.markViewGround();
    return {
      element,
      dispose: () => {
        this.grounded.delete(element);
        element.remove();
      },
    };
  }

  /** A plugin's drawing in the 3-D view, with the layer `name` (see ./draw3d.ts). */
  draw3d(name: string, drawer: Drawer3d): { redraw(): void; dispose(): void } {
    return draw3d(this.viewer, name, drawer);
  }

  private readonly toggles: { label: string; title?: string; value: TrackableBoolean; order: number; seq: number; remove?: () => void }[] = [];
  private toggleSeq = 0;
  private switchGroups: ReturnType<typeof watchSwitchGroups> | undefined;

  /**
   * A switch in the 3-D panels' View menu, beside "Sections" (or, the only
   * one, in the row itself), in `order` (lower first,
   * 100 when not given): Neuroglancer keeps them in the order added, so
   * all are added again in order whenever one comes or goes.
   */
  viewToggle(spec: { label: string; title?: string; value: boolean; order?: number; onChange(value: boolean): void }): { set(value: boolean): void; dispose(): void } {
    const value = new TrackableBoolean(spec.value, spec.value);
    const off = value.changed.add(() => spec.onChange(value.value));
    const toggle: (typeof this.toggles)[number] = { label: spec.label, title: spec.title, value, order: spec.order ?? 100, seq: this.toggleSeq++ };
    this.toggles.push(toggle);
    this.placeToggles();
    return {
      set: (v) => {
        value.value = v;
      },
      dispose: () => {
        off();
        const i = this.toggles.indexOf(toggle);
        if (i === -1) return;
        this.toggles.splice(i, 1);
        toggle.remove?.();
        this.switchGroups?.sync();
      },
    };
  }

  private placeToggles(): void {
    for (const t of this.toggles) t.remove?.();
    this.toggles.sort((a, b) => a.order - b.order || a.seq - b.seq);
    for (const t of this.toggles) t.remove = addPerspectivePanelToggle({ label: t.label, title: t.title, value: t.value });
    this.switchGroups?.sync();
  }

  /** Settings › View: the viewer's settings, as the app's fields. */
  mountSettings(host: HTMLElement): Disposer {
    return mountViewSettings(host, this.viewer);
  }

  /** What each chunk source has loaded for the views (Settings › Developer). */
  chunkStatistics(): Promise<ChunkSourceStatistics[]> {
    return chunkStatistics(this.viewer);
  }

  /** Neuroglancer's key and mouse binding reference, for the views. */
  mountBindingsHelp(host: HTMLElement): Disposer {
    const v = this.viewer;
    const { inputEventBindings } = v;
    return dockPanel(
      host,
      new InputEventBindingHelpDialog(
        DOCKED_PANEL_MANAGER,
        v.helpPanelState,
        [
          ["Views", inputEventBindings.global],
          ["Cross section view", inputEventBindings.sliceView],
          ["3-D projection view", inputEventBindings.perspectiveView],
        ],
        v.layerManager,
        v.globalToolBinder,
      ),
    );
  }

  /** Opens Neuroglancer's screenshot dialog (scale, crop, statistics). */
  showScreenshotDialog(): void {
    this.viewer.showScreenshotDialog();
  }

  /**
   * Moves Neuroglancer's status messages (loading, errors) into `host`, out
   * of the viewer, and reports each new one to `onMessage`.
   */
  routeStatusMessages(host: HTMLElement, onMessage: (text: string, error: boolean) => void): Disposer {
    const containers = getStatusMessageContainers();
    host.append(...containers);
    const seen = new WeakSet<Node>();
    const observer = new MutationObserver(() => {
      for (const container of containers) {
        for (const item of container.querySelectorAll("li")) {
          if (seen.has(item)) continue;
          const text = item.textContent?.replace(/\s*Dismiss\s*$/, "").trim() ?? "";
          if (text === "") continue;
          seen.add(item);
          onMessage(text, item.querySelector("button") !== null);
        }
      }
    });
    for (const container of containers) observer.observe(container, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }

  dispose(): void {
    this.disposers.splice(0).forEach((d) => d());
    this.viewer.dispose();
  }
}

/**
 * The scale bar in the readouts' face (Source Code Pro), smaller and with a
 * thinner bar than Neuroglancer's 15 px bold sans-serif.  Neuroglancer draws
 * it in WebGL from a canvas, always white and bold on a 30 % black box: its
 * face and sizes are all that can be set.  Not part of a link's state.
 */
function styleScaleBar(viewer: Viewer): void {
  const style = () => {
    viewer.scaleBarOptions.value = {
      ...viewer.scaleBarOptions.value,
      fontName: '"Source Code Pro", ui-monospace, monospace',
      textHeightInPixels: 12,
      barHeightInPixels: 3,
      barTopMarginInPixels: 3,
      paddingInPixels: 4,
    };
  };
  style();
  // The canvas draws in whatever face is loaded: again once the readouts' face is.
  document.fonts?.load('bold 12px "Source Code Pro"').then(style, () => {});
}
