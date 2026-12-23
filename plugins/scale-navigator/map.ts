/**
 * The map in the corner of the first section, there once the views are
 * zoomed in: a slice of the whole image with the part on screen and the
 * finer layers outlined (press or drag to go there), and the zoom scale
 * under it, from the whole down to its voxels.  Geometry: ./locator.ts.
 */
import { el, iconButton, readout, viewInk } from "@ngplatform/sdk/dom";
import { lengthText } from "./hierarchy.js";
import type { Rect } from "./locator.js";

/** The map's longer side, px. */
export const MAP_SIDE = 132;

export interface MapScene {
  /** The whole's rectangle and the others', in the section's px. */
  whole: Rect;
  view: Rect;
  zooms: (Rect & { cut: boolean; name: string })[];
  /** Where the position is, in the section's px. */
  at: [number, number];
  /** Paints the slice into a picture of the given size (device pixels), a pixel of it at the section's px given by `place`; false: none to paint. */
  paint(width: number, height: number, place: (x: number, y: number) => [number, number]): Uint8ClampedArray | undefined;
  /** Changes when the slice does. */
  sliceKey: string;
  scale: { place: number; stops: { place: number; title: string }[]; across: number; pixel: number };
}

export interface MapActions {
  /** To a place in the section (its px).  A drag is many of these: the workspace makes one undo step of it once it rests. */
  go(x: number, y: number): void;
  zoom(place: number): void;
  collapse(collapsed: boolean): void;
  /** A drag has ended (one that zoomed out to the whole leaves nothing for the map to show). */
  rest(): void;
}

export class LocatorMap {
  readonly element: HTMLElement;
  private readonly canvas = el("canvas", { class: "scale-nav-map-canvas", role: "img" });
  private readonly picture = document.createElement("canvas");
  private readonly slider = el("input", { type: "range", min: 0, max: 1000, step: 1, class: "scale-nav-zoom", "aria-label": "Zoom" });
  private readonly marks = el("div", { class: "scale-nav-marks", "aria-hidden": "true" });
  private readonly across = readout("");
  private readonly pixel = readout("");
  private readonly body: HTMLElement;
  private readonly open: HTMLButtonElement;
  private scene: MapScene | undefined;
  private drawn = "";
  private sliced = "";
  private hasPicture = false;
  /** A drag on the map or the scale: the map stays however far it zooms out. */
  busy = false;

  constructor(private readonly actions: MapActions) {
    const hide = iconButton("close", "Hide the map", () => actions.collapse(true));
    this.open = iconButton("compass", "Show where this is in the whole image", () => actions.collapse(false));
    this.open.classList.add("scale-nav-open");
    this.body = el(
      "div",
      { class: "scale-nav-map", role: "group", "aria-label": "Where this is" },
      el("div", { class: "scale-nav-map-view" }, this.canvas, hide),
      el("div", { class: "scale-nav-scale" }, this.marks, this.slider),
      el(
        "div",
        { class: "scale-nav-sizes" },
        el("span", { title: "The width of this view" }, this.across),
        el("span", { title: "The size of a screen pixel" }, this.pixel, " / px"),
      ),
    );
    // The app's own ground, dark in the dark theme: a section's can be light there, and the picture is dark round its edges.
    this.element = el("div", { class: "scale-nav-locator over-3d", hidden: true }, this.body, this.open);
    this.canvas.addEventListener("pointerdown", (e) => this.drag(e));
    this.slider.addEventListener("input", () => actions.zoom(Number(this.slider.value) / 1000));
    this.slider.addEventListener("pointerdown", () => (this.busy = true));
    for (const type of ["pointerup", "pointercancel", "change"]) this.slider.addEventListener(type, () => this.rest());
  }

  private rest(): void {
    this.busy = false;
    this.actions.rest();
  }

  private get ratio(): number {
    return MAP_SIDE / Math.max(this.scene!.whole.x1 - this.scene!.whole.x0, this.scene!.whole.y1 - this.scene!.whole.y0);
  }

  private drag(e: PointerEvent): void {
    if (e.button !== 0 || this.scene === undefined) return;
    e.preventDefault();
    const canvas = this.canvas;
    const go = (m: PointerEvent) => {
      const r = canvas.getBoundingClientRect();
      const { whole } = this.scene!;
      const x = Math.min(Math.max(m.clientX - r.left, 0), r.width);
      const y = Math.min(Math.max(m.clientY - r.top, 0), r.height);
      this.actions.go(whole.x0 + x / this.ratio, whole.y0 + y / this.ratio);
    };
    this.busy = true;
    canvas.setPointerCapture(e.pointerId);
    const end = () => {
      this.rest();
      canvas.removeEventListener("pointermove", go);
      canvas.removeEventListener("pointerup", end);
      canvas.removeEventListener("pointercancel", end);
    };
    canvas.addEventListener("pointermove", go);
    canvas.addEventListener("pointerup", end);
    canvas.addEventListener("pointercancel", end);
    go(e);
  }

