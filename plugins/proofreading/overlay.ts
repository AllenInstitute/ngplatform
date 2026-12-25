/**
 * What is being edited, drawn over the views: the skeleton with its nodes,
 * the picked supervoxels, the two sides of a split.  Redrawn after each
 * frame Neuroglancer draws, from where the views have each place then.
 */
import type { PlatformContext, ViewPanelInfo } from "@ngplatform/sdk";
import { viewInk } from "@ngplatform/sdk/dom";

export type Look = "node" | "open" | "tagged" | "active" | "red" | "blue" | "redPart" | "bluePart" | "out" | "in";

export interface Drawing {
  /** Global positions. */
  places: number[][];
  /** Pairs of places joined by a line. */
  links: [number, number][];
  marks: { at: number; look: Look; label?: string }[];
  /** Places joined by a thin line: a synapse and its node. */
  thin?: [number, number][];
  /** A line not yet kept, dashed: places in their order. */
  trail?: number[];
}

/** How far from a section something still shows in it, fading, in the section's own thickness. */
const REACH = 12;

const SIZE: Record<Look, number> = { node: 2, open: 3.5, tagged: 3, active: 5, red: 5, blue: 5, redPart: 1.75, bluePart: 1.75, out: 4.5, in: 4.5 };
/** The two sides of a split, as Neuroglancer's own multicut colours them. */
export const RED = "#ff4d4d";
export const BLUE = "#4d7dff";

export class Overlay {
  private readonly holder: { element: HTMLElement; dispose(): void };
  private readonly canvas = document.createElement("canvas");
  private readonly off: () => void;
  private drawing: Drawing | undefined;
  private frame = 0;
  private blank = true;

  constructor(private readonly ctx: PlatformContext) {
    this.holder = ctx.ui.overlay();
    this.canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;";
    this.holder.element.append(this.canvas);
    this.off = ctx.viewer.onRendered(() => this.draw());
  }

