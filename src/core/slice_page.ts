/**
 * A page of slices, for a figure: one view at evenly spaced places along a
 * dimension, in rows and columns, each with its place written over it and
 * one scale bar for all.  Sized as journals ask: a width in millimetres at
 * so many dots an inch.  Pure but for the canvas it draws on.
 */
import { lengthUnit, roundLength } from "../sdk/format.js";
import { crc32 } from "./zip.js";

export interface PageSettings {
  /** How many slices, evenly from the first place to the last. */
  count: number;
  columns: number;
  /** The page's width, mm, and dots an inch. */
  width: number;
  dpi: number;
  dark: boolean;
}

export interface PageLayout {
  width: number;
  height: number;
  /** Each slice's picture: its top left corner. */
  cells: { x: number; y: number }[];
  cell: { width: number; height: number };
  /** The letters' size, and the strip each line of them takes, px. */
  font: number;
  line: number;
  gap: number;
}

/** The places of `count` slices from `from` to `to`, both among them; one in the middle. */
export function evenPlaces(from: number, to: number, count: number): number[] {
  const n = Math.max(1, Math.round(count));
  if (!Number.isFinite(from) || !Number.isFinite(to)) return [];
  return n === 1 ? [(from + to) / 2] : Array.from({ length: n }, (_, i) => from + ((to - from) * i) / (n - 1));
}

/** Where each slice goes, for pictures of `aspect` (width over height); letters of 7 points, a millimetre between pictures. */
export function pageLayout(page: PageSettings, aspect: number, count = page.count): PageLayout {
  const perMm = page.dpi / 25.4;
  const width = Math.max(1, Math.round(page.width * perMm));
  const columns = Math.max(1, Math.min(count, Math.round(page.columns)));
  const gap = Math.round(perMm);
  const font = Math.max(6, Math.round((7 / 72) * page.dpi));
  const line = Math.round(font * 1.4);
  const w = Math.max(1, Math.floor((width - gap * (columns - 1)) / columns));
  const h = Math.max(1, Math.round(w / aspect));
  const rows = Math.ceil(count / columns);
  const cells = Array.from({ length: count }, (_, i) => ({ x: (i % columns) * (w + gap), y: Math.floor(i / columns) * (h + line + gap) + line }));
  // Under the last row: the scale bar and its length.
  return { width, height: rows * (h + line + gap) + Math.round(1.4 * line), cells, cell: { width: w, height: h }, font, line, gap };
}

/** A position along a dimension, in the unit that suits the page's spacing. */
export function placeText(name: string, value: number, scale: number, unit: string, spacing: number): string {
  if (unit !== "m" && unit !== "s") return `${name} ${Number(value.toFixed(2))}`;
  // Seconds as they are; lengths in the unit a slice's step reads best in.
  const [word, mm] = unit === "s" ? ["s", 1] : lengthUnit(Math.max(Math.abs(spacing * scale * 1000), 1e-9));
  const per = unit === "s" ? 1 : 1000 / mm;
  const step = Math.abs(spacing * scale * per);
  const decimals = step > 0 ? Math.max(0, Math.min(6, 1 - Math.floor(Math.log10(step)))) : 2;
  return `${name} ${Number((value * scale * per).toFixed(decimals))} ${word}`;
}

/** Draws the page round pictures drawn by `picture` in their cells; `mm` a pixel of a cell, when it is known, gives the scale bar. */
export function drawPage(canvas: HTMLCanvasElement, layout: PageLayout, page: PageSettings, titles: string[], picture: (context: CanvasRenderingContext2D, i: number) => void, mm: number | undefined, text: (mm: number) => string): void {
  canvas.width = layout.width;
  canvas.height = layout.height;
  const context = canvas.getContext("2d")!;
  context.fillStyle = page.dark ? "#000" : "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.imageSmoothingQuality = "high";
  layout.cells.forEach((_, i) => picture(context, i));
  context.fillStyle = page.dark ? "#fff" : "#000";
  context.font = `${layout.font}px "Source Sans 3", system-ui, sans-serif`;
  context.textBaseline = "middle";
  layout.cells.forEach(({ x, y }, i) => context.fillText(titles[i], x, y - layout.line / 2, layout.cell.width));
  if (mm === undefined || !(mm > 0)) return;
  // At most half a picture long, on the right.
  const length = roundLength((mm * layout.cell.width) / 2);
  const long = Math.round(length / mm);
  const middle = canvas.height - 0.7 * layout.line;
  const thick = Math.max(2, Math.round(layout.font / 6));
  context.fillRect(canvas.width - long, Math.round(middle - thick / 2), long, thick);
  context.textAlign = "right";
  context.fillText(text(length), canvas.width - long - layout.font / 2, middle);
}

/** A PNG that says how many dots an inch it has (its pHYs chunk), which a page layout program places it by. */
export async function pngAtDpi(png: Blob, dpi: number): Promise<Blob> {
  // After the signature and the header, which stay first.
  const HEAD = 33;
  const chunk = new Uint8Array(21);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, 9);
  chunk.set(new TextEncoder().encode("pHYs"), 4);
  const perMetre = Math.round(dpi / 0.0254);
  view.setUint32(8, perMetre);
  view.setUint32(12, perMetre);
  chunk[16] = 1;
  view.setUint32(17, crc32(chunk.subarray(4, 17)));
  return new Blob([png.slice(0, HEAD), chunk, png.slice(HEAD)], { type: png.type });
}
