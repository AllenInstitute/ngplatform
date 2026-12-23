/**
 * The orientation cube: the 3-D view's one control for turning, in its top
 * right corner.  It is turned exactly as the view is and seen in
 * perspective as the view sees the data (CUBE_EYE), its faces named by the
 * data's sides (R/L, A/P, S/I with the word beneath, else ±x, ±y, ±z), each
 * name turned by quarters to read upright.  Dragging it turns the view, its
 * front following the pointer; under the pointer a face, an edge or a
 * corner lights up, and a click turns the view to look from there.  Round
 * it, only while the pointer (or the keyboard) is there: quarter turns of
 * the object as seen, and Straighten (to the nearest standard view).
 */
import { el, iconButton, viewInk } from "@ngplatform/sdk/dom";
import { type Axes, letterBasis, pickCube, projectCube, pushTurn, type Quat, type QuarterTurn, shownOrientation, targetLetters, targetWords, type Vec3, visibleFaces, zoneOnFace } from "./geometry.js";

/**
 * The cube's block (CSS pixels square) and the cube's half-size in it, on a
 * roomy 3-D view and on a small one.  The nearest corner, in perspective, is
 * at most about 1.8 half-sizes out: within the block, clear of its arrows.
 */
export const CUBE_SIZES = { large: { block: 124, half: 25 }, small: { block: 92, half: 19 } } as const;
export type CubeSize = keyof typeof CUBE_SIZES;

/** A press that moves less than this (px) is a click. */
const DRAG_FROM = 3;

/** How much a face faces the viewer for each of the ink's three greys (`viewInk(…).faces`): lighter as it does on a dark view. */
const FACE_STEPS = [0.8, 0.45, 0];

export interface CubeActions {
  pick(target: Vec3): void;
  realign(): void;
  turn(how: QuarterTurn): void;
  /** The view's orientation now, which a drag starts from. */
  orientation(): Quat;
  /** While the cube is dragged: the view turns to `q` at once. */
  drag(q: Quat): void;
  /** A scroll over the cube, for the view beneath. */
  wheel(e: WheelEvent): void;
}

export class OrientationCube {
  readonly element: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private q: Quat = [0, 0, 0, 1];
  private axes: Axes | undefined;
  private hover: Vec3 | undefined;
  private drawn = "";

  private size: CubeSize = "large";
  /** A press on the cube: where, whether it has moved enough to be a drag, and the turn so far. */
  private press: { id: number; x: number; y: number; q: Quat; dragging: boolean } | undefined;

