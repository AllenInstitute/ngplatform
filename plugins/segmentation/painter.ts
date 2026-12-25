/**
 * Drawing in the views with the mouse.  While on, the left button in a
 * view belongs to the drawing tool (Neuroglancer does not see it), and
 * everything else stays Neuroglancer's: the wheel moves through sections,
 * Ctrl+wheel zooms, Ctrl+click annotates, the right button moves the
 * position, and holding Space gives the left button back to move the view
 * (Neuroglancer's own Space, which changes the layout, is held back while
 * drawing).  Alt+wheel over a 2-D view sizes the brush, in place of
 * Neuroglancer's depth range of annotations.
 *
 * Tools draw in the 2-D views only: the 3-D view stays Neuroglancer's (the
 * left button rotates it), but for cuts, which are drawn in either.  The point under the pointer is found from the
 * view's own projection (exact, at once, at any zoom).  A ring shows the
 * brush's size, in the colour it paints (dashed when it erases), with the
 * size or the segment's name under it for a moment when either changes; a
 * dragged box is drawn for quick select, and the lasso's outline as it is
 * drawn.
 */
import type { Disposer, PlatformContext, ViewPanelInfo } from "@ngplatform/sdk";
import { unprojector } from "../annotations/geometry.js";

export interface ViewPoint {
  /** The global position under the pointer. */
  global: number[];
  /** Pixels from the view's top left. */
  x: number;
  y: number;
  /** Depth through the section per unit of each global dimension, and pixels per unit in its plane. */
  depthPerUnit: Map<number, number>;
  pixelsPerUnit: Map<number, number>;
}

export interface PainterHandler {
  down(p: ViewPoint, e: MouseEvent): void;
  drag(p: ViewPoint, e: MouseEvent): void;
  up(): void;
  /** The brush ring's radius in pixels at a point of a 2-D view; undefined for no ring. */
  ring(p: ViewPoint): number | undefined;
  /** The colour the brush paints; none when it erases. */
  look(): { colour?: string };
  /** Dragging draws a box (quick select) rather than a stroke. */
  boxDrag(): boolean;
  /** Dragging draws an outline, closed back to its start (the lasso). */
  pathDrag(): boolean;
  /** Dragging cuts, in any view: along a line, or round an outline; undefined when it does not. */
  cuts(): "line" | "outline" | undefined;
  /** A cut drawn: its points in the view's pixels. */
  cut(panel: ViewPanelInfo, points: { x: number; y: number }[]): void;
  /** Alt+wheel over a 2-D view, in notches (up is positive); returns whether it was used. */
  wheel(notches: number): boolean;
}

/** How long the brush's size or the segment's name shows by the ring after it changes (ms). */
const CAPTION_MS = 1200;

export class Painter {
  private on = false;
  private space = false;
  private dragging: ViewPanelInfo | undefined;
  private readonly overlay: { element: HTMLElement; dispose(): void };
  private readonly ringElement: HTMLElement;
  private readonly captionElement: HTMLElement;
  private captionTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly boxElement: HTMLElement;
  private boxStart: [number, number] | undefined;
  private readonly pathElement: SVGSVGElement;
  private readonly pathShape: SVGPolygonElement;
  /** The lasso's outline so far, in the overlay's pixels; undefined when not drawing one. */
  private path: [number, number][] | undefined;
  /** The cut being drawn along `path`. */
  private cutting: "line" | "outline" | undefined;
  /** The last pointer event over a view, to redraw the ring when the brush changes. */
  private lastMove: MouseEvent | undefined;
  private readonly offs: Disposer[] = [];

