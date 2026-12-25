/**
 * The network's picture: the canvas, the moving layout, the camera, and what
 * the mouse and keys do.  What is shown comes from the model (`Shown`); what
 * is pointed at and chosen goes back to it.
 */
import { downloadBlob, el } from "@ngplatform/sdk/dom";
import { between, type Camera, camera, closer, fitted, moved, project, sight, type Sight, turned, under, type Vec3 } from "./camera.js";
import { Drawing, HIDDEN, IMAGE_SIDE, type LinkLook, type PointLook, SHOWN, type Style } from "./drawing.js";
import { type Forces, type Network, Simulation } from "./simulation.js";

export type Tool = "move" | "box" | "lasso";

export interface Host {
  /** The point's name, for its label. */
  label(point: number): string;
  /** What the card beside the mouse says. */
  describe(what: { point: number } | { link: number }): (Node | string)[];
  chose(points: Uint32Array | undefined, how: "set" | "add"): void;
  clicked(what: { point: number } | { link: number } | undefined, add: boolean): void;
  /** Running, settled, how quick: something the panel says has changed. */
  status(): void;
  failed(message: string): void;
}

const HEAT_END = 0.01;

export class NetworkView {
  readonly element: HTMLElement;
  private readonly canvas = el("canvas", { class: "nw-canvas", tabindex: 0, role: "img", "aria-label": "The network. Drag to move it, scroll to come closer; F fits it, Space runs or pauses the layout." });
  private readonly over = el("canvas", { class: "nw-over", "aria-hidden": "true" });
  private readonly card = el("div", { class: "nw-card", hidden: true });
  private gl: WebGL2RenderingContext | undefined;
  private sim: Simulation | undefined;
  private drawing: Drawing | undefined;
  private network: Network | undefined;
  private cam: Camera = camera(2);
  private goal: { from: Camera; to: Camera; start: number; time: number } | undefined;
  private frame = 0;
  private dirty = false;
  private heat = 0;
  running = false;
  private steps = 600;
  private tool: Tool = "move";
  private hover: { point: number } | { link: number } | undefined;
  private mouse: [number, number] | undefined;
  private drag: { kind: "move" | "turn" | "point" | "area" | "push"; at: [number, number]; from: [number, number]; point?: number; where?: Vec3; path: [number, number][]; far: boolean; add: boolean } | undefined;
  private held = new Set<number>();
  /** Points with a label, the most important first, and where they were last seen. */
  private labelled: Uint32Array = new Uint32Array(0);
  private ringed: Uint32Array = new Uint32Array(0);
  private groups: string[] | undefined;
  private look: PointLook | undefined;
  private rate = { since: 0, frames: 0, value: 0 };
  private readonly resized: ResizeObserver | undefined;
  /** The points were not yet seen: the view fits itself to them while they spread. */
  private follow = true;

