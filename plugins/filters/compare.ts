/**
 * Before and after, in the views: a line over each section with the image
 * as it was on its left and filtered on its right, dragged or moved with
 * the arrow keys (one place for every section), and the image as it was
 * everywhere while a button is held.  Neither is saved in the link: the
 * filtered layers are drawn only right of the line (`viewer.wipeLayer`), or
 * not at all (`viewer.hideLayerDrawing`), and nothing is read again.
 */
import type { PlatformContext } from "@ngplatform/sdk";
import { el, icon } from "@ngplatform/sdk/dom";

const STYLE = `
.filters-line { position: absolute; width: 24px; margin-left: -12px; pointer-events: auto; cursor: ew-resize; touch-action: none; }
.filters-line::before { content: ""; position: absolute; inset: 0 auto 0 11px; width: 1px; background: var(--view-ink-accent); box-shadow: 0 0 0 1px var(--view-ink-keyline); }
.filters-line:hover::before, .filters-line:focus-visible::before { background: var(--view-ink-hover); }
.filters-line:focus-visible { outline: none; }
.filters-line:focus-visible .filters-grip { outline: 1px solid var(--focus); outline-offset: 2px; }
.filters-grip { position: absolute; left: 0; top: 50%; width: 24px; height: 24px; margin-top: -12px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; background: var(--surface-overlay); border: 1px solid var(--line-strong); color: var(--text); }
.filters-grip svg { width: 10px; height: 16px; flex: none; }
.filters-side { position: absolute; top: 8px; padding: 2px 4px; background: var(--view-ink-label); color: var(--view-ink-text); font: var(--fs-caption)/1.3 var(--ui); white-space: nowrap; pointer-events: none; }
.filters-side.before { right: 16px; }
.filters-side.after { left: 16px; }
`;

/** An arrow key's move, a fraction of the view (Shift: five times). */
const STEP = 0.02;

export class Compare {
  /** Where the line is: a fraction of each section's width. */
  private at = 0.5;
  private layers: string[] = [];
  private shown = false;
  private held = false;
  private overlay?: { element: HTMLElement; dispose(): void };
  private readonly style = el("style");
  private lines: HTMLElement[] = [];
  private placed = "";
  private queued = false;
  /** What is wiped, and hidden, now. */
  private wiped: string[] = [];
  private hidden: string[] = [];
  private readonly offs: (() => void)[];

  constructor(private readonly ctx: PlatformContext) {
    this.style.textContent = STYLE;
    const later = () => this.schedule();
    this.offs = [ctx.viewer.onRendered(later)];
    globalThis.window?.addEventListener?.("resize", later);
    this.offs.push(() => globalThis.window?.removeEventListener?.("resize", later));
  }

  /** Whether the views can be wiped (a platform that offers it). */
  get possible(): boolean {
    return this.ctx.viewer.wipeLayer !== undefined;
  }

  /** The filtered layers over the image (all of them, so what is left of the line is the image), and whether the line shows. */
  set(layers: string[], line: boolean): void {
    this.layers = layers;
    this.shown = line && layers.length > 0 && this.possible;
    if (layers.length === 0) this.held = false;
    this.apply();
  }

  /** The image as it was, everywhere, while held. */
  hold(on: boolean): void {
    if (on === this.held) return;
    this.held = on && this.layers.length > 0;
    this.apply();
  }

  dispose(): void {
    this.set([], false);
    this.offs.splice(0).forEach((off) => off());
    this.overlay?.dispose();
    this.overlay = undefined;
    this.style.remove();
  }

  private apply(): void {
    const { viewer } = this.ctx;
    const hide = this.held ? this.layers : [];
    for (const l of this.hidden) if (!hide.includes(l)) viewer.hideLayerDrawing(l, false);
    for (const l of hide) if (!this.hidden.includes(l)) viewer.hideLayerDrawing(l, true);
    this.hidden = [...hide];
    const wipe = this.shown ? this.layers : [];
    for (const l of this.wiped) if (!wipe.includes(l)) viewer.wipeLayer?.(l, undefined);
    for (const l of wipe) viewer.wipeLayer?.(l, this.at);
    this.wiped = [...wipe];
    this.schedule();
  }

  private move(at: number): void {
    this.at = Math.min(1, Math.max(0, at));
    this.apply();
  }

  private schedule(): void {
    if (this.queued || (!this.shown && this.lines.length === 0)) return;
    this.queued = true;
    requestAnimationFrame(() => {
      this.queued = false;
      this.place();
    });
  }

  /** Puts a line over each section where it is now. */
  private place(): void {
    const sections = this.shown && !this.held ? this.ctx.viewer.panels().filter((p) => p.kind === "2d") : [];
    if (sections.length > 0 && this.overlay === undefined) {
      this.overlay = this.ctx.ui.overlay();
      document.head.append(this.style);
    }
    while (this.lines.length > sections.length) this.lines.pop()!.remove();
    while (this.lines.length < sections.length) {
      const line = this.line(this.lines.length === 0);
      this.lines.push(line);
      this.overlay!.element.append(line);
    }
    if (sections.length === 0) {
      this.placed = "";
      return;
    }
    const base = this.overlay!.element.getBoundingClientRect();
    const boxes = sections.map((s) => s.element.getBoundingClientRect());
    const key = JSON.stringify([this.at, base.left, base.top, boxes.map((b) => [b.left, b.top, b.width, b.height])]);
    if (key === this.placed) return;
    this.placed = key;
    boxes.forEach((b, i) => {
      const { style } = this.lines[i];
      style.left = `${b.left - base.left + this.at * b.width}px`;
      style.top = `${b.top - base.top}px`;
      style.height = `${b.height}px`;
      this.lines[i].setAttribute("aria-valuenow", String(Math.round(this.at * 100)));
    });
  }

  /** A line with its grip; every section's is the same place, so only the first takes the keyboard. */
  private line(first: boolean): HTMLElement {
    const line = el(
      "div",
      { class: "filters-line", role: "slider", tabindex: first ? "0" : "-1", "aria-label": "Before and after: where the line is", "aria-orientation": "horizontal", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": "50", title: "Drag: before on the left, after on the right" },
      el("span", { class: "filters-side before" }, "Before"),
      el("span", { class: "filters-grip" }, icon("chevron-right"), icon("chevron-right")),
      el("span", { class: "filters-side after" }, "After"),
    );
    line.querySelector("svg")?.setAttribute("transform", "rotate(180)");
    let from: { x: number; at: number; width: number } | undefined;
    line.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const width = this.ctx.viewer.panels().filter((p) => p.kind === "2d")[this.lines.indexOf(line)]?.element.getBoundingClientRect().width ?? 0;
      if (width <= 0) return;
      from = { x: e.clientX, at: this.at, width };
      line.setPointerCapture(e.pointerId);
      e.preventDefault();
      e.stopPropagation();
      this.lines[0].focus();
    });
    line.addEventListener("pointermove", (e) => {
      if (from !== undefined) this.move(from.at + (e.clientX - from.x) / from.width);
    });
    const end = () => (from = undefined);
    line.addEventListener("pointerup", end);
    line.addEventListener("pointercancel", end);
    line.addEventListener("keydown", (e) => {
      const by = e.shiftKey ? 5 * STEP : STEP;
      const to = { ArrowLeft: this.at - by, ArrowDown: this.at - by, ArrowRight: this.at + by, ArrowUp: this.at + by, Home: 0, End: 1 }[e.key];
      if (to === undefined) return;
      e.preventDefault();
      e.stopPropagation();
      this.move(to);
    });
    return line;
  }
}
