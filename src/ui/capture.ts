/**
 * Capture: pictures and movies of the views, as Freeview's Save Screenshot
 * (with magnification and trimmed borders), Save Movie Frames and Save GIF.
 *
 * A picture is one frame; a page of slices is one section at even places
 * along a dimension, in rows (../core/slice_page.ts); a movie is a sweep along a dimension (slices
 * through z, or time) or a turntable turn of the 3-D view.  Each frame is
 * drawn once its data has loaded (../engine/capture.ts) and kept as a PNG;
 * then they are written out as a GIF, a WebM (MediaRecorder), an MP4
 * (WebCodecs, where the browser has an H.264 encoder) or PNG frames, in a
 * zip or a folder.  The view is put back afterwards, without undo steps.
 * Each keeps a record of the images shown (src/sdk/record.ts): a picture in
 * the PNG itself, frames beside them in the zip or folder, a movie as a file
 * beside it.
 */
import { captureName, evenBox, frameName, sweepFrames, trimBox, turntableFrames, unionBox, type Box, type CaptureFrame } from "../core/capture.js";
import { GifEncoder } from "../core/gif.js";
import { drawPage, evenPlaces, type PageSettings, pageLayout, placeText, pngAtDpi } from "../core/slice_page.js";
import { recordFiles } from "../core/record_files.js";
import { encodeMp4 as encodeFrames } from "../sdk/video.js";
import { zipStore } from "../core/zip.js";
import { checkbox, downloadBlob } from "../sdk/dom.js";
import { physicalText } from "../sdk/format.js";
import type { JobControl } from "../sdk/types.js";
import type { CapturedFrame } from "../engine/capture.js";
import { formatScaleWithUnitAsString } from "../engine/neuroglancer.js";
import { h } from "./dom.js";
import { closeSheet, sheet, showSheet, toast } from "./overlays.js";
import type { Workbench } from "./workbench.js";

type Mode = "picture" | "page" | "sweep" | "turntable";
type Format = "png" | "gif" | "webm" | "mp4" | "zip" | "folder";

export interface CaptureSettings {
  mode: Mode;
  format: Format;
  /** Index of a view, or -1 for all of them. */
  panel: number;
  scale: number;
  trim: boolean;
  margin: number;
  /** Sweep: the dimension (index), from, to and step, in its coordinates. */
  dimension: number;
  from: number;
  to: number;
  step: number;
  /** A page of slices, evenly from `from` to `to`. */
  page?: PageSettings;
  /** Turntable: frames per turn, and degrees. */
  frames: number;
  degrees: number;
  fps: number;
  /** Seconds to wait for a frame's data. */
  timeout: number;
}

const FORMATS: Record<Format, string> = {
  png: "PNG",
  gif: "GIF (animated)",
  webm: "WebM video",
  mp4: "MP4 video (H.264)",
  zip: "PNG frames, in a zip",
  folder: "PNG frames, into a folder…",
};

/** The settings last used, in this browser. */
const KEY = "ngplatform.capture";
function remembered(): Partial<CaptureSettings> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<CaptureSettings>;
  } catch {
    return {};
  }
}

/** A coordinate's unit, as the position bar shows it: "mm", or "steps of 0.5 mm". */
function unitLabel(scale: number, unit: string): string {
  if (unit === "") return "its coordinates";
  const text = formatScaleWithUnitAsString(scale, unit, { precision: 3 });
  // "mm" (or "1mm"): that unit; "0.5mm": steps of it.
  if (!/^\d/.test(text)) return text;
  return /^1[^\d.]/.test(text) ? text.slice(1) : `steps of ${text}`;
}

const canPickFolder = () => "showDirectoryPicker" in window;
const canRecordWebm = () => typeof MediaRecorder !== "undefined" && ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"].some((t) => MediaRecorder.isTypeSupported(t));
const canEncodeMp4 = () => typeof (globalThis as { VideoEncoder?: unknown }).VideoEncoder !== "undefined";


function canvasPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Could not make a PNG of the frame."))), "image/png"));
}

