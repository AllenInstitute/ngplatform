/**
 * The card of a layer of vectors (points, lines, streamlines, neurons,
 * graphs, meshes: a Zarr Vectors store, or a file opened as one).  It says
 * what the layer is, then how it is coloured, how thick and how opaque it
 * is drawn, and which of its objects show; what is rarely set, and what
 * only concerns images of labels, is folded under More settings.  A layer
 * of labels, and a surface with values, keep the card in render.ts.
 */
import type { SegmentationUserLayer } from "../neuroglancer.js";
import { button, checkRow, el, enumSelect, note, row as plainRow, type Scope, section, showWhen, slider, type Watch } from "./ui.js";
import { colourBySection, colouringChanged, hiddenByColour, ownShader } from "./colour_by.js";
import { lookupTableControl } from "./lookup.js";
import { derived, DOCS, linkedGroup, outlineToggle, renderScale, seedInput, signal } from "./render.js";
import { shaderSection } from "./shader.js";
import { levelDrawn, valuesHeld, whatItIs, whatShows } from "./vector_facts.js";
import { factsOf, objectCount, vectorState, vectorsViewOf } from "./vector_layer.js";

/** No object has this id: what a plugin that draws the layer itself has it show meanwhile. */
const NONE = 0xffffffffffffffffn;
/** A frame a view draws may change the level it draws; said at most this often (ms). */
const PACE = 300;

/** A labelled row whose sliders, boxes and menus carry the label's name for a screen reader. */
function row(label: string, control: HTMLElement, title?: string): HTMLElement {
  for (const c of [control, ...control.querySelectorAll("input, select")]) if (c.matches("input, select") && !c.hasAttribute("aria-label")) c.setAttribute("aria-label", label);
  return plainRow(label, control, title);
}

/** More settings open or folded, as last left. */
let moreOpen = false;

/**
 * What the layer is, in a line or two at the head of its card: how many
 * streamlines, the values they carry, and the level drawn now.  Empty for
 * every other kind of layer.
 */
