/**
 * The Orientations panel: whether glyphs are drawn and what shows behind
 * them, one voxel's glyph large with its directions in words, and, folded
 * away, how glyphs look and how the file is read.  Drawn once and kept up
 * to date in place (plugins/README.md, "Building a panel").
 */
import { button, card, checkbox, el, emptyState, field, info, region, select, type Settable, slider, statusLine, toggle } from "@ngplatform/sdk/dom";
import { bytesText, mmText } from "@ngplatform/sdk/format";
import type { CheckResult } from "./check.js";
import type { GlyphSet, Normalise, OrientationKind } from "./glyphs.js";
import { drawGlyph, type Look } from "./picture.js";
import type { Reading } from "./readout.js";
import { readingWords, type Saved } from "./settings.js";
import { SH_BASES } from "./sh.js";
import type { Background } from "./shader.js";
import { TENSOR_ORDERS } from "./tensor.js";
import { axisName, directionWords, type Sides, sideWord } from "./words.js";

/** One voxel, for the readout. */
export interface VoxelView {
  where: "pointer" | "crosshair";
  voxel: [number, number, number];
  voxelSize: number;
  outside?: boolean;
  error?: string;
  /** Undefined: it holds nothing. */
  reading?: Reading;
  set?: GlyphSet;
  look?: Look;
}

export interface PanelModel {
  saved: Saved;
  on: boolean;
  images: string[];
  /** The image glyphs come from. */
  image?: string;
  /** Images' metadata is still being read. */
  looking: boolean;
  /** No image plausibly holds directions, but this one has several values per voxel. */
  other?: { name: string; components: number };
  kind?: OrientationKind;
  reading?: { what: string; how: string; assumed: string[] };
  summary?: string;
  /** How many layers Neuroglancer opened the image as, one per value; 0 when it is one. */
  split: number;
  background?: Background | "own";
  /** Why the image cannot be shown as a map of its directions. */
  noMap?: string;
  check?: { state: "running" } | { state: "failed"; message: string } | { state: "large"; bytes: number } | { state: "done"; result: CheckResult; voxelSize: number };
  notes: string[];
  sides: Sides;
  /** The image's metadata names its sides (else they are taken as usual). */
  sidesSaid: boolean;
  voxel?: VoxelView;
  status?: { error: string; retry?: () => void } | { progress: string };
}

export interface PanelActions {
  model(): PanelModel;
  set(patch: Partial<Saved>): void;
  setBackground(background: Background): void;
  gather(): void;
  check(): void;
  readAsChecked(result: CheckResult): void;
  addData(): void;
}

/** The picture's size, CSS pixels. */
const PICTURE = 116;

const STYLE = `
.or-voxel { display: grid; grid-template-columns: ${PICTURE}px minmax(0, 1fr); gap: var(--sp-5); align-items: start; }
.or-picture { position: relative; width: ${PICTURE}px; height: ${PICTURE}px; background: var(--view-margin); border: 1px solid var(--line); box-sizing: border-box; }
.or-picture canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
.or-picture span { position: absolute; color: var(--muted); font-size: var(--fs-caption); line-height: 1.2; }
.or-picture .or-top { top: 2px; left: 0; right: 0; text-align: center; }
.or-picture .or-right { right: 2px; top: 0; bottom: 0; writing-mode: vertical-rl; text-align: center; }
.or-main p { margin: 0; }
.or-offer { padding-bottom: var(--sp-4); }
.or-where { display: flex; align-items: center; gap: var(--sp-2); }
.or-says { display: grid; gap: var(--sp-3); min-height: ${PICTURE}px; align-content: start; }
.or-dir { display: grid; gap: 1px; color: var(--text); font-size: var(--fs-body); line-height: 1.3; }
.or-size { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--sp-3); align-items: center; }
.or-size > .readout-value { text-align: right; }
.or-bar { height: 3px; }
.or-measures { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--sp-1) var(--sp-5); font-size: var(--fs-body); color: var(--muted); }
.or-measures > .readout-value { text-align: right; }
.or-key { display: flex; flex-wrap: wrap; gap: var(--sp-1) var(--sp-5); color: var(--muted); font-size: var(--fs-caption); }
.or-key > span { display: inline-flex; align-items: center; gap: var(--sp-2); }
.or-key i { width: 12px; height: 3px; background: currentColor; }
`;