/** The frames of a capture, from its settings and the view now. */
export function planFrames(settings: CaptureSettings, orientation: [number, number, number, number]): CaptureFrame[] {
  switch (settings.mode) {
    case "picture":
      return [{ kind: "still" }];
    case "page":
      return evenPlaces(settings.from, settings.to, settings.page?.count ?? 0).map((value) => ({ kind: "position", dimension: settings.dimension, value }));
    case "sweep":
      return sweepFrames(settings.dimension, settings.from, settings.to, settings.step);
    case "turntable":
      return turntableFrames(orientation, settings.frames, settings.degrees);
  }
}

// ------------------------------------------------------------- the sheet

export function showCaptureSheet(wb: Workbench, initialMode: Mode = "picture"): void {
  const { engine } = wb;
  const dims = engine.captureDimensions();
  const panels = engine.capturePanels();
  const saved = remembered();
  // Default sweep: the first dimension that is not shown (time, say), else the third shown (z).
  const hidden = dims.findIndex((d) => !d.displayed && Number.isFinite(d.lower) && d.upper - d.lower > 1);
  const third = dims.findIndex((d, i) => d.displayed && dims.slice(0, i).filter((e) => e.displayed).length === 2);
  const defaultDim = hidden >= 0 ? hidden : third >= 0 ? third : Math.max(0, dims.length - 1);

  // A hint is the field's tooltip: the label says what it is.
  const field = (label: string, control: HTMLElement, hint?: string) => h("label", { class: "field", ...(hint ? { title: hint } : {}) }, h("span", {}, label), control);
  const number = (value: number, attrs: Record<string, string | number> = {}) => h("input", { class: "text-input", type: "number", value, ...attrs }) as HTMLInputElement;
  const select = (options: [string, string][], value: string) => {
    const s = h("select", { class: "text-input" }, ...options.map(([v, l]) => h("option", { value: v }, l))) as HTMLSelectElement;
    s.value = value;
    return s;
  };

  const mode = select(
    [
      ["picture", "Picture"],
      ["page", "Page of slices, for a figure"],
      ["sweep", "Movie: sweep slices or time"],
      ["turntable", "Movie: turn the 3-D view"],
    ],
    initialMode,
  );
  const panel = select([["-1", "All the views"], ...panels.map((p): [string, string] => [String(p.index), p.label])], String(saved.panel !== undefined && saved.panel < panels.length ? saved.panel : -1));
  // A page is of one section.
  const sections = panels.filter((p) => p.kind === "2d");
  const section = select(sections.map((p): [string, string] => [String(p.index), p.label]), String(sections[0]?.index ?? ""));
  const scale = number(saved.scale ?? 1, { min: 0.5, max: 8, step: 0.5 });
  const trimBorders = checkbox("Trim empty borders", saved.trim ?? false, () => {});
  const trim = trimBorders.input;
  const margin = number(saved.margin ?? 4, { min: 0, max: 200, step: 1 });
  const timeout = number(saved.timeout ?? 20, { min: 1, max: 600, step: 1 });
  const fps = number(saved.fps ?? 10, { min: 1, max: 60, step: 1 });

  const dimension = select(
    dims.map((d, i): [string, string] => [String(i), `${d.name}${d.displayed ? "" : " (not shown)"}`]),
    String(defaultDim),
  );
  const from = number(0, { step: "any" });
  const to = number(0, { step: "any" });
  const step = number(1, { step: "any", min: 0 });
  const rangeUnit = h("span", { class: "field-hint" });
  const slices = number(saved.page?.count ?? 24, { min: 1, max: 400, step: 1 });
  const columns = number(saved.page?.columns ?? 6, { min: 1, max: 40, step: 1 });
  const pageWidth = number(saved.page?.width ?? 180, { min: 20, max: 1000, step: "any" });
  const dpi = number(saved.page?.dpi ?? 300, { min: 50, max: 1200, step: 1 });
  const paper = select([["white", "White"], ["black", "Black"]], saved.page?.dark ? "black" : "white");
  const setRange = () => {
    const d = dims[Number(dimension.value)];
    if (d === undefined) return;
    rangeUnit.textContent = `${mode.value === "page" ? "From and to" : "From, to and step"} in ${unitLabel(d.scale, d.unit)}.`;
    // Voxel centres from the first to the last.
    const lo = Number.isFinite(d.lower) ? Math.floor(d.lower) + 0.5 : d.position;
    const hi = Number.isFinite(d.upper) ? Math.ceil(d.upper) - 0.5 : d.position;
    // A page leaves out the image's very ends.
    const inset = mode.value === "page" ? Math.round((hi - lo) / 20) : 0;
    from.value = String(lo + inset);
    to.value = String(hi - inset);
    step.value = "1";
  };
  dimension.addEventListener("change", () => {
    setRange();
    update();
  });
  setRange();
  const frames = number(saved.frames ?? 72, { min: 2, max: 3600, step: 1 });
  const degrees = number(saved.degrees ?? 360, { min: 1, max: 3600, step: 1 });

  const format = h("select", { class: "text-input" }) as HTMLSelectElement;
  const count = h("span", { class: "detected" });

  const viewField = field("View", panel);
  const magnification = field("Magnification (×)", scale, "2 doubles the width and height");
  const sectionField = field("View", section);
  const pictureRows = h("div", { class: "field-row" }, viewField, sectionField, magnification, field("Slices", slices));
  const slicesField = slices.parentElement!;
  const pageRows = h(
    "div",
    { class: "capture-sweep" },
    h("div", { class: "field-row" }, field("Columns", columns), field("Page", paper)),
    h("div", { class: "field-row" }, field("Width (mm)", pageWidth, "Of the whole page: 180 mm is two columns of most journals"), field("Dots per inch", dpi)),
  );
  const stepField = field("Step", step);
  const trimRow = h("div", { class: "field-row" }, trimBorders, h("span"));
  const sweepRows = h(
    "div",
    { class: "capture-sweep" },
    h("div", { class: "field-row" }, field("Dimension", dimension, "z for slices, t for time"), stepField),
    h("div", { class: "field-row" }, field("From", from), field("To", to)),
    rangeUnit,
  );
  const turnRows = h("div", { class: "field-row" }, field("Frames per turn", frames), field("Angle (°)", degrees, "360 is a whole turn"));
  const movieRows = h("div", { class: "field-row" }, field("Format", format), field("Frames per second", fps));
  // Rarely changed: folded away.
  const waitRow = h(
    "details",
    { class: "capture-more" },
    h("summary", {}, "More"),
    h("div", { class: "field-row" }, field("Margin after trimming (px)", margin), field("Max wait per frame (s)", timeout, "A frame is taken when its data has loaded, or after this.")),
  );

  const settings = (): CaptureSettings => ({
    mode: mode.value as Mode,
    format: format.value as Format,
    panel: Number(mode.value === "page" ? section.value : panel.value),
    scale: Math.max(0.25, Number(scale.value) || 1),
    trim: trim.checked,
    margin: Math.max(0, Number(margin.value) || 0),
    dimension: Number(dimension.value),
    from: Number(from.value),
    to: Number(to.value),
    step: Number(step.value),
    page: { count: Math.max(1, Math.min(400, Math.round(Number(slices.value) || 0))), columns: Math.max(1, Math.round(Number(columns.value) || 1)), width: Math.max(10, Math.min(1000, Number(pageWidth.value) || 180)), dpi: Math.max(50, Math.min(1200, Number(dpi.value) || 300)), dark: paper.value === "black" },
    frames: Math.max(2, Math.round(Number(frames.value) || 72)),
    degrees: Number(degrees.value) || 360,
    fps: Math.max(1, Math.min(60, Number(fps.value) || 10)),
    timeout: Math.max(1, Number(timeout.value) || 20),
  });

  const update = () => {
    const m = mode.value as Mode;
    const options: Format[] = m === "picture" || m === "page" ? ["png"] : (["gif", ...(canRecordWebm() ? ["webm" as const] : []), ...(canEncodeMp4() ? ["mp4" as const] : []), "zip", ...(canPickFolder() ? ["folder" as const] : [])] as Format[]);
    const current = format.value || saved.format;
    format.replaceChildren(...options.map((f) => h("option", { value: f }, FORMATS[f])));
    format.value = options.includes(current as Format) ? (current as string) : options[0];
    sweepRows.hidden = m !== "sweep" && m !== "page";
    pageRows.hidden = slicesField.hidden = sectionField.hidden = m !== "page";
    viewField.hidden = magnification.hidden = m === "page";
    stepField.hidden = m === "page";
    turnRows.hidden = m !== "turntable";
    movieRows.hidden = m === "picture" || m === "page";
    const s = settings();
    const n = planFrames(s, [0, 0, 0, 1]).length;
    if (m === "page") {
      const l = pageLayout(s.page!, 1);
      count.textContent = sections.length === 0 ? "Show a cross-section first: a page is made of one." : n === 0 ? "No slices: check the range." : `${n} slice${n === 1 ? "" : "s"}, ${l.width.toLocaleString("en-GB")} pixels wide.`;
      start.disabled = n === 0 || sections.length === 0;
      return;
    }
    count.textContent = m === "picture" ? "" : n === 0 ? "No frames: check the range and step." : `${n} frame${n === 1 ? "" : "s"}, ${(n / s.fps).toFixed(1)} s at ${s.fps} fps.`;
    start.disabled = n === 0;
  };
  const start = h("button", { class: "btn primary", type: "button" }, "Capture") as HTMLButtonElement;
  // Its own close: the folder picker is awaited first.
  let close = () => {};
  for (const input of [mode, dimension, from, to, step, frames, degrees, fps, format, slices, columns, pageWidth, dpi]) input.addEventListener("input", update);
  // A page goes through the dimension its section is across.
  const across = () => {
    const d = panels.find((p) => String(p.index) === section.value)?.across;
    if (mode.value === "page" && d !== undefined) dimension.value = String(d);
    setRange();
    update();
  };
  mode.addEventListener("change", across);
  section.addEventListener("change", across);

  start.addEventListener("click", async () => {
    const s = settings();
    try {
      localStorage.setItem(KEY, JSON.stringify({ panel: s.panel, scale: s.scale, trim: s.trim, margin: s.margin, frames: s.frames, degrees: s.degrees, fps: s.fps, timeout: s.timeout, page: s.page, format: s.mode === "picture" || s.mode === "page" ? saved.format : s.format, ...(s.mode === "page" ? { panel: saved.panel } : {}) }));
    } catch {
      // A browser without storage forgets.
    }
    // The folder is asked for now, while the click still counts as the user's.
    let folder: FileSystemDirectoryHandle | undefined;
    if (s.mode !== "picture" && s.format === "folder") {
      try {
        folder = await (window as unknown as { showDirectoryPicker(o: unknown): Promise<FileSystemDirectoryHandle> }).showDirectoryPicker({ id: "ngplatform-frames", mode: "readwrite" });
      } catch {
        return;
      }
    }
    close();
    void runCapture(wb, s, folder).catch((e) => {
      if ((e as Error).message !== "cancelled") toast(`Capture failed: ${(e as Error).message}`, "error");
    });
  });

  close = showSheet(
    sheet(
      "Capture",
      [
        field("What", mode),
        pictureRows,
        trimRow,
        sweepRows,
        pageRows,
        turnRows,
        movieRows,
        waitRow,
      ],
      [count, h("button", { class: "btn", type: "button", onclick: () => closeSheet() }, "Cancel"), start],
    ),
  );
  across();
}