  constructor(private readonly actions: CubeActions) {
    this.canvas = el("canvas", { class: "view-aids-cube-canvas", role: "img", "aria-label": "Orientation cube" }) as HTMLCanvasElement;
    const turns: [string, string, string, QuarterTurn][] = [
      ["rotate-ccw", "Turn 90° anticlockwise", "ccw", "ccw"],
      ["arrow-up", "Turn 90° up", "up", "up"],
      ["rotate-cw", "Turn 90° clockwise", "cw", "cw"],
      ["arrow-left", "Turn 90° left", "left", "left"],
      ["arrow-right", "Turn 90° right", "right", "right"],
      ["arrow-down", "Turn 90° down", "down", "down"],
    ];
    this.element = el(
      "div",
      { class: "view-aids-cube view-aids-control over-3d", role: "group", "aria-label": "Turn the 3-D view" },
      this.canvas,
      ...turns.map(([icon, label, at, how]) => iconButton(icon, label, () => actions.turn(how), { "data-at": at })),
      iconButton("realign", "Straighten: turn to the nearest standard view", () => actions.realign(), { "data-at": "straighten" }),
    );
    this.canvas.addEventListener("pointerdown", (e) => {
      // Neither Neuroglancer nor a camera move in progress should take these.
      e.stopPropagation();
      if (e.button !== 0) return;
      this.press = { id: e.pointerId, x: e.clientX, y: e.clientY, q: this.actions.orientation(), dragging: false };
      this.canvas.setPointerCapture(e.pointerId);
    });
    this.canvas.addEventListener("pointermove", (e) => {
      const press = this.press;
      if (press === undefined || press.id !== e.pointerId) return this.setHover(this.pick(e));
      const dx = e.clientX - press.x;
      const dy = e.clientY - press.y;
      if (!press.dragging) {
        if (Math.hypot(dx, dy) < DRAG_FROM) return;
        press.dragging = true;
        this.setHover(undefined);
        this.element.classList.add("dragging");
      }
      // The cube's front follows the pointer: an arc of its half-size a radian.
      const { half } = CUBE_SIZES[this.size];
      press.q = pushTurn(press.q, dx / half, dy / half);
      press.x = e.clientX;
      press.y = e.clientY;
      this.actions.drag(press.q);
    });
    const end = (e: PointerEvent, click: boolean) => {
      const press = this.press;
      if (press === undefined || press.id !== e.pointerId) return;
      this.press = undefined;
      this.element.classList.remove("dragging");
      const target = this.pick(e);
      if (click && !press.dragging && target !== undefined) this.actions.pick(target);
      this.setHover(click ? target : undefined);
    };
    this.canvas.addEventListener("pointerup", (e) => end(e, true));
    this.canvas.addEventListener("pointercancel", (e) => end(e, false));
    this.canvas.addEventListener("pointerleave", () => this.setHover(undefined));
    this.canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    this.canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      this.actions.wheel(e);
    }, { passive: false });
    this.resize("large");
  }

  /** The cube's size: large on a roomy view, small on a small one. */
  resize(size: CubeSize): void {
    this.size = size;
    this.element.classList.toggle("small", size === "small");
    this.element.style.setProperty("--cube", `${CUBE_SIZES[size].block}px`);
    this.element.style.setProperty("--cube-hit", `${Math.ceil(CUBE_SIZES[size].half * 1.8)}px`);
  }

  /** Shows the view's orientation (drawn again only when it or the axes changed). */
  update(q: Quat, axes: Axes): void {
    // Drawn, and picked, with the display tilt: a click names the face, edge or corner drawn under it.
    this.q = shownOrientation(q);
    this.axes = axes;
    this.draw();
  }

  private pick(e: MouseEvent): Vec3 | undefined {
    const { half } = CUBE_SIZES[this.size];
    const rect = this.canvas.getBoundingClientRect();
    const sx = (e.clientX - rect.left - rect.width / 2) / half;
    const sy = (e.clientY - rect.top - rect.height / 2) / half;
    return pickCube(this.q, sx, sy);
  }

  private setHover(target: Vec3 | undefined): void {
    if (JSON.stringify(target) === JSON.stringify(this.hover)) return;
    this.hover = target;
    this.canvas.title = target === undefined || this.axes === undefined ? "" : `${this.axes.anatomical ? `Look from ${targetWords(target, this.axes)} (${targetLetters(target, this.axes)})` : `Look from ${targetWords(target, this.axes)}`}; drag to turn`;
    this.draw();
  }

  private draw(): void {
    const axes = this.axes;
    if (axes === undefined) return;
    const { block, half } = CUBE_SIZES[this.size];
    const dpr = Math.max(1, Math.min(3, globalThis.devicePixelRatio || 1));
    // The colours that read on the 3-D view's ground (src/ui/styles.css): the direction colours, greys and words.
    const ink = viewInk(this.canvas);
    const key = JSON.stringify([this.q.map((v) => v.toFixed(5)), axes.ends, this.hover, this.size, dpr, ink]);
    if (key === this.drawn) return;
    this.drawn = key;
    const size = Math.round(block * dpr);
    if (this.canvas.width !== size) {
      this.canvas.width = size;
      this.canvas.height = size;
    }
    const context = this.canvas.getContext("2d");
    if (context === null) return;
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, size, size);
    const c = block / 2;
    // Display coordinates (the cube spans −1..1) to the picture's CSS pixels, in perspective as the view is.
    const at = (p: Vec3): [number, number] => {
      const v = projectCube(this.q, p);
      return [c + v[0] * half, c + v[1] * half];
    };
    const path = (points: Vec3[]) => {
      context.beginPath();
      points.forEach((p, i) => (i === 0 ? context.moveTo(...at(p)) : context.lineTo(...at(p))));
      context.closePath();
    };
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.lineJoin = "round";
    const faces = visibleFaces(this.q);
    for (const face of faces) {
      path(face.corners);
      context.fillStyle = ink.faces[FACE_STEPS.findIndex((min) => face.facing >= min)];
      context.fill();
      const zone = this.hover && zoneOnFace(face.normal, this.hover);
      if (zone) {
        path(zone);
        context.fillStyle = ink.zone;
        context.fill();
      }
    }
    // Their names, written on the faces, turned by quarters to read as upright as they can.
    for (const face of faces) {
      if (face.facing < 0.2) continue;
      const k = face.normal.findIndex((v) => v !== 0);
      const letter = axes.ends[k][face.normal[k] > 0 ? 0 : 1];
      const { right, down } = letterBasis(face.normal, axes);
      // The face's own right and down as drawn there (foreshortened as the face is), in half-sizes.
      const along = (dir: Vec3): Vec3 => {
        const a = at(face.normal), b = at([0, 1, 2].map((i) => face.normal[i] + dir[i] * 0.01) as Vec3);
        return [(b[0] - a[0]) / (0.01 * half), (b[1] - a[1]) / (0.01 * half), 0];
      };
      const r0 = along(right);
      const d0 = along(down);
      const neg = (v: Vec3): Vec3 => [-v[0], -v[1], -v[2]];
      const [r, d] = ([
        [r0, d0],
        [d0, neg(r0)],
        [neg(r0), neg(d0)],
        [neg(d0), r0],
      ] as [Vec3, Vec3][]).reduce((best, next) => (next[1][1] > best[1][1] + 1e-6 ? next : best));
      const [ox, oy] = at(face.normal);
      context.save();
      context.setTransform(dpr * r[0], dpr * r[1], dpr * d[0], dpr * d[1], dpr * ox, dpr * oy);
      context.globalAlpha = Math.min(1, (face.facing - 0.2) / 0.3);
      context.fillStyle = ink.text;
      context.textAlign = "center";
      context.textBaseline = "middle";
      // The side's letter with its word beneath; the letter alone on the small cube, and for plain axes.
      // (The word only on a side seen squarely enough to read it.)
      const word = axes.anatomical && this.size === "large" && face.facing > 0.75 ? axes.words[k][face.normal[k] > 0 ? 0 : 1] : undefined;
      context.font = `600 ${letter.length > 2 ? 11 : this.size === "large" ? 16 : 13}px "Source Sans 3", system-ui, sans-serif`;
      context.fillText(letter, 0, word === undefined ? 0.5 : -6);
      if (word !== undefined) {
        context.font = `11px "Source Sans 3", system-ui, sans-serif`;
        context.fillText(word, 0, 9);
      }
      context.restore();
    }
    // Thin edges in the direction colours (an edge along x in dec-x, and so on): the only colour on it.
    context.lineWidth = 1;
    for (const face of faces) {
      const corners = face.corners;
      for (let i = 0; i < 4; ++i) {
        const a = corners[i];
        const b = corners[(i + 1) % 4];
        const axis = [0, 1, 2].find((j) => a[j] !== b[j])!;
        context.strokeStyle = ink.axes[axis];
        context.beginPath();
        context.moveTo(...at(a));
        context.lineTo(...at(b));
        context.stroke();
      }
    }
  }
}