export function vectorsHead(scope: Scope, l: SegmentationUserLayer): HTMLElement {
  const what = el("p", { class: "ins-what" });
  const values = el("p", { class: "ins-note" });
  const drawn = el("p", { class: "ins-note" });
  const host = el("div", { class: "ins-vectors-head" }, what, values, drawn);
  const put = (e: HTMLElement, text: string | undefined) => {
    e.hidden = text === undefined;
    if (e.textContent !== (text ?? "")) e.textContent = text ?? "";
  };
  const update = () => {
    const state = vectorState(l);
    const view = state === "vectors" ? vectorsViewOf(l) : undefined;
    // While the layer reads its source again the line stays as it was.
    if (view === undefined && state === "reading" && what.textContent !== "") return;
    host.hidden = state === "other";
    if (view === undefined) {
      put(what, state === "reading" ? "Reading the store…" : state === "failed" ? "This store could not be opened." : "");
      put(values, undefined);
      put(drawn, undefined);
      return;
    }
    const facts = factsOf(l, view);
    const held = valuesHeld(facts);
    put(what, whatItIs(facts));
    put(values, held === undefined ? undefined : `Values: ${held}`);
    put(drawn, levelDrawn(facts));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const later = () => (timer ??= setTimeout(() => {
    timer = undefined;
    update();
  }, PACE));
  scope.add(() => clearTimeout(timer));
  const ds = l.displayState as any;
  // The views tell of each frame they draw through the resolution histograms.
  for (const w of [ds.renderScaleHistogram, l.sliceViewRenderScaleHistogram, ds.segmentPropertyMap]) scope.add(w.changed.add(later));
  scope.watchSoon([signal(l.dataSourcesChanged), signal((l as any).layersChanged)], update);
  return host;
}

export function vectorsRender(scope: Scope, l: SegmentationUserLayer): HTMLElement[] {
  const ds = l.displayState as any;
  const skeleton = ds.skeletonRenderingOptions;
  const view = vectorsViewOf(l)!;
  const { nouns } = view;
  const [points, mesh] = [view.kind === "point_cloud", view.kind === "mesh"];

  // The shader's own part: with the colours when it is the person's own, else folded away.
  const shader = el("div", { class: "ins-deferred" }, shaderSection(scope, l, {
    fragmentMain: skeleton.shader,
    shaderError: skeleton.shaderError,
    shaderControlState: skeleton.shaderControlState,
    codeVisible: l.codeVisible,
    hideInactive: skeleton.hideInactiveShaderControls,
    help: `${DOCS}/sliceview/image_layer_rendering.md`,
    properties: () => (l.getSkeletonLayer()?.vertexAttributes ?? []).slice(1).map((a: { name: string; glslDataType: string }) => ({ name: a.name, type: a.glslDataType })),
    propertiesChanged: [signal((l as any).layersChanged)],
    // Shown as Low and High with the colours; a shader of the person's own may have controls of those names.
    get skipControls() {
      return ownShader(l) ? [] : ["low", "high"];
    },
  }));
  const ownHost = el("div", { class: "ins-deferred" });
  const foldedHost = el("div", { class: "ins-deferred" });
  scope.watch(skeleton.shader as Watch<string>, () => {
    const host = ownShader(l) ? ownHost : foldedHost;
    if (shader.parentElement !== host) host.append(shader);
  });

  // ------------------------------------------------------------- drawn how
  const { params2d, params3d } = skeleton;
  /** A size in pixels: a line's width, or a point's, 5 px at each view's own width (as the layer draws them). */
  const size = (w: Watch<number>, scale: number): HTMLElement =>
    slider(
      scope,
      {
        get value() {
          return w.value * scale;
        },
        set value(v: number) {
          w.value = v / scale;
        },
        changed: w.changed,
      },
      { min: scale === 1 ? 0.1 : 0.5, max: 40 * scale, step: scale === 1 ? 0.1 : 0.5 },
    );
  const thick = points ? "Size" : mesh ? "Outline" : "Width";
  const drawing = section(
    points ? "Points" : mesh ? "Meshes" : "Lines",
    row(`${thick}, sections`, size(params2d.lineWidth, points ? 2.5 : 1), points ? "In pixels, in the 2-D views" : mesh ? "How wide a mesh's outline is on the sections, in pixels" : "In pixels, in the 2-D views"),
    mesh ? null : row(`${thick}, 3-D`, size(params3d.lineWidth, points ? 5 : 1), "In pixels, in the 3-D view"),
    row("Opacity, sections", slider(scope, ds.selectedAlpha), "In the 2-D views"),
    row("Opacity, 3-D", slider(scope, ds.objectAlpha), "In the 3-D view"),
  );

  return [colourBySection(scope, l, "Colour", ownHost), drawing, shownSection(scope, l), moreSettings(scope, l, foldedHost, { points, mesh, many: nouns.many, one: nouns.one })];
}

/** Which objects show, with the way to find some and to have them all back. */
function shownSection(scope: Scope, l: SegmentationUserLayer): HTMLElement {
  const ds = l.displayState as any;
  const { nouns } = vectorsViewOf(l)!;
  const what = el("p", { class: "ins-shown" });
  const outside = el("p", { class: "ins-note" });
  const find = button(`Find ${nouns.many}…`, () => {
    const query = ds.segmentationGroupState.value.segmentQuery as Watch<string>;
    // Nothing asked for yet: all of them listed, with a range to set for each value.
    if (query.value.trim() === "") query.value = "<id";
    (l as any).panels.panels[0].selectedTab.value = "segments";
  }, `List the ${nouns.many}, search them by id or value, and pick the ones to show`);
  const all = button("Show all", () => {
    ds.segmentationGroupState.value.visibleSegments.clear();
    ds.ignoreNullVisibleSet.value = true;
  }, `Show every ${nouns.one} again`);
  const rest = row("Opacity of the rest", slider(scope, ds.notSelectedAlpha), `How the ${nouns.many} not picked are drawn: 0 hides them`);
  let inner: Scope | undefined;
  const update = () => {
    const visible = ds.segmentationGroupState.value.visibleSegments as { size: number; has(id: bigint): boolean };
    const elsewhere = visible.size === 1 && visible.has(NONE);
    const picked = elsewhere ? 0 : visible.size;
    const every = picked === 0 && !elsewhere && ds.ignoreNullVisibleSet.value;
    what.textContent = elsewhere ? "None here while a plugin draws them its own way" : whatShows(nouns, objectCount(l), picked, ds.ignoreNullVisibleSet.value);
    all.hidden = every || elsewhere;
    rest.hidden = picked === 0;
    const hides = hiddenByColour(l);
    outside.hidden = hides === undefined;
    outside.textContent = hides ?? "";
  };
  // Linking the layer to another swaps its group: its picks are followed anew.
  scope.watch(ds.segmentationGroupState as Watch<unknown>, () => {
    inner?.dispose();
    inner = scope.child();
    inner.watchSoon([signal(ds.segmentationGroupState.value.visibleSegments.changed), ds.segmentPropertyMap, ds.ignoreNullVisibleSet, ...colouringChanged(l)], update);
  });
  return section("Shown", what, outside, el("div", { class: "ins-actions" }, find, all), rest);
}

/** Tracts are drawn as flat lines in 3-D too: Neuroglancer's cylinders are for its own skeletons. */
const FLAT_LINES = ["LINES", "LINES_AND_POINTS"];

/** What is rarely set, built when it is first opened. */
function moreSettings(scope: Scope, l: SegmentationUserLayer, shader: HTMLElement, { points, mesh, many, one }: { points: boolean; mesh: boolean; many: string; one: string }): HTMLElement {
  const ds = l.displayState as any;
  const skeleton = ds.skeletonRenderingOptions;
  const body = el("div", { class: "ins-deferred" });
  const more = el("details", { class: "ins-details ins-more" }, el("summary", {}, "More settings"), body);
  const fill = () => {
    if (body.childElementCount > 0) return;
    const silhouette = row("Silhouette, 3-D", slider(scope, ds.silhouetteRendering, { min: 0, max: 10, step: 0.1 }), "Picked meshes only: above 0, their faces turned to you fade and their outlines stay");
    const bySeed = derived([ds.segmentDefaultColor], () => ds.segmentDefaultColor.value === undefined);
    body.append(
      section(
        "Level of detail",
        row("Sections", renderScale(scope, l.sliceViewRenderScaleHistogram, l.sliceViewRenderScaleTarget), "The distance between points aimed at, in screen pixels: to the left finer, to the right coarser and faster"),
        row("3-D", renderScale(scope, ds.renderScaleHistogram, ds.renderScaleTarget), "The distance between points aimed at, in screen pixels: to the left finer, to the right coarser and faster"),
      ),
      section(
        `Each ${one}'s own colour`,
        row("Lookup table", lookupTableControl(scope, l), "Colours and names by id, from a lookup table"),
        showWhen(scope, row("Seed", seedInput(scope, ds.segmentColorHash)), bySeed),
        row("Saturation", slider(scope, ds.saturation)),
      ),
      section(
        "Drawing",
        points || mesh ? null : row("In the sections", enumSelect(scope, skeleton.params2d.mode), "The lines alone, or with a dot at each point"),
        points || mesh ? null : row("In 3-D", enumSelect(scope, skeleton.params3d.mode, FLAT_LINES), "The lines alone, or with a dot at each point"),
        mesh ? silhouette : null,
        checkRow(scope, "Highlight under the pointer", ds.hoverHighlight),
        checkRow(scope, `Show all when no ${one} is picked`, ds.ignoreNullVisibleSet),
      ),
      section(
        "Linked to another layer",
        row("The ones shown", linkedGroup(scope, ds.linkedSegmentationGroup), `Show the same ids as another layer: ${many} or labels`),
        row("Their colours", linkedGroup(scope, ds.linkedSegmentationColorGroup), "Take each id's colour from another layer"),
      ),
      section(
        "Only for images of labels",
        note("These do nothing here unless an image of labels is added to this layer."),
        row("Draw", outlineToggle(scope, l)),
        mesh ? null : silhouette,
        checkRow(scope, "Hide id 0", ds.hideSegmentZero),
        checkRow(scope, "Colour base segments individually", ds.baseSegmentColoring),
      ),
      shader,
    );
  };
  more.addEventListener("toggle", () => {
    moreOpen = more.open;
    if (more.open) fill();
  });
  if (moreOpen) {
    more.open = true;
    fill();
  }
  return more;
}