// ------------------------------------------------------------- running

interface Kept {
  png: Blob;
  box: Box;
  width: number;
  height: number;
}

/** Takes the frames, then writes them out in the chosen format. */
/** A capture under way: a second would move the same view at the same time. */
let capturing = false;

export async function runCapture(wb: Workbench, s: CaptureSettings, folder?: FileSystemDirectoryHandle): Promise<void> {
  if (capturing) throw new Error("another capture is under way: wait for it, or cancel it in Activity");
  capturing = true;
  try {
    await capture(wb, s, folder);
  } finally {
    capturing = false;
  }
}

/** A page of slices: the section drawn once to find what of it to keep, then at the size its place on the page has. */
async function slicePage(wb: Workbench, s: CaptureSettings, page: PageSettings): Promise<void> {
  const records = await import("./save_record.js");
  const ctx = records.recordContext(wb);
  await wb.jobs.run("Page of slices", async (control: JobControl) => {
    const plan = planFrames(s, [0, 0, 0, 1]);
    const dim = wb.engine.captureDimensions()[s.dimension];
    if (plan.length === 0 || dim === undefined) throw new Error("there are no slices in that range");
    const through = async (scale: number, from: number, each: (grabbed: CapturedFrame) => void) => {
      const session = wb.engine.beginCapture({ scale, panel: s.panel, timeout: s.timeout * 1000, plain: true });
      try {
        for (let i = 0; i < plan.length; ++i) {
          if (control.cancelled) throw new Error("cancelled");
          control.progress(from + i / plan.length / 2, `Slice ${i + 1} of ${plan.length}`);
          session.apply(plan[i]);
          each(await session.grab(control));
        }
      } finally {
        session.end();
      }
    };
    // What to keep of the view, alike in every slice, as shares of it.
    let share = { x: 0, y: 0, width: 1, height: 1 };
    let shown = { width: 0, height: 0 };
    const boxes: Box[] = [];
    await through(1, 0, ({ canvas }) => {
      shown = { width: canvas.width, height: canvas.height };
      if (s.trim) boxes.push(trimBox(canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height, s.margin));
    });
    if (s.trim) {
      // A slice with nothing in it says nothing of where to trim.
      const kept = boxes.filter((b) => b.width < shown.width || b.height < shown.height);
      const box = unionBox(kept);
      if (box !== undefined) share = { x: box.x / shown.width, y: box.y / shown.height, width: box.width / shown.width, height: box.height / shown.height };
    }
    const layout = pageLayout(page, (share.width * shown.width) / (share.height * shown.height), plan.length);
    const pictures: HTMLCanvasElement[] = [];
    let incomplete = 0;
    let mm: number | undefined;
    let record: ReturnType<typeof records.makeRecord> | undefined;
    const wanted = layout.cell.width / (share.width * shown.width);
    await through(Math.max(0.5, Math.min(8, wanted)), 0.5, ({ canvas, complete, mm: per }) => {
      if (!complete) incomplete++;
      const cell = document.createElement("canvas");
      cell.width = layout.cell.width;
      cell.height = layout.cell.height;
      const context = cell.getContext("2d")!;
      context.imageSmoothingQuality = "high";
      context.drawImage(canvas, share.x * canvas.width, share.y * canvas.height, share.width * canvas.width, share.height * canvas.height, 0, 0, cell.width, cell.height);
      pictures.push(cell);
      if (per !== undefined) mm = (per * share.width * canvas.width) / cell.width;
      record ??= records.makeRecord(ctx, {
        tool: "Capture: page of slices",
        settings: { view: wb.engine.capturePanels().find((p) => p.index === s.panel)?.label ?? s.panel, dimension: dim.name, places: plan.map((f) => (f.kind === "position" ? f.value : 0)), columns: page.columns, width_mm: page.width, dots_per_inch: page.dpi, position: wb.engine.navigation() },
        images: wb.engine.layers().filter((l) => l.visible && l.sources.length > 0).map((l) => ({ layer: l.name, drawn: true })),
      });
    });
    const spacing = plan.length > 1 ? (s.to - s.from) / (plan.length - 1) : 1;
    const titles = plan.map((f) => placeText(dim.name, f.kind === "position" ? f.value : 0, dim.scale, dim.unit, spacing));
    const canvas = document.createElement("canvas");
    // The letters' font, loaded before they are drawn.
    await document.fonts?.load(`${layout.font}px "Source Sans 3"`).catch(() => undefined);
    drawPage(canvas, layout, page, titles, (context, i) => context.drawImage(pictures[i], layout.cells[i].x, layout.cells[i].y), mm, physicalText);
    const png = await pngAtDpi(await canvasPng(canvas), page.dpi);
    downloadBlob(await records.pngWithRecord(png, await record!), `${captureName()}-slices.png`);
    wb.log.add(`Saved a page of ${plan.length} slices, ${canvas.width} × ${canvas.height}${incomplete > 0 ? ` (${incomplete} taken before all their data had loaded)` : ""}.`, "ok");
  });
}