  constructor(
    private readonly ctx: PlatformContext,
    private readonly handler: PainterHandler,
  ) {
    this.overlay = ctx.ui.overlay();
    this.ringElement = document.createElement("div");
    this.ringElement.className = "sg-ring";
    this.captionElement = document.createElement("span");
    this.captionElement.className = "sg-caption";
    this.captionElement.hidden = true;
    this.ringElement.append(this.captionElement);
    this.boxElement = document.createElement("div");
    this.boxElement.className = "sg-box";
    const NS = "http://www.w3.org/2000/svg";
    this.pathElement = document.createElementNS(NS, "svg");
    this.pathElement.setAttribute("class", "sg-path");
    this.pathShape = document.createElementNS(NS, "polygon");
    this.pathElement.append(this.pathShape);
    this.overlay.element.append(this.ringElement, this.boxElement, this.pathElement);
    const listen = <K extends keyof WindowEventMap>(target: Window | Document, type: K, f: (e: WindowEventMap[K]) => void) => {
      target.addEventListener(type, f as EventListener, true);
      this.offs.push(() => target.removeEventListener(type, f as EventListener, true));
    };
    listen(document, "mousedown", (e) => this.onDown(e));
    listen(window, "mousemove", (e) => this.onMove(e));
    listen(window, "mouseup", () => this.onUp());
    // Clicks after a stroke would select segments in Neuroglancer.
    for (const type of ["click", "dblclick"] as const) {
      listen(document, type, (e) => {
        if (this.on && !this.space && e.button === 0 && this.takes(this.panelAt(e))) {
          e.stopPropagation();
          e.preventDefault();
        }
      });
    }
    listen(window, "keydown", (e) => {
      if (e.key === " " && this.on && !isTyping(e.target)) {
        // Neuroglancer's Space changes the layout: not while it moves the view here.
        e.preventDefault();
        e.stopPropagation();
        this.space = true;
        this.ringElement.hidden = true;
      }
    });
    document.addEventListener("wheel", this.onWheel, { capture: true, passive: false });
    this.offs.push(() => document.removeEventListener("wheel", this.onWheel, { capture: true }));
    listen(window, "keyup", (e) => {
      if (e.key === " ") this.space = false;
    });
    // The view zoomed or moved under a still pointer: the ring is drawn at its new size.
    let frame = 0;
    this.offs.push(
      ctx.viewer.onStateChanged(() => {
        if (frame !== 0 || !this.on || this.ringElement.hidden || this.dragging !== undefined) return;
        frame = requestAnimationFrame(() => {
          frame = 0;
          if (!this.ringElement.hidden) this.refresh();
        });
      }),
      () => {
        if (frame !== 0) cancelAnimationFrame(frame);
      },
    );
    this.hide();
  }

  get active(): boolean {
    return this.on;
  }

  set active(on: boolean) {
    this.on = on;
    if (!on) {
      this.onUp();
      this.hide();
    }
  }

  /** Draws the ring again where the pointer last was (after the brush or the tool changed), with `caption` under it for a moment. */
  refresh(caption?: string): void {
    if (caption !== undefined) {
      this.captionElement.textContent = caption;
      this.captionElement.hidden = false;
      clearTimeout(this.captionTimer);
      this.captionTimer = setTimeout(() => (this.captionElement.hidden = true), CAPTION_MS);
    }
    if (this.lastMove !== undefined && this.dragging === undefined) this.onMove(this.lastMove);
  }

  dispose(): void {
    this.offs.forEach((off) => off());
    clearTimeout(this.captionTimer);
    this.overlay.dispose();
  }

  private hide(): void {
    this.ringElement.hidden = true;
    this.boxElement.hidden = true;
    this.pathElement.style.display = "none";
  }

  /** The view under the pointer, if the event is over one. */
  private panelAt(e: MouseEvent): ViewPanelInfo | undefined {
    for (const panel of this.ctx.viewer.panels()) {
      const r = panel.element.getBoundingClientRect();
      if (e.clientX < r.left || e.clientY < r.top || e.clientX > r.right || e.clientY > r.bottom) continue;
      // Over the view itself, or what is drawn over it; not over its corner
      // buttons, or the controls a plugin puts over it (the tool bar).
      const target = e.target as Element | null;
      if (target?.closest?.(".view-overlay button, .view-overlay input, .view-overlay select, .sg-bar")) return undefined;
      if (target === null || target === panel.element || target === panel.element.querySelector("canvas") || this.overlay.element.contains(target) || target.closest?.(".view-overlay")) return panel;
      if (panel.element.contains(target) && !target.closest("button, input, select, label")) return panel;
    }
    return undefined;
  }

  private point(panel: ViewPanelInfo, e: MouseEvent): ViewPoint | undefined {
    const r = panel.element.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const position = (this.ctx.viewer.getState() as { position?: number[] }).position;
    if (position === undefined) return undefined;
    const u = unprojector(panel.project, position);
    if (u === undefined) return undefined;
    return {
      global: u.at(x, y),
      x,
      y,
      depthPerUnit: new Map(u.dims.map((d, i) => [d, u.depthPerUnit[i]])),
      pixelsPerUnit: new Map(u.dims.map((d, i) => [d, u.pixelsPerUnit[i]])),
    };
  }

  /** Whether the tool takes the left button in a view. */
  private takes(panel: ViewPanelInfo | undefined): boolean {
    return panel !== undefined && (panel.kind === "2d" || this.handler.cuts() !== undefined);
  }