  constructor(private readonly host: Host) {
    this.element = el("div", { class: "nw-view" }, this.canvas, this.over, this.card);
    const { canvas } = this;
    canvas.addEventListener("pointerdown", (e) => this.down(e));
    canvas.addEventListener("pointermove", (e) => this.moveTo(e));
    canvas.addEventListener("pointerup", (e) => this.up(e));
    canvas.addEventListener("pointercancel", (e) => this.up(e));
    canvas.addEventListener("pointerleave", () => {
      this.mouse = undefined;
      this.point(undefined);
    });
    canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    canvas.addEventListener("wheel", (e) => this.wheel(e), { passive: false });
    canvas.addEventListener("dblclick", (e) => {
      const hit = this.pick(this.at(e));
      if (hit !== undefined && "point" in hit) this.goTo(hit.point);
    });
    canvas.addEventListener("keydown", (e) => this.key(e));
    canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      this.stop();
      this.sim = this.drawing = undefined;
      this.host.failed("The graphics card let go of the network. Open it again.");
    });
    if (typeof ResizeObserver !== "undefined") {
      this.resized = new ResizeObserver(() => this.redraw());
      this.resized.observe(this.element);
    }
  }

  // ------------------------------------------------------------- the network

  /** Shows another network, or the same with other groups, lengths or dimensions; `keep`: from where its points are. */
  set(network: Network, keep = false): void {
    const at = keep && this.sim?.points === network.points ? this.sim.readPositions() : undefined;
    this.clear();
    try {
      this.gl ??= this.canvas.getContext("webgl2", { antialias: true, alpha: true, premultipliedAlpha: true, powerPreference: "high-performance" }) ?? undefined;
      if (this.gl === undefined) throw new Error("this browser or computer gives no WebGL2");
      // Going up to 3-D from a flat layout, points need some depth to part along.
      if (at !== undefined && network.dimensions === 3 && at.every((v, i) => i % 3 !== 2 || v === 0)) for (let i = 2; i < at.length; i += 3) at[i] = Math.sin(i * 12.9898) * 20;
      this.network = at === undefined ? network : { ...network, positions: at };
      this.sim = new Simulation(this.gl, this.network);
      this.drawing = new Drawing(this.gl, network.points, this.sim.width, network.links);
    } catch (e) {
      this.clear();
      this.host.failed((e as Error).message);
      return;
    }
    if (this.cam.dimensions !== network.dimensions || at === undefined) {
      this.cam = camera(network.dimensions);
      this.follow = true;
      this.cam = fitted(this.cam, this.network.positions, ...this.size());
    }
    this.redraw();
  }

  clear(): void {
    this.stop();
    this.sim?.dispose();
    this.drawing?.dispose();
    this.sim = this.drawing = undefined;
    this.held.clear();
    this.hover = undefined;
  }

  show(points: PointLook, links: LinkLook, style: Style, labelled: Uint32Array, ringed: Uint32Array, groups: string[] | undefined): void {
    if (this.drawing === undefined) return;
    if (points !== this.look) this.drawing.setPoints(points);
    this.look = points;
    this.drawing.setLinks(links);
    this.drawing.style = style;
    this.labelled = labelled;
    this.ringed = ringed;
    this.groups = groups;
    this.redraw();
  }

  setPictures(pictures: TexImageSource[]): void {
    this.drawing?.setImages(pictures);
    this.redraw();
  }

  setForces(forces: Forces, steps: number, radii?: Float32Array): void {
    this.steps = steps;
    if (this.sim === undefined) return;
    this.sim.forces = forces;
    if (radii !== undefined) this.sim.setRadii(radii);
  }

  positions(): Float32Array | undefined {
    return this.sim?.readPositions();
  }

  // --------------------------------------------------------------- the layout

  /** From full heat, or on from where it paused. */
  start(heat = 1): void {
    if (this.sim === undefined) return;
    this.heat = heat;
    this.running = true;
    this.host.status();
    this.redraw();
  }
  toggle(): void {
    if (this.running) {
      this.running = false;
      this.host.status();
    } else this.start(this.heat > HEAT_END ? this.heat : 1);
  }
  /** One step, paused. */
  once(): void {
    this.running = false;
    this.sim?.step(Math.max(this.heat, 0.1));
    this.redraw();
    this.host.status();
  }
  private stop(): void {
    this.running = false;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
  }
  /** Pictures a second, while it runs. */
  get speed(): number {
    return this.rate.value;
  }
  /** How far the layout has cooled, 0 to 1. */
  get progress(): number {
    return this.steps === 0 ? 0 : Math.min(1, Math.log(Math.max(this.heat, 1e-9)) / Math.log(HEAT_END));
  }

  hold(points: Iterable<number>, held: boolean): void {
    const { sim } = this;
    if (sim === undefined) return;
    const which = Uint32Array.from(points);
    const at = this.drawing!.where(sim.positions, which);
    which.forEach((p, k) => {
      sim.place(p, [at[3 * k], at[3 * k + 1], at[3 * k + 2]], held);
      if (held) this.held.add(p);
      else this.held.delete(p);
    });
    this.redraw();
  }
  get holding(): number {
    return this.held.size;
  }

  // --------------------------------------------------------------- the camera

  private ratio(): number {
    return Math.min(2, globalThis.devicePixelRatio || 1);
  }
  private size(): [number, number] {
    const r = this.ratio();
    return [Math.max(1, Math.round(this.element.clientWidth * r)), Math.max(1, Math.round(this.element.clientHeight * r))];
  }
  private sight(): Sight {
    return sight(this.cam, ...this.size());
  }
  private far(s: Sight): number {
    return this.cam.dimensions === 3 ? s.pixels / this.cam.zoom : 0;
  }
  private goCamera(to: Camera, time = 500): void {
    this.follow = false;
    this.goal = { from: this.cam, to, start: performance.now(), time: globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? 0 : time };
    this.redraw();
  }
  /** Everything drawn, or these points, in the view. */
  fit(points?: ArrayLike<number>): void {
    const at = this.positions();
    if (at !== undefined) this.goCamera(fitted(this.cam, at, ...this.size(), 0.08, points ?? this.drawn()));
  }
  goTo(point: number): void {
    if (this.sim === undefined) return;
    const at = this.drawing!.where(this.sim.positions, Uint32Array.of(point));
    this.goCamera({ ...this.cam, middle: [at[0], at[1], at[2]], zoom: Math.max(this.cam.zoom, 3 * this.ratio()) });
  }
  /** The points drawn, those without a link aside when others have some: they drift far out. */
  private drawn(): Uint32Array | undefined {
    const n = this.sim?.points ?? 0;
    const linked = new Uint8Array(n);
    for (const p of this.network?.links ?? []) linked[p] = 1;
    const some = linked.includes(1);
    const { state } = this.look ?? {};
    const out: number[] = [];
    for (let i = 0; i < n; ++i) if ((!some || linked[i] === 1) && (state === undefined || state[i] !== HIDDEN)) out.push(i);
    return out.length === 0 ? undefined : Uint32Array.from(out);
  }

  setTool(tool: Tool): void {
    this.tool = tool;
    this.canvas.classList.toggle("nw-cross", tool !== "move");
  }

  // ------------------------------------------------------------ each picture

  redraw(): void {
    this.dirty = true;
    if (this.frame === 0 && this.drawing !== undefined) this.frame = requestAnimationFrame((t) => this.tick(t));
  }

  private tick(time: number): void {
    this.frame = 0;
    const { sim, drawing, canvas, over } = this;
    if (sim === undefined || drawing === undefined || this.element.clientWidth === 0) return;
    if (this.running) {
      sim.mouse = this.drag?.kind === "push" && this.mouse !== undefined ? { at: under(this.sight(), ...this.mouse, this.cam.middle), reach: (150 * this.ratio()) / this.cam.zoom } : undefined;
      sim.step(this.heat);
      if (this.steps > 0) this.heat *= HEAT_END ** (1 / this.steps);
      if (this.heat <= HEAT_END && this.steps > 0 && this.drag === undefined) {
        this.running = false;
        this.host.status();
      }
      ++this.rate.frames;
      if (time - this.rate.since > 1000) {
        this.rate = { since: time, frames: 0, value: this.rate.since === 0 ? 0 : (this.rate.frames * 1000) / (time - this.rate.since) };
        if (this.follow) this.cam = { ...fitted(this.cam, sim.readPositions(), ...this.size(), 0.08, this.drawn()), turn: this.cam.turn, tip: this.cam.tip };
        this.host.status();
      }
    } else this.rate.since = 0;
    if (this.goal !== undefined) {
      const t = this.goal.time === 0 ? 1 : (performance.now() - this.goal.start) / this.goal.time;
      this.cam = t >= 1 ? this.goal.to : between(this.goal.from, this.goal.to, Math.max(0, t));
      if (t >= 1) this.goal = undefined;
    }
    const [w, h] = this.size();
    for (const c of [canvas, over]) {
      if (c.width === w && c.height === h) continue;
      c.width = w;
      c.height = h;
    }
    this.dirty = false;
    const s = this.sight();
    drawing.draw(sim.positions, s, this.ratio(), this.far(s));
    this.write(s);
    if (this.running || this.goal !== undefined || this.dirty) this.redraw();
  }

  /** Labels, rings and the area being drawn, over the picture. */
  private write(s: Sight): void {
    const context = this.over.getContext("2d");
    if (context === null || this.sim === undefined || this.drawing === undefined) return;
    const r = this.ratio();
    context.clearRect(0, 0, s.width, s.height);
    const css = getComputedStyle(this.element);
    const [ink, ground] = [css.color, css.backgroundColor];
    context.font = `${12 * r}px ${css.fontFamily}`;
    context.textAlign = "center";
    context.lineJoin = "round";
    const hovered = this.hover !== undefined && "point" in this.hover ? [this.hover.point] : [];
    const which = Uint32Array.from([...hovered, ...this.ringed, ...this.labelled]);
    const at = this.drawing.where(this.sim.positions, which);
    const across = (p: number, w: number) => Math.max(1, (this.look?.sizes[p] ?? 1) * (this.drawing!.style.growPoints ? s.pixels / w : r * (this.cam.dimensions === 3 ? this.far(s) / w : 1)));
    const taken: [number, number, number, number][] = [];
    const words = (text: string, x: number, y: number, strong: boolean): boolean => {
      const w = context.measureText(text).width / 2 + 3 * r;
      const box: [number, number, number, number] = [x - w, y - 12 * r, x + w, y + 4 * r];
      if (!strong && taken.some((t) => t[0] < box[2] && box[0] < t[2] && t[1] < box[3] && box[1] < t[3])) return false;
      taken.push(box);
      context.lineWidth = 3 * r;
      context.strokeStyle = ground;
      context.strokeText(text, x, y);
      context.fillStyle = ink;
      context.fillText(text, x, y);
      return true;
    };
    if (this.groups !== undefined) {
      const m = this.sim.groupMiddles();
      context.font = `600 ${14 * r}px ${css.fontFamily}`;
      this.groups.map((name, g) => [name, g, m[4 * g + 3]] as const).filter(([, , n]) => n > 0).sort((a, b) => b[2] - a[2]).slice(0, 60).forEach(([name, g]) => {
        const [x, y, w] = project(s, m[4 * g], m[4 * g + 1], m[4 * g + 2]);
        if (w > 0) words(name, x, y, false);
      });
      context.font = `${12 * r}px ${css.fontFamily}`;
    }
    const seen = new Set<number>();
    which.forEach((p, k) => {
      const [x, y, w] = project(s, at[3 * k], at[3 * k + 1], at[3 * k + 2]);
      if (w <= 0 || x < 0 || y < 0 || x > s.width || y > s.height || seen.has(p)) return;
      seen.add(p);
      const half = across(p, w) / 2;
      const strong = k < hovered.length + this.ringed.length;
      if (strong) {
        context.lineWidth = 1.5 * r;
        context.strokeStyle = ink;
        context.beginPath();
        context.arc(x, y, half + 3 * r, 0, 2 * Math.PI);
        context.stroke();
      }
      if (k < hovered.length || strong ? this.ringed.length <= 40 || k < hovered.length : this.look?.state[p] === SHOWN) words(this.host.label(p).slice(0, 60), x, y - half - 5 * r, k < hovered.length);
    });
    const { drag } = this;
    if (drag?.kind === "area" && drag.path.length > 1) {
      context.beginPath();
      this.outline(drag).forEach(([x, y], i) => (i === 0 ? context.moveTo(x, y) : context.lineTo(x, y)));
      context.closePath();
      context.lineWidth = r;
      context.strokeStyle = ink;
      context.setLineDash([4 * r, 3 * r]);
      context.stroke();
      context.setLineDash([]);
    }
  }

  /** The picture as shown, labels and all. */
  async save(name: string): Promise<void> {
    const { sim, drawing } = this;
    if (sim === undefined || drawing === undefined) return;
    const s = this.sight();
    // Drawn now: the canvas keeps its picture only until the browser has shown it.
    drawing.draw(sim.positions, s, this.ratio(), this.far(s));
    const out = el("canvas", { width: s.width, height: s.height });
    const context = out.getContext("2d")!;
    context.drawImage(this.canvas, 0, 0);
    context.drawImage(this.over, 0, 0);
    const blob = await new Promise<Blob | null>((done) => out.toBlob(done, "image/png"));
    if (blob !== null) downloadBlob(blob, `${name}.png`);
  }

  /** The picture alone, or beside the views again. */
  whole(): void {
    if (document.fullscreenElement === this.element) void document.exitFullscreen();
    else void this.element.requestFullscreen?.().catch(() => this.host.failed("The browser did not allow full screen."));
  }

  // ---------------------------------------------------------- mouse and keys

  private at(e: MouseEvent): [number, number] {
    const b = this.canvas.getBoundingClientRect();
    const r = this.ratio();
    return [(e.clientX - b.left) * r, (e.clientY - b.top) * r];
  }
  private pick(at: [number, number]): { point: number } | { link: number } | undefined {
    if (this.sim === undefined || this.drawing === undefined) return undefined;
    const s = this.sight();
    return this.drawing.pick(this.sim.positions, s, this.ratio(), this.far(s), ...at);
  }
  private outline(d: { from: [number, number]; at: [number, number]; path: [number, number][] }): [number, number][] {
    return this.tool === "lasso" ? d.path : [d.from, [d.at[0], d.from[1]], d.at, [d.from[0], d.at[1]]];
  }

  private down(e: PointerEvent): void {
    if (this.sim === undefined) return;
    this.canvas.focus({ preventScroll: true });
    this.canvas.setPointerCapture?.(e.pointerId);
    const at = this.at(e);
    const flat = this.cam.dimensions === 2;
    const base = { at, from: at, path: [at], far: false, add: e.ctrlKey || e.metaKey };
    this.goal = undefined;
    if (e.button === 2 && flat) {
      this.mouse = at;
      this.drag = { ...base, kind: "push" };
      if (this.running || this.heat > 0) this.start(Math.max(this.heat, 0.3));
      return;
    }
    if (e.button === 0 && (this.tool !== "move" || e.shiftKey)) return void (this.drag = { ...base, kind: "area" });
    const hit = e.button === 0 ? this.pick(at) : undefined;
    if (hit !== undefined && "point" in hit) {
      const p = this.drawing!.where(this.sim.positions, Uint32Array.of(hit.point));
      this.drag = { ...base, kind: "point", point: hit.point, where: [p[0], p[1], p[2]] };
    } else this.drag = { ...base, kind: flat || e.button !== 0 ? "move" : "turn" };
  }

  private moveTo(e: PointerEvent): void {
    const at = this.at(e);
    this.mouse = at;
    const { drag, sim } = this;
    if (sim === undefined) return;
    if (drag === undefined) return this.point(this.pick(at));
    const [dx, dy] = [at[0] - drag.at[0], at[1] - drag.at[1]];
    if (Math.hypot(at[0] - drag.from[0], at[1] - drag.from[1]) > 4 * this.ratio()) drag.far = true;
    if (!drag.far) return;
    this.card.hidden = true;
    const s = this.sight();
    if (drag.kind === "move" || drag.kind === "turn") {
      this.follow = false;
      this.cam = drag.kind === "turn" ? turned(this.cam, dx / this.ratio(), dy / this.ratio()) : moved(this.cam, dx, dy, s);
    } else if (drag.kind === "point") {
      drag.where = under(s, ...at, drag.where!);
      sim.place(drag.point!, drag.where, true);
      // Its neighbours follow, unless the layout is paused: then it stays where it is put.
      if (this.running) this.heat = Math.max(this.heat, 0.3);
      else if (this.heat > 0 && this.heat <= HEAT_END) this.start(0.3);
    } else if (drag.kind === "area") drag.path.push(at);
    drag.at = at;
    this.redraw();
  }

  private up(e: PointerEvent): void {
    const { drag, sim } = this;
    this.drag = undefined;
    if (drag === undefined || sim === undefined) return;
    if (drag.kind === "point" && drag.far) {
      if (!this.held.has(drag.point!)) sim.place(drag.point!, drag.where!, false);
    } else if (drag.kind === "area" && drag.far) {
      this.host.chose(this.inside(this.outline(drag)), drag.add ? "add" : "set");
    } else if (!drag.far && e.button === 0 && e.type === "pointerup") this.host.clicked(this.pick(drag.from), drag.add || e.shiftKey);
    this.redraw();
  }

  /** The points drawn inside an outline in the view. */
  private inside(path: [number, number][]): Uint32Array {
    const at = this.positions()!;
    const s = this.sight();
    const out: number[] = [];
    for (let i = 0; i < at.length / 3; ++i) {
      if (this.look?.state[i] === HIDDEN) continue;
      const [x, y, w] = project(s, at[3 * i], at[3 * i + 1], at[3 * i + 2]);
      if (w <= 0) continue;
      let odd = false;
      for (let a = 0, b = path.length - 1; a < path.length; b = a++) if (path[a][1] > y !== path[b][1] > y && x < ((path[b][0] - path[a][0]) * (y - path[a][1])) / (path[b][1] - path[a][1]) + path[a][0]) odd = !odd;
      if (odd) out.push(i);
    }
    return Uint32Array.from(out);
  }

  private wheel(e: WheelEvent): void {
    if (this.sim === undefined) return;
    e.preventDefault();
    this.follow = false;
    this.goal = undefined;
    const lines = e.deltaMode === 1 ? 16 : 1;
    this.cam = closer(this.cam, Math.exp(-e.deltaY * lines * 0.0015), ...this.at(e), this.sight());
    this.redraw();
  }

  private key(e: KeyboardEvent): void {
    const [w, h] = this.size();
    const s = this.sight();
    const step = 40 * this.ratio();
    const go = (c: Camera) => {
      this.follow = false;
      this.cam = c;
    };
    const arrows: Record<string, [number, number]> = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (arrows[e.key] !== undefined) go(this.cam.dimensions === 3 && !e.shiftKey ? turned(this.cam, ...(arrows[e.key].map((v) => v / 2) as [number, number])) : moved(this.cam, ...arrows[e.key], s));
    else if (e.key === "+" || e.key === "=") go(closer(this.cam, 1.25, w / 2, h / 2, s));
    else if (e.key === "-") go(closer(this.cam, 0.8, w / 2, h / 2, s));
    else if (e.key === "f" || e.key === "F") this.fit();
    else if (e.key === " ") this.toggle();
    else if (e.key === "Escape") this.host.chose(undefined, "set");
    else return;
    e.preventDefault();
    e.stopPropagation();
    this.redraw();
  }

  /** What the mouse is over: ringed, and said beside it. */
  private point(what: { point: number } | { link: number } | undefined): void {
    const same = JSON.stringify(what) === JSON.stringify(this.hover);
    this.hover = what;
    this.canvas.classList.toggle("nw-on", what !== undefined);
    this.card.hidden = what === undefined;
    if (what !== undefined && this.mouse !== undefined) {
      if (!same) this.card.replaceChildren(...this.host.describe(what));
      const r = this.ratio();
      const [x, y] = [this.mouse[0] / r, this.mouse[1] / r];
      const right = x > this.element.clientWidth / 2;
      const low = y > this.element.clientHeight / 2;
      Object.assign(this.card.style, { left: right ? "" : `${x + 14}px`, right: right ? `${this.element.clientWidth - x + 14}px` : "", top: low ? "" : `${y + 14}px`, bottom: low ? `${this.element.clientHeight - y + 14}px` : "" });
    }
    if (!same) this.redraw();
  }

  dispose(): void {
    this.clear();
    this.resized?.disconnect();
    this.gl?.getExtension("WEBGL_lose_context")?.loseContext();
    this.element.remove();
  }
}

/** A picture from an address, as the points show it; undefined when it cannot be had. */
export async function picture(url: string): Promise<HTMLCanvasElement | undefined> {
  const image = new Image();
  image.crossOrigin = "anonymous";
  image.src = url;
  try {
    await image.decode();
  } catch {
    return undefined;
  }
  const c = el("canvas", { width: IMAGE_SIDE, height: IMAGE_SIDE });
  const scale = IMAGE_SIDE / Math.max(image.naturalWidth, image.naturalHeight, 1);
  const [w, h] = [image.naturalWidth * scale, image.naturalHeight * scale];
  c.getContext("2d")!.drawImage(image, (IMAGE_SIDE - w) / 2, (IMAGE_SIDE - h) / 2, w, h);
  return c;
}