async function capture(wb: Workbench, s: CaptureSettings, folder?: FileSystemDirectoryHandle): Promise<void> {
  if (s.mode === "page") return slicePage(wb, s, s.page!);
  const name = captureName();
  const title = s.mode === "picture" ? "Picture of the views" : s.mode === "sweep" ? "Movie: a sweep" : "Movie: a turntable";
  const records = await import("./save_record.js");
  const ctx = records.recordContext(wb);
  await wb.jobs.run(title, async (control: JobControl) => {
    const { mode, panel, format, scale, fps, dimension, from, to, step, frames, degrees } = s;
    // Of the first frame as it was drawn: the levels follow the magnification.
    const recorded = () => records.makeRecord(ctx, {
      tool: `Capture: ${title.replace(/^Movie: /, "")}`,
      settings: {
        views: panel < 0 ? "all" : (wb.engine.capturePanels().find((p) => p.index === panel)?.label ?? panel),
        magnification: scale,
        position: wb.engine.navigation(),
        ...(mode === "picture" ? {} : { format, frames_per_second: fps }),
        ...(mode === "sweep" ? { dimension: wb.engine.captureDimensions()[dimension]?.name, from, to, step } : {}),
        ...(mode === "turntable" ? { frames, degrees } : {}),
      },
      images: wb.engine.layers().filter((l) => l.visible && l.sources.length > 0).map((l) => ({ layer: l.name, drawn: true })),
    });
    const session = wb.engine.beginCapture({ scale: s.scale, panel: s.panel < 0 ? undefined : s.panel, timeout: s.timeout * 1000 });
    const kept: Kept[] = [];
    let incomplete = 0;
    let record: ReturnType<typeof recorded> | undefined;
    try {
      const plan = planFrames(s, session.orientation());
      for (let i = 0; i < plan.length; ++i) {
        if (control.cancelled) throw new Error("cancelled");
        control.progress(i / plan.length / (s.mode === "picture" ? 1 : 2), `Frame ${i + 1} of ${plan.length}`);
        session.apply(plan[i]);
        const { canvas, complete } = await session.grab(control);
        if (!complete) incomplete++;
        record ??= recorded();
        const box = s.trim ? trimBox(canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height, s.margin) : { x: 0, y: 0, width: canvas.width, height: canvas.height };
        kept.push({ png: await canvasPng(canvas), box, width: canvas.width, height: canvas.height });
      }
    } finally {
      session.end();
    }
    if (control.cancelled) throw new Error("cancelled");
    // One box for every frame, so a trimmed movie does not jump.
    let box = unionBox(kept.map((k) => k.box))!;
    if (s.format === "mp4" || s.format === "webm") box = evenBox(box, kept[0].width, kept[0].height);
    const whole = box.x === 0 && box.y === 0 && box.width === kept[0].width && box.height === kept[0].height;
    const frame = async (k: Kept): Promise<HTMLCanvasElement> => {
      const bitmap = await createImageBitmap(k.png);
      const c = document.createElement("canvas");
      c.width = box.width;
      c.height = box.height;
      c.getContext("2d")!.drawImage(bitmap, box.x, box.y, box.width, box.height, 0, 0, box.width, box.height);
      bitmap.close();
      return c;
    };
    const pngOf = async (k: Kept) => (whole ? k.png : canvasPng(await frame(k)));
    const encoding = (i: number) => control.progress(0.5 + (i / kept.length) * 0.5, `Writing frame ${i + 1} of ${kept.length}`);
    const note = incomplete > 0 ? ` (${incomplete} frame${incomplete === 1 ? "" : "s"} taken before all their data had loaded)` : "";

    if (s.mode === "picture") {
      downloadBlob(await records.pngWithRecord(await pngOf(kept[0]), await record!), `${name}.png`);
      wb.log.add(`Saved a picture of the views, ${box.width} × ${box.height}${note}.`, "ok");
      return;
    }
    switch (s.format) {
      case "gif": {
        const gif = new GifEncoder({ delay: 100 / s.fps });
        for (let i = 0; i < kept.length; ++i) {
          if (control.cancelled) throw new Error("cancelled");
          encoding(i);
          const c = await frame(kept[i]);
          gif.addFrame(c.getContext("2d")!.getImageData(0, 0, c.width, c.height));
          // Let the page breathe between frames.
          await new Promise((r) => setTimeout(r, 0));
        }
        downloadBlob(new Blob([gif.finish() as BlobPart], { type: "image/gif" }), `${name}.gif`);
        await records.saveRecord(ctx, record!, `${name}.gif`);
        break;
      }
      case "webm":
        downloadBlob(await recordWebm(kept, frame, s.fps, control, encoding), `${name}.webm`);
        await records.saveRecord(ctx, record!, `${name}.webm`);
        break;
      case "mp4":
        downloadBlob(await encodeMp4(kept, frame, s.fps, box, control, encoding), `${name}.mp4`);
        await records.saveRecord(ctx, record!, `${name}.mp4`);
        break;
      case "zip": {
        const entries = [];
        for (let i = 0; i < kept.length; ++i) {
          encoding(i);
          entries.push({ name: frameName("frame_", i, kept.length), data: new Uint8Array(await (await pngOf(kept[i])).arrayBuffer()) });
        }
        entries.push({ name: `${name}.record.json`, data: new TextEncoder().encode(records.recordText(await record!)) });
        downloadBlob(new Blob(zipStore(entries, undefined, "The frames are too large for one zip file; save them to a folder instead."), { type: "application/zip" }), `${name}-frames.zip`);
        break;
      }
      case "folder": {
        if (folder === undefined) throw new Error("No folder was chosen.");
        const write = async (file: string, data: Blob | string) => {
          const writable = await (await folder.getFileHandle(file, { create: true })).createWritable();
          await writable.write(data);
          await writable.close();
        };
        for (let i = 0; i < kept.length; ++i) {
          encoding(i);
          await write(frameName("frame_", i, kept.length), await pngOf(kept[i]));
        }
        if (recordFiles()) await write(`${name}.record.json`, records.recordText(await record!));
        break;
      }
      default:
        throw new Error(`Unknown format ${s.format}`);
    }
    wb.log.add(`Saved a movie of ${kept.length} frames, ${box.width} × ${box.height}, as ${FORMATS[s.format]}${note}.`, "ok");
    toast(`Saved ${kept.length} frames as ${FORMATS[s.format]}${note}.`);
  });
}