  private onDown(e: MouseEvent): void {
    if (!this.on || this.space || e.button !== 0 || e.ctrlKey || e.metaKey) return;
    const panel = this.panelAt(e);
    if (panel === undefined || !this.takes(panel)) return;
    e.preventDefault();
    e.stopPropagation();
    // The press is held back from the page, so focus would stay where it was (a field of the tab, say), and
    // keys such as Enter and Escape would go there: the views take it.
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused !== document.body && !panel.element.contains(focused)) focused.blur();
    const cuts = this.handler.cuts();
    if (cuts !== undefined) {
      this.dragging = panel;
      this.cutting = cuts;
      this.path = [];
      this.drawPath(e.clientX, e.clientY);
      return;
    }
    const p = this.point(panel, e);
    if (p === undefined) return;
    this.dragging = panel;
    if (this.handler.boxDrag()) {
      this.boxStart = [e.clientX, e.clientY];
      this.drawBox(e.clientX, e.clientY);
    } else if (this.handler.pathDrag()) {
      this.path = [];
      this.drawPath(e.clientX, e.clientY);
    }
    this.handler.down(p, e);
  }

  private readonly onWheel = (e: WheelEvent): void => {
    if (!this.on || !e.altKey || e.ctrlKey || e.metaKey) return;
    const panel = this.panelAt(e);
    if (panel?.kind !== "2d") return;
    const notches = -Math.sign(e.deltaY || e.deltaX);
    if (notches === 0 || !this.handler.wheel(notches)) return;
    e.preventDefault();
    e.stopPropagation();
    this.onMove(e);
  };

  private onMove(e: MouseEvent): void {
    if (!this.on) return;
    if (this.cutting !== undefined) return this.drawPath(e.clientX, e.clientY);
    const panel = this.dragging ?? this.panelAt(e);
    if (panel?.kind !== "2d" || this.space) {
      this.ringElement.hidden = true;
      return;
    }
    this.lastMove = e;
    const p = this.point(panel, e);
    if (p === undefined) return;
    if (this.dragging !== undefined) {
      if (this.boxStart !== undefined) this.drawBox(e.clientX, e.clientY);
      if (this.path !== undefined) this.drawPath(e.clientX, e.clientY);
      this.handler.drag(p, e);
    }
    const radius = this.handler.ring(p);
    if (radius === undefined || this.boxStart !== undefined) {
      this.ringElement.hidden = true;
      return;
    }
    const base = this.overlay.element.getBoundingClientRect();
    const s = this.ringElement.style;
    s.left = `${e.clientX - base.left}px`;
    s.top = `${e.clientY - base.top}px`;
    s.width = s.height = `${Math.max(2, 2 * radius)}px`;
    const { colour } = this.handler.look();
    s.borderColor = colour ?? "";
    s.borderStyle = colour === undefined ? "dashed" : "solid";
    this.ringElement.hidden = false;
  }

  private drawBox(x: number, y: number): void {
    const [x0, y0] = this.boxStart!;
    const base = this.overlay.element.getBoundingClientRect();
    const s = this.boxElement.style;
    s.left = `${Math.min(x, x0) - base.left}px`;
    s.top = `${Math.min(y, y0) - base.top}px`;
    s.width = `${Math.abs(x - x0)}px`;
    s.height = `${Math.abs(y - y0)}px`;
    this.boxElement.hidden = false;
  }

  /** Adds a point to the lasso's outline and draws it, closed back to its start. */
  private drawPath(x: number, y: number): void {
    const base = this.overlay.element.getBoundingClientRect();
    // A straight cut: from where it began to here.
    if (this.cutting === "line") this.path!.splice(1);
    this.path!.push([x - base.left, y - base.top]);
    this.pathShape.setAttribute("points", this.path!.map(([a, b]) => `${a},${b}`).join(" "));
    this.pathElement.style.display = "";
  }

  private onUp(): void {
    if (this.dragging === undefined) return;
    const panel = this.dragging;
    this.dragging = undefined;
    if (this.cutting !== undefined) {
      const base = this.overlay.element.getBoundingClientRect();
      const r = panel.element.getBoundingClientRect();
      const points = this.path!.map(([x, y]) => ({ x: x + base.left - r.left, y: y + base.top - r.top }));
      this.cutting = undefined;
      this.path = undefined;
      this.pathElement.style.display = "none";
      this.handler.cut(panel, points);
      return;
    }
    this.boxStart = undefined;
    this.boxElement.hidden = true;
    this.path = undefined;
    this.pathElement.style.display = "none";
    this.handler.up();
  }
}

function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || (target as HTMLElement | null)?.isContentEditable === true;
}