const BEHIND: [Background, string][] = [
  ["strength", "How directional (grey)"],
  ["direction", "Direction (colour)"],
  ["none", "Nothing, or other images"],
  ["stored", "The first value, as stored"],
];

/** A direction as its colour in the views. */
const colourOf = (d: ArrayLike<number>) => `rgb(${Array.from(d, (v) => Math.round(255 * Math.abs(v))).join(" ")})`;
const percent = (v: number) => `${Math.round(100 * v)}%`;

/** What a check found, in words, and what mends it. */
export function checkWords(result: CheckResult, voxelSize: number): { text: string; mend?: string; fine: boolean } {
  const { better, reading, mirror, runsOn, negative } = result;
  if (result.voxels < 200) return { text: "Too few voxels here hold directions to tell. Move the views to where there are more, and check again.", fine: false };
  const share = (r: string | undefined) => percent(negative.find((n) => n.reading === r)?.share ?? 0);
  const said: string[] = [];
  const mend: string[] = [];
  if (better !== undefined && reading !== undefined) {
    const things = better in { fsl: 1, dipy: 1, mrtrix: 1 } ? "of the tensors have a negative axis, which cannot be" : "of the average shape is negative, which it should not be";
    said.push(`Read in ${readingWords(reading)}, ${share(reading)} ${things}; in ${readingWords(better)}, ${share(better)}.`);
    mend.push(`Read in ${readingWords(better)}`);
  }
  const score = (v: number) => v.toFixed(2);
  if (mirror !== undefined) {
    said.push(`Directions run on from voxel to voxel better with ${mirror} mirrored (${score(runsOn[mirror])}, against ${score(runsOn.none)}).`);
    mend.push(`${mend.length > 0 ? "mirror" : "Mirror"} ${mirror}`);
  }
  if (mend.length > 0) return { text: said.join(" "), mend: mend.join(" and "), fine: false };
  const next = Math.max(runsOn.x, runsOn.y, runsOn.z);
  const at = Number.isFinite(voxelSize) ? `in a block of ${mmText(voxelSize)} voxels` : "in a block of voxels";
  // As sure of "right" as it would have to be of "wrong".
  if (runsOn.none > 1.04 * next) return { text: `Nothing looks wrong: directions run on from voxel to voxel better as they are (${score(runsOn.none)}) than with any axis mirrored (${score(next)} at best), ${at}.`, fine: true };
  return { text: `Cannot tell whether an axis is mirrored: directions run on as well either way here (${score(runsOn.none)} and ${score(next)}), ${at}.${negative.length > 0 ? " Their order or basis looks right." : ""}`, fine: true };
}

/** Puts pixels on a canvas, where there is one to draw on (not in tests). */
function paint(canvas: HTMLCanvasElement, set: GlyphSet | undefined, look: Look | undefined): void {
  const context = canvas.getContext("2d");
  if (typeof ImageData === "undefined" || typeof context?.putImageData !== "function") return;
  // Drawn at twice the screen's pixels, so edges are smooth when shown.
  const size = PICTURE * 2 * Math.max(1, Math.round(globalThis.devicePixelRatio || 1));
  if (canvas.width !== size) canvas.width = canvas.height = size;
  if (set === undefined || look === undefined) context.clearRect(0, 0, size, size);
  else context.putImageData(new ImageData(drawGlyph(set, look, size, 0.74), size, size), 0, 0);
}

