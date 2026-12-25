/**
 * A box drawn once, used by any tool: the control a tool takes one with, and
 * how it reads one.
 */
import { button, el, region } from "./dom.js";
import { mmText } from "./format.js";
import { annotationToGlobal, globalSpace, mmOf } from "./space.js";
import type { BoxesApi, Json, LayerTransform, SharedBox } from "./types.js";

type Scene = { boxes: BoxesApi; viewer: { getState(): unknown; statePart?(key: string): unknown; hasUnit?(): boolean } };

/** The box from its two opposite corners, along the scene's axes. */
export function boxBetween(id: string, name: string, a: ArrayLike<number>, b: ArrayLike<number>, dims: readonly number[] = [0, 1, 2]): SharedBox {
  const centre = Array.from(a, (v, i) => (v + b[i]) / 2);
  return { id, name, centre, axes: dims.map((d) => centre.map((_, i) => (i === d ? Math.abs(b[i] - a[i]) / 2 : 0))) as SharedBox["axes"] };
}

/** The box along the scene's axes round a box, and whether that one is turned (so that the two differ). */
export function uprightOf(box: SharedBox): { lower: number[]; upper: number[]; turned: boolean } {
  const half = box.centre.map((_, i) => box.axes.reduce((s, a) => s + Math.abs(a[i]), 0));
  const turned = box.axes.some((a) => {
    const most = Math.max(...a.map(Math.abs));
    return a.filter((v) => Math.abs(v) > 1e-6 * most).length > 1;
  });
  return { lower: box.centre.map((c, i) => c - half[i]), upper: box.centre.map((c, i) => c + half[i]), turned };
}

/**
 * The boxes in annotation layers' own state, each by its description or its
 * number in the layer.  `transformOf` gives a layer's transform, undefined
 * while it loads.
 */
export function annotationBoxes(state: Json, transformOf: (layer: string) => LayerTransform | undefined): (SharedBox & { from: string })[] {
  const space = globalSpace(state);
  const position = Array.isArray(state.position) ? (state.position as number[]) : [];
  const out: (SharedBox & { from: string })[] = [];
  for (const layer of (state.layers ?? []) as { name: string; annotations?: Record<string, unknown>[] }[]) {
    if (!Array.isArray(layer.annotations)) continue;
    let n = 0;
    for (const a of layer.annotations) {
      if (a.type !== "axis_aligned_bounding_box" || !Array.isArray(a.pointA) || !Array.isArray(a.pointB)) continue;
      n++;
      const [p, q] = [a.pointA as number[], a.pointB as number[]];
      if (p.length < 3 || [...p, ...q].some((v) => !Number.isFinite(v))) continue;
      const to = annotationToGlobal(transformOf(layer.name), space, p.length);
      const middle = p.map((v, i) => (v + q[i]) / 2);
      const centre = to(middle);
      // The three directions along which it is longest are its own (one with a time point has a fourth, of no length).
      const edges = p
        .map((v, i) => {
          const along = to(middle.map((m, k) => (k === i ? m + Math.abs(q[i] - v) / 2 : m)));
          return along.map((w, k) => (Number.isFinite(w) && Number.isFinite(centre[k]) ? w - centre[k] : 0));
        })
        .filter((_, i) => p.length === 3 || Math.abs(q[i] - p[i]) > 0)
        .slice(0, 3);
      if (edges.length < 3) continue;
      const name = typeof a.description === "string" && a.description.trim() !== "" ? a.description.trim() : `Box ${n}`;
      out.push({ id: String(a.id ?? `${layer.name} ${n}`), name, from: layer.name, centre: centre.map((v, k) => (Number.isFinite(v) ? v : (position[k] ?? 0))), axes: edges as SharedBox["axes"] });
    }
  }
  return out;
}

/** A box's three lengths, in mm (one with no unit: in the scene's steps). */
function lengths(ctx: Scene, box: SharedBox): string {
  const space = globalSpace({ dimensions: ctx.viewer.statePart ? ctx.viewer.statePart("dimensions") : (ctx.viewer.getState() as Json).dimensions } as Json);
  const unit = space.noUnit !== true && ctx.viewer.hasUnit?.() !== false;
  return box.axes
    .map((a) => 2 * Math.hypot(...a.map((v, i) => v * (unit ? mmOf(space.scales[i] ?? 1, space.units[i] ?? "") : 1))))
    .map((v) => (unit ? mmText(v) : String(Number(v.toPrecision(3)))))
    .join(" × ");
}

/**
 * "Use a box…": a press lists the boxes drawn in the scene, whichever tool
 * drew them; choosing one gives it to `take`.  With none, it says where one
 * can be drawn.  The same in every plugin that works in a box.
 *
 *     boxPicker(ctx, (box) => this.setBox(box))
 */
export function boxPicker(ctx: Scene, take: (box: SharedBox & { from: string }) => void): HTMLElement {
  let open = false;
  const show = (on: boolean) => {
    open = on;
    press.setAttribute("aria-expanded", String(on));
    const boxes = on ? ctx.boxes.list() : [];
    list.update(JSON.stringify([on, boxes]) === "[false,[]]" ? undefined : boxes);
  };
  const press = button("Use a box…", () => show(!open), "A box drawn before, in Annotations or another tool: a copy of it is used here");
  press.setAttribute("aria-expanded", "false");
  const list = region((boxes: (SharedBox & { from: string })[] | undefined) =>
    boxes === undefined
      ? null
      : boxes.length === 0
        ? el("p", { class: "hint", role: "status" }, "No box is drawn in this scene. Draw one with Annotations, or in Track filtering, Download region or a cut of Anatomical.")
        : el(
            "ul",
            { class: "box-list", "aria-label": "Boxes in this scene" },
            ...boxes.map((b) =>
              el(
                "li",
                {},
                el(
                  "button",
                  {
                    type: "button",
                    class: "box-pick",
                    onclick: () => {
                      show(false);
                      press.focus();
                      take(b);
                    },
                  },
                  el("span", { class: "box-name" }, b.name),
                  el("span", { class: "hint" }, b.from),
                  el("span", { class: "readout" }, lengths(ctx, b)),
                ),
              ),
            ),
          ),
  );
  const whole = el("div", { class: "box-picker" }, press, list);
  whole.addEventListener("keydown", (e) => {
    if (!open || (e as KeyboardEvent).key !== "Escape") return;
    e.stopPropagation();
    show(false);
    press.focus();
  });
  return whole;
}