  show(drawing: Drawing | undefined): void {
    this.drawing = drawing;
    if (this.frame === 0)
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.draw();
      });
  }

  dispose(): void {
    cancelAnimationFrame(this.frame);
    this.off();
    this.holder.dispose();
  }

  private draw(): void {
    const { canvas, drawing } = this;
    const hidden = drawing === undefined || drawing.places.length === 0 || this.ctx.views.allHidden();
    if (hidden && this.blank) return;
    const context = canvas.getContext("2d");
    if (context === null) return;
    const ratio = globalThis.devicePixelRatio || 1;
    const [width, height] = [canvas.clientWidth, canvas.clientHeight].map((v) => Math.max(1, Math.round(v * ratio)));
    if (canvas.width !== width || canvas.height !== height) [canvas.width, canvas.height] = [width, height];
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);
    this.blank = hidden;
    if (hidden) return;
    const origin = canvas.getBoundingClientRect();
    for (const panel of this.ctx.viewer.panels()) {
      const r = panel.element.getBoundingClientRect();
      context.save();
      context.beginPath();
      context.rect(r.left - origin.left, r.top - origin.top, r.width, r.height);
      context.clip();
      context.translate(r.left - origin.left, r.top - origin.top);
      this.drawPanel(context, panel, r.width, r.height, drawing);
      context.restore();
    }
  }

  private drawPanel(context: CanvasRenderingContext2D, panel: ViewPanelInfo, width: number, height: number, d: Drawing): void {
    const flat = panel.kind === "2d";
    const ink = viewInk(this.canvas);
    const at = d.places.map((p) => panel.project(p));
    const alpha = at.map((p) => (p === undefined ? 0 : flat ? Math.max(0, 1 - Math.max(0, Math.abs(p.depth) - 1) / REACH) : 1));
    const inside = (x: number, y: number) => x > -200 && y > -200 && x < width + 200 && y < height + 200;
    // Lines in a few strengths, each in one path: many skeleton links cost little more than one.
    const strengths: [number, [number, number][]][] = [
      [1, []],
      [0.6, []],
      [0.25, []],
    ];
    for (const [a, b] of d.links) {
      const s = Math.max(alpha[a], alpha[b]);
      if (s === 0 || at[a] === undefined || at[b] === undefined) continue;
      if (!inside(at[a]!.x, at[a]!.y) && !inside(at[b]!.x, at[b]!.y)) continue;
      strengths[s > 0.8 ? 0 : s > 0.4 ? 1 : 2][1].push([a, b]);
    }
    for (const [strength, links] of strengths) {
      if (links.length === 0) continue;
      context.globalAlpha = strength;
      context.beginPath();
      for (const [a, b] of links) {
        context.moveTo(at[a]!.x, at[a]!.y);
        context.lineTo(at[b]!.x, at[b]!.y);
      }
      context.strokeStyle = ink.keyline;
      context.lineWidth = 3.5;
      context.stroke();
      context.strokeStyle = ink.hover;
      context.lineWidth = 1.5;
      context.stroke();
    }
    if (d.thin !== undefined) {
      context.globalAlpha = 0.8;
      context.strokeStyle = ink.accent;
      context.lineWidth = 1;
      context.beginPath();
      for (const [a, b] of d.thin) {
        if (at[a] === undefined || at[b] === undefined || Math.max(alpha[a], alpha[b]) === 0) continue;
        context.moveTo(at[a]!.x, at[a]!.y);
        context.lineTo(at[b]!.x, at[b]!.y);
      }
      context.stroke();
    }
    if (d.trail !== undefined) {
      context.globalAlpha = 1;
      context.setLineDash([5, 3]);
      for (const [colour, width_] of [[ink.keyline, 4.5], [ink.accent, 2]] as const) {
        context.strokeStyle = colour;
        context.lineWidth = width_;
        context.beginPath();
        for (let i = 1; i < d.trail.length; ++i) {
          const [a, b] = [d.trail[i - 1], d.trail[i]];
          if (at[a] === undefined || at[b] === undefined || Math.max(alpha[a], alpha[b]) === 0) continue;
          context.moveTo(at[a]!.x, at[a]!.y);
          context.lineTo(at[b]!.x, at[b]!.y);
        }
        context.stroke();
      }
      context.setLineDash([]);
    }
    const colours: Record<Look, string> = { node: ink.hover, open: ink.keyline, tagged: ink.accent, active: ink.hover, red: RED, blue: BLUE, redPart: RED, bluePart: BLUE, out: ink.accent, in: ink.keyline };
    for (const m of d.marks) {
      const p = at[m.at];
      if (p === undefined || alpha[m.at] === 0 || !inside(p.x, p.y)) continue;
      context.globalAlpha = alpha[m.at];
      context.beginPath();
      if (m.look === "tagged") context.rect(p.x - SIZE.tagged, p.y - SIZE.tagged, 2 * SIZE.tagged, 2 * SIZE.tagged);
      else if (m.look === "out" || m.look === "in") {
        // A diamond: full where the skeleton is before the synapse, empty where it is after it.
        const r = SIZE[m.look];
        context.moveTo(p.x, p.y - r);
        context.lineTo(p.x + r, p.y);
        context.lineTo(p.x, p.y + r);
        context.lineTo(p.x - r, p.y);
        context.closePath();
      }
      else context.arc(p.x, p.y, SIZE[m.look], 0, 2 * Math.PI);
      context.fillStyle = colours[m.look];
      context.fill();
      if (m.look !== "node" && m.look !== "redPart" && m.look !== "bluePart") {
        context.strokeStyle = m.look === "open" ? ink.hover : m.look === "in" ? ink.accent : ink.keyline;
        context.lineWidth = 1.5;
        context.stroke();
      }
      if (m.label !== undefined) {
        context.font = '11px "Source Sans 3", system-ui, sans-serif';
        context.lineWidth = 3;
        context.strokeStyle = ink.keyline;
        context.strokeText(m.label, p.x + 8, p.y - 6);
        context.fillStyle = ink.text;
        context.fillText(m.label, p.x + 8, p.y - 6);
      }
    }
    context.globalAlpha = 1;
  }
}

/** Which of `places` (global) is under a click at `at` in a view of `kind`: the nearest within `reach` pixels. */
export function under(panels: ViewPanelInfo[], kind: "2d" | "3d", at: number[], places: { id: number; at: number[] }[], reach = 10): number | undefined {
  let best: number | undefined;
  let least = reach;
  for (const panel of panels) {
    if (panel.kind !== kind) continue;
    const click = panel.project(at);
    // The click was in a view that has its place in its section, and on screen.
    if (click === undefined || (kind === "2d" && Math.abs(click.depth) > 1) || click.x < 0 || click.y < 0 || click.x > panel.element.clientWidth || click.y > panel.element.clientHeight) continue;
    for (const p of places) {
      const s = panel.project(p.at);
      if (s === undefined || (kind === "2d" && Math.abs(s.depth) > REACH)) continue;
      const d = Math.hypot(s.x - click.x, s.y - click.y);
      if (d < least) [best, least] = [p.id, d];
    }
  }
  return best;
}
