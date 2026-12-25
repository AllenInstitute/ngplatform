/** The Straightened panel: a drawn line, the image along it laid out straight, and the place under the mouse in the views. */
import type { Disposer, PlatformContext } from "@ngplatform/sdk";
import { button, downloadBlob, el, emptyState, field, info, numberInput, region, safeFileName, select, slider } from "@ngplatform/sdk/dom";
import { FollowSelection } from "@ngplatform/sdk/follow";
import { lengthUnit, physicalText } from "@ngplatform/sdk/format";
import { incomplete } from "@ngplatform/sdk/pieces";
import { makeRecord, pngWithRecord, saveRecord } from "@ngplatform/sdk/record";
import { tiffStart } from "@ngplatform/sdk/tiff_out";
import { onSceneChanged, space } from "../annotations/scene.js";
import { readableImages } from "../annotations/voxels.js";
import { greys, pictured, usualWindow } from "./picture.js";
import { type Ask, type DrawnLine, drawnLines, type Section, type Straightening } from "./straightening.js";

const fmt = (v: number) => (Number.isFinite(v) ? String(Number(v.toPrecision(5))) : "outside the image");

export function renderCurvePanel(ctx: PlatformContext, straightening: Straightening, host: HTMLElement): Disposer {
  let line = "";
  let known: Set<string> | undefined;
  let image = "";
  let width: number | undefined;
  let turn = 0;
  let method: Ask["method"] = "linear";
  let level: number | undefined;
  let shown: Section | undefined;
  /** Black and white, as typed; the section's usual ones when not. */
  let window: [number, number] | undefined;
  let state: { text: string; problem?: boolean } | undefined;
  let control: AbortController | undefined;
  let asked = "";
  let timer: ReturnType<typeof setTimeout> | undefined;

  const canvas = el("canvas", { class: "sc-canvas", tabindex: "0", "aria-label": "The straightened section" });
  const frame = el("div", { class: "sc-picture" }, canvas);
  const told = el("p", { class: "hint sc-told", role: "status" });
  // The place under the mouse, marked in the views.
  const overlay = ctx.ui.overlay();
  const mark = el("div", { class: "sc-mark", hidden: true });
  overlay.element.append(mark);

  const range = (s: Section) => window ?? usualWindow(s.values);
  const picture = el("canvas");

  /** The section fitted in the panel, its proportions the image's. */
  const lay = () => {
    const s = shown;
    canvas.hidden = s === undefined;
    if (s === undefined) return;
    const shape = (s.columns * s.along) / (s.rows * s.across);
    const wide = Math.max(1, frame.clientWidth);
    const high = Math.max(1, frame.clientHeight);
    const w = Math.min(wide, high * shape);
    const ratio = globalThis.devicePixelRatio || 1;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${w / shape}px`;
    canvas.width = Math.max(1, Math.round(w * ratio));
    canvas.height = Math.max(1, Math.round((w / shape) * ratio));
    const context = canvas.getContext("2d")!;
    context.imageSmoothingEnabled = s.ask.method === "linear" || s.columns > canvas.width;
    context.imageSmoothingQuality = "high";
    context.drawImage(picture, 0, 0, canvas.width, canvas.height);
  };
  const paint = () => {
    if (shown !== undefined) {
      picture.width = shown.columns;
      picture.height = shown.rows;
      picture.getContext("2d")!.putImageData(greys(shown, range(shown)), 0, 0);
    }
    lay();
  };

  const current = () => {
    const lines = drawnLines(ctx);
    const images = readableImages(ctx);
    // The last one drawn: when there is a new one, that.
    const keys = lines.map((l) => l.key);
    if (!keys.includes(line) || (known !== undefined && keys.length > known.size && !known.has(keys[0]))) line = keys[0] ?? "";
    known = new Set(keys);
    if (!images.includes(image)) image = images.find((n) => n === ctx.workspace.selectedLayer()) ?? images.find((n) => ctx.viewer.layers().some((l) => l.name === n && l.visible)) ?? images[0] ?? "";
    return { lines, images, of: lines.find((l) => l.key === line) };
  };
  /** Across: a quarter of the line, to begin with. */
  const across = (of: DrawnLine) => width ?? Number(((Number.isFinite(of.length) ? of.length : 100) / 4).toPrecision(2));

  const read = (of: DrawnLine | undefined) => {
    const t = image ? ctx.viewer.layerTransform(image) : undefined;
    const key = of && image && t ? JSON.stringify([image, of.points, across(of), turn, method, level, Array.from(t.matrix), space(ctx)]) : "";
    if (key === asked) return;
    asked = key;
    clearTimeout(timer);
    control?.abort();
    if (key === "") {
      shown = undefined;
      state = undefined;
      return;
    }
    const mine = (control = new AbortController());
    // A line still being changed, or a slider: read once it rests.
    timer = setTimeout(() => {
      state = { text: "Reading…" };
      settings();
      straightening
        .read({ image, line: of!, width: across(of!), turn, method, level }, (done, total) => {
          if (mine.signal.aborted) return;
          told.textContent = `Reading… ${Math.floor((100 * done) / total)} %`;
        }, mine.signal)
        .then(
          (s) => {
            if (mine.signal.aborted) return;
            shown = s;
            state = undefined;
            paint();
            settings();
          },
          (e: Error) => {
            if (mine.signal.aborted) return;
            shown = undefined;
            state = { text: `Could not straighten it: ${e.message}`, problem: true };
            paint();
            settings();
          },
        );
    }, 150);
  };

  const save = async (kind: "png" | "tif") => {
    const s = shown;
    if (s === undefined) return;
    const name = `${safeFileName(`${s.ask.image} along ${s.ask.line.title}`)}.${kind}`;
    const record = await makeRecord(ctx, {
      tool: "Slabs and curves: straightened section",
      settings: { along: s.ask.line.title, line_points: s.ask.line.points, ...(s.noUnit ? {} : { length_mm: s.length, across_mm: (s.rows - 1) * s.across, pixel_mm: [s.along, s.across] }), turned_degrees: s.ask.turn, values_from: s.ask.method, ...(kind === "png" ? { black_and_white: range(s) } : {}) },
      images: [{ layer: s.ask.image, level: s.level, ...(s.noUnit ? {} : { voxelSize: s.across }) }],
    });
    if (kind === "tif") {
      const start = tiffStart({ size: [s.columns, s.rows, 1], voxel: s.noUnit ? [1, 1, 1] : [s.along, s.across, s.across], type: "float32", window: range(s), description: `${s.ask.image}, straightened along ${s.ask.line.title}` });
      downloadBlob(new Blob([start as BlobPart, s.values as BlobPart], { type: "image/tiff" }), name);
      await saveRecord(ctx, record, name);
      return;
    }
    const png = await new Promise<Blob | null>((done) => pictured(s, range(s), physicalText).toBlob(done, "image/png"));
    if (png !== null) downloadBlob(await pngWithRecord(png, record), name);
  };

  const form = region((k: { lines: [string, string][]; images: string[]; line: string; image: string; across: number; most: number; turn: number; method: string; levels: { level: number; voxelSize: number }[]; level?: number; read?: number; range?: [number, number]; unit: boolean; problem?: string }) => {
    if (k.images.length === 0) return emptyState("Open an image to straighten a section of it.", { label: "Open data…", run: () => void ctx.commands.invoke("dataset.add") });
    if (k.lines.length === 0) return emptyState("Draw a line along the vessel, canal or layer first: Annotations, Polyline. Click along it in any of the views; the last line drawn is straightened here.", { label: "Draw a line", run: () => void ctx.commands.invoke("annotations.tool", { tool: "polyline" }) });
    const [unit, per] = k.unit ? lengthUnit(k.across) : ["voxels", 1];
    return [
      field("Along", select(k.lines, k.line, (v) => { line = v; width = undefined; level = undefined; settings(); }, "Along")),
      field("Image", select(k.images.map((n) => [n, n]), k.image, (v) => { follow.chosen(); image = v; level = undefined; window = undefined; settings(); }, "Image")),
      field(`Across, ${unit}`, numberInput(Number((k.across / per).toPrecision(4)), (v) => { if (v > 0) width = v * per; settings(); }, { min: 0, step: "any", "aria-label": `Across, ${unit}` })),
      field("Turned about the line", slider(k.turn, { min: -90, max: 90, step: 1, unit: "°", label: "Turned about the line", onchange: (v) => { turn = v; settings(); } }), "At 0° the section lies in the plane the line bends in, as when it was drawn in one view. At 90° it is square to that."),
      k.levels.length > 1
        ? field("Read at", select([["", "by size"], ...k.levels.map((l): [string, string] => [String(l.level), k.unit ? physicalText(l.voxelSize) : `level ${l.level}`])], k.level === undefined ? "" : String(k.level), (v) => { level = v === "" ? undefined : Number(v); settings(); }, "Read at"))
        : null,
      field("Values from", select([["linear", "between voxels"], ["nearest", "the nearest voxel"]], k.method, (v) => { method = v as Ask["method"]; settings(); }, "Values from")),
      k.range
        ? el("div", { class: "row" },
            field("Black", numberInput(Number(k.range[0].toPrecision(5)), (v) => { window = [v, range(shown!)[1]]; paint(); settings(); }, { step: "any", "aria-label": "Black" })),
            field("White", numberInput(Number(k.range[1].toPrecision(5)), (v) => { window = [range(shown!)[0], v]; paint(); settings(); }, { step: "any", "aria-label": "White" })))
        : null,
      k.range
        ? el("div", { class: "row" }, button("Save PNG", () => void save("png"), "The picture, with a scale bar"), button("Save TIFF", () => void save("tif"), "The values themselves, with the pixel's size"), info("Lengths along the picture are lengths along the line. Across it, what lies inside a sharp bend is drawn more than once, and what lies outside it is drawn thinner.", "About lengths"))
        : null,
      k.problem ? el("div", { class: "row" }, el("p", { class: "hint error", role: "alert" }, k.problem), button("Try again", () => { asked = ""; settings(); }, undefined, "btn small")) : null,
    ];
  }, { class: "sc-form" });

  const summary = () => {
    if (state !== undefined) return state.problem ? "" : state.text;
    const s = shown;
    if (s === undefined) return "";
    const size = s.noUnit ? `${s.columns} × ${s.rows} pixels` : `${physicalText(s.length)} along the line, ${physicalText((s.rows - 1) * s.across)} across`;
    return `${size}. Point at it to see the place in the views, click to go there. ${incomplete(s.unread)}`.trim();
  };

  function settings(): void {
    const { lines, images, of } = current();
    read(of);
    const s = shown;
    form.update({
      lines: lines.map((l) => [l.key, Number.isFinite(l.length) ? `${l.title}, ${physicalText(l.length)}` : l.title]),
      images, line, image, turn, method, level,
      across: of ? across(of) : 1,
      most: of?.length ?? 0,
      levels: s?.levels ?? [],
      range: s && range(s),
      unit: ctx.viewer.hasUnit?.() !== false,
      problem: state?.problem ? state.text : undefined,
    });
    frame.hidden = of === undefined || image === "";
    told.textContent = summary();
    if (s === undefined) canvas.hidden = true;
  }

  const pixelAt = (e: MouseEvent): [number, number] | undefined => {
    if (shown === undefined) return undefined;
    const box = canvas.getBoundingClientRect();
    const c = Math.floor(((e.clientX - box.left) / box.width) * shown.columns);
    const r = Math.floor(((e.clientY - box.top) / box.height) * shown.rows);
    return c >= 0 && r >= 0 && c < shown.columns && r < shown.rows ? [r, c] : undefined;
  };
  let pointed: number[] | undefined;
  const showMark = () => {
    const base = overlay.element.getBoundingClientRect();
    // In the section nearest the place.
    let best: { x: number; y: number; depth: number } | undefined;
    if (pointed !== undefined)
      for (const p of ctx.viewer.panels()) {
        const at = p.kind === "2d" ? p.project(pointed) : undefined;
        const box = p.element.getBoundingClientRect();
        if (at === undefined || at.x < 0 || at.y < 0 || at.x > box.width || at.y > box.height) continue;
        if (best === undefined || Math.abs(at.depth) < best.depth) best = { x: box.left - base.left + at.x, y: box.top - base.top + at.y, depth: Math.abs(at.depth) };
      }
    mark.hidden = best === undefined;
    if (best !== undefined) mark.style.transform = `translate(${best.x}px, ${best.y}px)`;
  };
  canvas.addEventListener("pointermove", (e) => {
    const at = pixelAt(e);
    if (at === undefined || shown === undefined) return;
    const s = shown;
    const [r, c] = at;
    pointed = s.global(r, c);
    const off = ((s.rows - 1) / 2 - r) * s.across;
    told.textContent = s.noUnit ? `Pixel ${c} along, ${(s.rows - 1) / 2 - r} across: ${fmt(s.values[r * s.columns + c])}` : `${physicalText(c * s.along)} along, ${physicalText(Math.abs(off))} ${off >= 0 ? "above" : "below"} the line: ${fmt(s.values[r * s.columns + c])}`;
    showMark();
  });
  canvas.addEventListener("pointerleave", () => {
    pointed = undefined;
    showMark();
    told.textContent = summary();
  });
  canvas.addEventListener("click", (e) => {
    const at = pixelAt(e);
    if (at !== undefined && shown !== undefined) ctx.viewer.setPosition(shown.global(...at));
  });

  const sizes = new ResizeObserver(lay);
  sizes.observe(frame);
  host.classList.add("sc-host");
  host.replaceChildren(el("div", { class: "sc" }, form, el("div", { class: "sc-side" }, frame, told)));
  const follow = new FollowSelection(ctx, (name) => readableImages(ctx).includes(name), () => {
    const now = follow.layer();
    if (now === undefined || now === image) return;
    [image, level, window] = [now, undefined, undefined];
    settings();
  });
  const offs = [() => follow.dispose(), onSceneChanged(ctx, settings), ctx.viewer.onRendered(() => pointed !== undefined && showMark())];
  settings();
  return () => {
    offs.forEach((off) => off());
    clearTimeout(timer);
    control?.abort();
    sizes.disconnect();
    overlay.dispose();
    host.classList.remove("sc-host");
  };
}