export function renderPanel(host: HTMLElement, act: PanelActions): { sync(): void; syncVoxel(): void } {
  const first = act.model();
  const s = first.saved;
  const style = el("style");
  style.textContent = STYLE;

  const empty = emptyState("No image in this scene.", { label: "Open data…", run: act.addData });
  const status = statusLine();

  // ---- No directions found, though there may be some.
  const none = region(
    (other: PanelModel["other"] | null) =>
      other == null
        ? el("p", { class: "hint" }, "None of these images has directions: they hold one value per voxel.")
        : [
            el("p", { class: "hint" }, `No image here says it holds directions. ${other.name} has ${other.components} values per voxel.`),
            el("div", { class: "row" }, button("Draw them as directions", () => act.set({ on: true, layer: other.name }))),
          ],
    { class: "stack" },
  );

  // ---- What is drawn.
  const on = toggle("Glyphs", first.on, (v) => act.set({ on: v }), { info: "One shape per voxel showing its directions, finer as you zoom in. Also under View in the 3-D view." });
  const image = select([], "", (v) => act.set({ layer: v }), "Image");
  const imageField = field("Image", image);
  const what = el("p", { class: "hint" });
  const behind = select([], "", (v) => act.setBackground(v as Background), "Behind the glyphs");
  const noMap = el("p", { class: "hint" });
  const key = region(
    (sides: Sides) => sides.map((side, k) => el("span", {}, el("i", { style: `color: var(--dec-${"xyz"[k]})` }), axisName(side))),
    { class: "or-key", role: "note", "aria-label": "What the colours mean" },
  );
  const notes = region((lines: string[]) => lines.map((l) => el("p", { class: "hint" }, l)), { class: "stack" });

  const split = region(
    (count: number) =>
      count === 0
        ? []
        : [
            el("p", { class: "hint" }, `Neuroglancer opened this image as ${count} layers, one for each value, in colours that say nothing of directions.`),
            el("div", { class: "row" }, button("Make them one image", act.gather)),
          ],
    { class: "stack" },
  );

  // ---- A better way to read the file, when there is one.
  type Offered = { text: string; mend: string } | null;
  let found: CheckResult | undefined;
  const offered = region(
    (o: Offered) => (o === null ? [] : [el("p", { class: "readout" }, `This looks read the wrong way. ${o.text}`), el("div", { class: "row" }, button(o.mend, () => found !== undefined && act.readAsChecked(found)))]),
    { class: "stack or-offer", role: "status" },
  );

  // ---- One voxel.
  const canvas = el("canvas", { role: "img", "aria-label": "The voxel's glyph, large" });
  const top = el("span", { class: "or-top" });
  const right = el("span", { class: "or-right" });
  const where = el("p", { class: "readout" });
  const says = el("div", { class: "or-says" });
  const measures = el("div", { class: "or-measures" });
  const voxelInfo = region((said: boolean) =>
    info(
      `The voxel under the pointer, or at the crosshair when the pointer is off the views; its glyph is seen as in that view. It is of the level the glyphs come from: zoom in for a finer one. A size is relative to the largest direction. ${said ? "Sides are as the file names them." : "Sides are taken as usual, since the file does not name them: x runs left to right, y back to front, z bottom to top."}`,
      "About this readout",
    ),
  );

  // ---- How glyphs look.
  const shGlyph = select([["odf", "Whole shape"], ["peaks", "Lines along its peaks (up to 3)"]], s.shGlyph, (v) => act.set({ shGlyph: v as Saved["shGlyph"] }), "Shape");
  const shGlyphField = field("Shape", shGlyph);
  const tensorGlyph = select([["ellipsoid", "Ellipsoid"], ["line", "Line along the main direction"]], s.tensorGlyph, (v) => act.set({ tensorGlyph: v as Saved["tensorGlyph"] }), "Shape");
  const tensorGlyphField = field("Shape", tensorGlyph);
  const normalise = select(
    [
      ["minmax", "Fill each voxel (smallest value at the centre)"],
      ["max", "Fill each voxel"],
      ["none", "Compare within the view"],
    ],
    s.normalise,
    (v) => act.set({ normalise: v as Normalise }),
    "Sizes",
  );
  const size = slider(s.size, { min: 0.2, max: 3, step: 0.05, unit: "voxel", label: "Size", onchange: (v) => act.set({ size: v }) });
  const spacing = slider(s.spacing, { min: 4, max: 80, step: 1, unit: "px", label: "Spacing", onchange: (v) => act.set({ spacing: v }) });
  const anisotropy = slider(s.minAnisotropy, { min: 0, max: 0.9, step: 0.01, label: "Hide the less directional", onchange: (v) => act.set({ minAnisotropy: v }) });
  const anisotropyField = field("Hide the less directional", anisotropy, { info: "Leaves out glyphs whose FA (tensors) or GFA (spherical harmonics) is lower: outside the white matter, say. 0 hides none." });
  const limit = slider(s.maxGlyphs, { min: 500, max: 30000, step: 500, label: "Most glyphs in a view", onchange: (v) => act.set({ maxGlyphs: v }) });
  const show2d = checkbox("Sections", s.show2d, (v) => act.set({ show2d: v }));
  const show3d = checkbox("3-D view", s.show3d, (v) => act.set({ show3d: v }), { info: "On the sections shown in it; with only a 3-D view, on three planes through the position." });

  // ---- How the file is read.
  const kind = select(
    [
      ["auto", "Automatic"],
      ["sh", "Spherical harmonics (ODFs)"],
      ["tensor", "Diffusion tensors"],
      ["vector", "Vectors"],
      ["peaks", "Peaks"],
    ],
    s.kind,
    (v) => act.set({ kind: v as Saved["kind"] }),
    "Voxels hold",
  );
  const basis = select([["auto", "Automatic"], ...SH_BASES], s.basis, (v) => act.set({ basis: v as Saved["basis"] }), "SH basis");
  const basisField = field("SH basis", basis, { info: "Automatic: as the file says, else DIPY's legacy descoteaux07. MRtrix3 writes tournier07. A wrong basis scrambles the glyphs." });
  const order = select([["auto", "Automatic"], ...TENSOR_ORDERS], s.tensorOrder, (v) => act.set({ tensorOrder: v as Saved["tensorOrder"] }), "Tensor order");
  const orderField = field("Tensor order", order, { info: "Automatic: as the file says (a NIfTI marked as a symmetric matrix is in DIPY's), else FSL's." });
  const frame = select(
    [
      ["auto", "Automatic"],
      ["voxel", "The image's own axes (DIPY, FSL)"],
      ["world", "The scanner's x, y, z (MRtrix)"],
    ],
    s.frame,
    (v) => act.set({ frame: v as Saved["frame"] }),
    "Directions are along",
  );
  const flips = [0, 1, 2].map((k) =>
    checkbox("xyz"[k], s.flips[k], (v) => {
      const f = [...act.model().saved.flips] as Saved["flips"];
      f[k] = v;
      act.set({ flips: f });
    }),
  );
  const summary = el("p", { class: "hint" });
  const check = button("Check against the data", act.check);
  const checkText = el("p", { class: "readout", role: "status" });

  const behindField = field("Behind the glyphs", behind, {
    info: "Made from the same image. How directional: a tensor's FA, or the size of an ODF's directional part, white for the image's strongest. Direction: the main direction as colour, brighter where more directional; for an ODF its overall lean, which between crossing fibres is neither fibre's. Its brightness is in the image's Display tab.",
  });

  const main = el(
    "div",
    { class: "stack or-main" },
    imageField,
    el("div", { class: "row" }, on),
    what,
    offered,
    split,
    behindField,
    noMap,
    key,
    notes,
    card(
      "orientations.voxel",
      "One voxel",
      { open: true },
      el("div", { class: "or-where" }, where, voxelInfo),
      el("div", { class: "or-voxel" }, el("div", { class: "or-picture" }, canvas, top, right), says),
      measures,
    ),
    card(
      "orientations.look",
      "Look",
      {},
      shGlyphField,
      tensorGlyphField,
      field("Size", size, { info: "1 fills a voxel." }),
      field("Spacing", spacing, { info: "Glyphs at least this many pixels apart: each view shows the finest level that keeps them so, and past the coarsest level every second, third … voxel." }),
      anisotropyField,
      field("Sizes", normalise, { info: "Every glyph as large as its voxel, so shapes are easy to see (for an ODF, with its smallest value at the centre, as FURY does, or as it is); or each as large as its values, beside the largest in the view." }),
      field("Most glyphs in a view", limit, { info: "Beyond this a coarser level is shown." }),
      el("div", { class: "field" }, el("span", {}, "Shown in"), el("div", { class: "row" }, show2d, show3d)),
    ),
    card(
      "orientations.reading",
      "How the file is read",
      {},
      summary,
      field("Voxels hold", kind, { info: "Automatic: as the file says, else by the number of values: 3 a vector, 6 a tensor, 15, 28, 45… spherical harmonics, other multiples of 3 peaks. Six can also be harmonics of order 2: choose them here." }),
      basisField,
      orderField,
      field("Directions are along", frame, { info: "Automatic: as the file says, else the scanner's for MRtrix's basis and the image's own otherwise. The two differ only when the image lies turned or mirrored in space." }),
      el(
        "div",
        { class: "field", role: "group", "aria-label": "Mirror" },
        el("span", { class: "field-label" }, el("span", {}, "Mirror"), info("Reverses the directions along an axis, as mrview and DSI Studio can: for a gradient table with an axis the wrong way round. The image itself stays.", "About Mirror")),
        el("div", { class: "row" }, ...flips),
      ),
      el(
        "div",
        { class: "row" },
        check,
        info(
          "Reads a block of voxels about the crosshair and looks for two signs: tensor axes or ODF values that are negative (the wrong order or basis), and directions that do not lead on to the next voxel's (a mirrored axis). It is made by itself when the file does not say how it is read. It can miss a mistake where fibres are straight or few.",
          "About the check",
        ),
      ),
      checkText,
    ),
  );
  host.append(style, el("div", { class: "stack" }, empty, none, main, status));

  const sync = () => {
    const m = act.model();
    const { saved } = m;
    empty.hidden = m.images.length > 0;
    main.hidden = m.image === undefined;
    none.hidden = m.images.length === 0 || m.image !== undefined || m.looking;
    none.update(m.other ?? null);
    on.set(m.on);
    setOptions(image, m.images.map((n): [string, string] => [n, n]), m.image ?? "");
    imageField.hidden = m.images.length === 0;
    const { reading } = m;
    what.textContent = reading === undefined ? "" : `${reading.what}, ${reading.how}.${reading.assumed.length > 0 ? ` Assumed, as the file does not say: ${listed(reading.assumed)}.` : ""}`;
    what.hidden = reading === undefined;
    const choices = BEHIND.filter(([b]) => m.noMap === undefined || b === m.background || (b !== "strength" && b !== "direction"));
    setOptions(behind, m.background === "own" ? [...choices, ["own", "Its own colours"]] : choices, m.background ?? "stored");
    behind.disabled = m.background === undefined;
    split.update(m.split);
    behindField.hidden = key.hidden = m.split > 0;
    noMap.textContent = m.noMap ?? "";
    noMap.hidden = m.noMap === undefined || m.split > 0;
    key.update(m.sides);
    notes.update(m.on ? m.notes : []);

    const done = m.check?.state === "done" ? checkWords(m.check.result, m.check.voxelSize) : undefined;
    found = m.check?.state === "done" ? m.check.result : undefined;
    offered.update(done?.mend === undefined ? null : { text: done.text, mend: done.mend });
    checkText.textContent =
      m.check === undefined
        ? ""
        : m.check.state === "running"
          ? "Checking…"
          : m.check.state === "failed"
            ? `Could not check: ${m.check.message}`
            : m.check.state === "large"
              ? `Not checked by itself: it would read ${bytesText(m.check.bytes)}.`
              : done!.text;
    checkText.hidden = m.check === undefined;
    check.disabled = m.check?.state === "running" || m.reading === undefined;

    voxelInfo.update(m.sidesSaid);
    shGlyph.set(saved.shGlyph);
    shGlyphField.hidden = m.kind !== "sh";
    tensorGlyph.set(saved.tensorGlyph);
    tensorGlyphField.hidden = m.kind !== "tensor";
    normalise.set(saved.normalise);
    size.set(saved.size);
    spacing.set(saved.spacing);
    anisotropy.set(saved.minAnisotropy);
    anisotropyField.hidden = m.kind !== "sh" && m.kind !== "tensor";
    limit.set(saved.maxGlyphs);
    show2d.set(saved.show2d);
    show3d.set(saved.show3d);

    kind.set(saved.kind);
    basis.set(saved.basis);
    basisField.hidden = m.kind !== "sh";
    order.set(saved.tensorOrder);
    orderField.hidden = m.kind !== "tensor";
    frame.set(saved.frame);
    flips.forEach((f, k) => f.set(saved.flips[k]));
    summary.textContent = m.summary ?? "";
    summary.hidden = m.summary === undefined;

    if (m.looking && m.images.length > 0) status.progress("Looking at the images…");
    else if (m.status === undefined) status.clear();
    else if ("error" in m.status) status.error(m.status.error, m.status.retry === undefined ? undefined : { label: "Retry", run: m.status.retry });
    else status.progress(m.status.progress);
    syncVoxel();
  };

  let painted: GlyphSet | undefined;
  const syncVoxel = () => {
    const { voxel: v, sides } = act.model();
    where.textContent =
      v === undefined ? "Reading…" : `${Number.isFinite(v.voxelSize) ? `${mmText(v.voxelSize)} voxel` : "Voxel"} ${v.voxel.join(", ")} ${v.where === "pointer" ? "under the pointer" : "at the crosshair"}`;
    top.textContent = v?.look === undefined ? "" : sideWord(Array.from(v.look.down, (x) => -x), sides);
    right.textContent = v?.look === undefined ? "" : sideWord(v.look.right, sides);
    if (v?.set !== painted || v?.set === undefined) paint(canvas, v?.set, v?.look);
    painted = v?.set;
    const reading = v?.reading;
    const nothing = v === undefined ? "" : v.error !== undefined ? `Could not read it: ${v.error}` : v.outside ? "Outside the image." : reading === undefined ? "Nothing here: every value is zero." : reading.directions.length === 0 ? "No direction stands out." : undefined;
    says.replaceChildren(
      ...(nothing !== undefined
        ? [el("p", { class: "hint" }, nothing)]
        : reading!.directions.map(({ d, share }) =>
            el(
              "div",
              { class: "or-dir" },
              directionWords(d, sides),
              reading!.directions.length > 1 || reading!.across !== undefined
                ? el("div", { class: "or-size" }, el("div", { class: "or-bar", style: `width: ${percent(share)}; background: ${colourOf(d)}` }), el("span", { class: "readout-value" }, percent(share)))
                : el("div", { class: "or-bar", style: `background: ${colourOf(d)}` }),
            ),
          )),
      ...(reading?.across === undefined ? [] : [el("p", { class: "hint" }, `Across it: ${reading.across.map((a) => percent(a)).join(" and ")} of that size.`)]),
      ...(reading?.problem === undefined ? [] : [el("p", { class: "hint" }, reading.problem)]),
    );
    measures.replaceChildren(...(reading?.measures ?? []).flatMap((m) => [el("span", {}, m.name), el("span", { class: "readout-value" }, m.value)]));
  };
  sync();
  return { sync, syncVoxel };
}

/** "a, b and c". */
const listed = (items: string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`);

/** A select's options set anew only when they change (so an open select stays open); its value shown. */
function setOptions(s: Settable<HTMLSelectElement, string>, options: [string, string][], value: string): void {
  const key = JSON.stringify(options);
  if (s.getAttribute("data-options") !== key) {
    s.setAttribute("data-options", key);
    s.replaceChildren(...options.map(([v, text]) => el("option", { value: v }, text)));
    s.value = value;
  }
  s.set(value);
}