  hide(): void {
    this.element.hidden = true;
  }

  /** Shows it `right` and `bottom` px from the overlay's corner. */
  show(scene: MapScene, collapsed: boolean, right: number, bottom: number): void {
    this.scene = scene;
    this.element.hidden = false;
    this.element.style.right = `${right}px`;
    this.element.style.bottom = `${bottom}px`;
    this.body.hidden = collapsed;
    this.open.hidden = !collapsed;
    if (collapsed) return;
    const dpr = window.devicePixelRatio || 1;
    const k = this.ratio;
    const ink = viewInk(this.element);
    const key = JSON.stringify([scene.whole, scene.view, scene.zooms, scene.at, scene.scale, scene.sliceKey, dpr, ink.line, ink.accent]);
    if (key === this.drawn) return;
    this.drawn = key;
    const width = Math.max(8, Math.round((scene.whole.x1 - scene.whole.x0) * k));
    const height = Math.max(8, Math.round((scene.whole.y1 - scene.whole.y0) * k));
    this.drawSlice(scene, Math.round(width * dpr), Math.round(height * dpr), k * dpr);
    this.drawMap(scene, width, height, k, dpr);
    this.drawScale(scene.scale);
  }

  private drawSlice(scene: MapScene, w: number, h: number, k: number): void {
    const key = `${scene.sliceKey}:${w}x${h}`;
    if (key === this.sliced) return;
    this.sliced = key;
    const pixels = scene.paint(w, h, (x, y) => [scene.whole.x0 + x / k, scene.whole.y0 + y / k]);
    this.hasPicture = pixels !== undefined;
    if (pixels === undefined) return;
    this.picture.width = w;
    this.picture.height = h;
    this.picture.getContext("2d")!.putImageData(new ImageData(pixels as Uint8ClampedArray<ArrayBuffer>, w, h), 0, 0);
  }

  private drawMap(scene: MapScene, width: number, height: number, k: number, dpr: number): void {
    const { canvas } = this;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    const c = canvas.getContext("2d")!;
    const ink = viewInk(this.element);
    if (this.hasPicture) c.drawImage(this.picture, 0, 0, canvas.width, canvas.height);
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    const box = (r: Rect, colour: string, line: number, least: number) => {
      let [x, y, w, h] = [(r.x0 - scene.whole.x0) * k, (r.y0 - scene.whole.y0) * k, (r.x1 - r.x0) * k, (r.y1 - r.y0) * k];
      if (w < least) [x, w] = [x + w / 2 - least / 2, least];
      if (h < least) [y, h] = [y + h / 2 - least / 2, least];
      [x, y, w, h] = [Math.round(x) + 0.5, Math.round(y) + 0.5, Math.max(1, Math.round(w) - 1), Math.max(1, Math.round(h) - 1)];
      c.strokeStyle = ink.keyline;
      c.lineWidth = line + 2;
      c.strokeRect(x, y, w, h);
      c.strokeStyle = colour;
      c.lineWidth = line;
      c.strokeRect(x, y, w, h);
    };
    for (const z of scene.zooms) {
      // A zoom this section does not cut is over or under it: dashed.
      c.setLineDash(z.cut ? [] : [2, 2]);
      box(z, ink.line, 1, 3);
    }
    c.setLineDash([]);
    box(scene.view, ink.hover, 1.5, 5);
    // The view too small to find by eye: lines to it from the map's edges.
    if ((scene.view.x1 - scene.view.x0) * k < 10) {
      const x = Math.round((scene.at[0] - scene.whole.x0) * k) + 0.5;
      const y = Math.round((scene.at[1] - scene.whole.y0) * k) + 0.5;
      c.strokeStyle = ink.leader;
      c.lineWidth = 1;
      c.beginPath();
      for (const [x0, y0, x1, y1] of [
        [0, y, x - 6, y],
        [x + 6, y, width, y],
        [x, 0, x, y - 6],
        [x, y + 6, x, height],
      ]) {
        c.moveTo(x0, y0);
        c.lineTo(x1, y1);
      }
      c.stroke();
    }
    const { value, unit } = lengthText(scene.scale.across);
    canvas.setAttribute("aria-label", `A map of the whole image: this view is ${value} ${unit} wide. Press to go to a place.`);
  }

  private drawScale(scale: MapScene["scale"]): void {
    if (!this.busy) this.slider.value = String(Math.round(scale.place * 1000));
    const across = lengthText(scale.across);
    this.across.set(across);
    this.pixel.set(lengthText(scale.pixel));
    this.slider.setAttribute("aria-valuetext", `this view is ${across.value} ${across.unit} wide`);
    this.slider.title = `Zoom. Marks: ${scale.stops.map((s) => s.title).join("; ")}.`;
    this.marks.replaceChildren(...scale.stops.map((s) => el("span", { style: `left:${(100 * s.place).toFixed(2)}%` })));
  }
}
