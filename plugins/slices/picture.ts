/** A straightened section as a picture: on the panel's canvas, and saved with a scale bar. */
import { roundLength } from "@ngplatform/sdk/format";
import type { Section } from "./straightening.js";

/** The values black and white, leaving out the least and greatest half per cent (of the values there are). */
export function usualWindow(values: ArrayLike<number>): [number, number] {
  const kept: number[] = [];
  const every = Math.max(1, Math.floor(values.length / 20_000));
  for (let i = 0; i < values.length; i += every) if (Number.isFinite(values[i])) kept.push(values[i]);
  if (kept.length === 0) return [0, 1];
  kept.sort((a, b) => a - b);
  const at = (share: number) => kept[Math.min(kept.length - 1, Math.round(share * (kept.length - 1)))];
  const [from, to] = [at(0.005), at(0.995)];
  return to > from ? [from, to] : [kept[0], kept[kept.length - 1] > kept[0] ? kept[kept.length - 1] : kept[0] + 1];
}

/** The section in greys, a pixel a value; clear where it is outside the image. */
export function greys({ values, columns, rows }: Pick<Section, "values" | "columns" | "rows">, [from, to]: [number, number]): ImageData {
  const image = new ImageData(columns, rows);
  for (let i = 0; i < values.length; ++i) {
    const v = values[i];
    if (Number.isNaN(v)) continue;
    const grey = Math.round(255 * Math.min(1, Math.max(0, (v - from) / (to - from))));
    image.data[4 * i] = image.data[4 * i + 1] = image.data[4 * i + 2] = grey;
    image.data[4 * i + 3] = 255;
  }
  return image;
}

/** The section on a canvas of its own, its pixels square and at least `least` wide, with a scale bar under it unless its unit is not known. */
export function pictured(section: Section, window: [number, number], text: (mm: number) => string, least = 1600): HTMLCanvasElement {
  const { columns, rows, along, across } = section;
  const scale = Math.max(1, Math.ceil(least / columns));
  const width = columns * scale;
  const height = Math.max(1, Math.round((rows * across * width) / (columns * along)));
  const bar = section.noUnit ? 0 : Math.round(width / 28);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height + bar;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#000";
  context.fillRect(0, 0, canvas.width, canvas.height);
  const small = document.createElement("canvas");
  small.width = columns;
  small.height = rows;
  small.getContext("2d")!.putImageData(greys(section, window), 0, 0);
  context.imageSmoothingEnabled = section.ask.method === "linear";
  context.imageSmoothingQuality = "high";
  context.drawImage(small, 0, 0, width, height);
  if (bar > 0) {
    const mm = roundLength((columns * along) / 5);
    const long = (mm / (columns * along)) * width;
    context.fillStyle = "#fff";
    context.fillRect(bar / 3, height + bar / 2 - bar / 16, long, Math.max(2, bar / 8));
    context.font = `${Math.round(bar * 0.5)}px "Source Sans 3", system-ui, sans-serif`;
    context.textBaseline = "middle";
    context.fillText(text(mm), bar / 3 + long + bar / 4, height + bar / 2);
  }
  return canvas;
}