/** Plays the frames into a canvas stream at the frame rate, recorded by MediaRecorder (in real time). */
async function recordWebm(kept: Kept[], frame: (k: Kept) => Promise<HTMLCanvasElement>, fps: number, control: JobControl, encoding: (i: number) => void): Promise<Blob> {
  const first = await frame(kept[0]);
  const canvas = document.createElement("canvas");
  canvas.width = first.width;
  canvas.height = first.height;
  const context = canvas.getContext("2d")!;
  context.drawImage(first, 0, 0);
  const stream = canvas.captureStream(0);
  const track = stream.getVideoTracks()[0] as MediaStreamTrack & { requestFrame?(): void };
  const type = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"].find((t) => MediaRecorder.isTypeSupported(t))!;
  const recorder = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: Math.min(40e6, canvas.width * canvas.height * fps * 0.4) });
  const chunks: Blob[] = [];
  recorder.ondataavailable = (e) => chunks.push(e.data);
  const stopped = new Promise<void>((resolve) => (recorder.onstop = () => resolve()));
  recorder.start();
  // Frames are prepared before each one is due, so the timing holds.
  let next = await frame(kept[0]);
  const t0 = performance.now();
  for (let i = 0; i < kept.length; ++i) {
    if (control.cancelled) break;
    encoding(i);
    context.drawImage(next, 0, 0);
    track.requestFrame?.();
    if (i + 1 < kept.length) next = await frame(kept[i + 1]);
    const due = t0 + ((i + 1) * 1000) / fps;
    await new Promise((r) => setTimeout(r, Math.max(0, due - performance.now())));
  }
  recorder.stop();
  await stopped;
  track.stop();
  if (control.cancelled) throw new Error("cancelled");
  return new Blob(chunks, { type: "video/webm" });
}

/** H.264 through WebCodecs, in an MP4 written here (../sdk/video.ts). */
async function encodeMp4(kept: Kept[], frame: (k: Kept) => Promise<HTMLCanvasElement>, fps: number, box: Box, control: JobControl, encoding: (i: number) => void): Promise<Blob> {
  try {
    return await encodeFrames(box.width, box.height, fps, kept.length, (i) => {
      encoding(i);
      return frame(kept[i]);
    }, () => control.cancelled);
  } catch (e) {
    // This browser's encoder cannot take the size: the other formats can.
    if (/cannot encode H\.264/.test((e as Error).message)) throw new Error(`${(e as Error).message.replace(/\.$/, "")}; choose WebM or GIF.`);
    throw e;
  }
}
