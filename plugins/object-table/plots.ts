/**
 * The object table's plots: a column's spread (drag across it to keep a
 * range), its names counted (click one to keep it), two columns against
 * each other (drag a box), and a column's spread for each name.  What the
 * query and the other plots leave out is faint.  In the app's greys, or in
 * the colours the objects have in the views.
 */
import { el, svgEl } from "@ngplatform/sdk/dom";
import { ticks } from "@ngplatform/sdk/format";
import { counts, histogram, type NumberColumn, type ObjectTable, summaries, type TextColumn } from "@ngplatform/sdk/table";

export const short = (v: number, digits = 4) => (Number.isFinite(v) ? (Math.abs(v) >= 1e6 || (v !== 0 && Math.abs(v) < 1e-3) ? v.toExponential(2) : String(Number(v.toPrecision(digits)))) : "–");

const W = 300;
const H = 150;
const PAD = { left: 46, right: 10, top: 8, bottom: 30 };
const w = W - PAD.left - PAD.right;
const h = H - PAD.top - PAD.bottom;
const BINS = 48;
/** Names drawn; the rest are said to be there. */
const MOST = 24;

export type Colour = [number, number, number];
const css = (c: Colour) => `rgb(${c.join(", ")})`;

const text = (x: number, y: number, words: string, anchor = "middle") => {
  const t = svgEl("text", { x, y, class: "ob-tick", "text-anchor": anchor });
  t.textContent = words;
  return t;
};
const frame = (label: string, height = H) => svgEl("svg", { viewBox: `0 0 ${W} ${height}`, class: "ob-plot", role: "img", "aria-label": label });

function axes(root: SVGElement, x: { lo: number; hi: number; title: string }, y: { lo: number; hi: number; title: string }): void {
  const sx = (v: number) => PAD.left + ((v - x.lo) / (x.hi - x.lo || 1)) * w;
  const sy = (v: number) => PAD.top + (1 - (v - y.lo) / (y.hi - y.lo || 1)) * h;
  for (const t of ticks(y.lo, y.hi, 3)) root.append(svgEl("line", { x1: PAD.left, x2: PAD.left + w, y1: sy(t), y2: sy(t), class: "ob-grid" }), text(PAD.left - 4, sy(t) + 3, short(t, 3), "end"));
  for (const t of ticks(x.lo, x.hi, 4)) root.append(text(sx(t), PAD.top + h + 13, short(t, 3)));
  root.append(svgEl("line", { x1: PAD.left, x2: PAD.left + w, y1: PAD.top + h, y2: PAD.top + h, class: "ob-axis" }), text(PAD.left + w, H - 4, x.title, "end"));
  if (y.title) root.append(text(PAD.left, H - 4, y.title, "start"));
}

/** Calls back with what a drag over the plot spans, each side as a share of the plot (0 to 1; y upwards); a click alone gives nothing. */
function dragged(root: SVGElement, both: boolean, done: (x: [number, number], y: [number, number]) => void): void {
  const hit = svgEl("rect", { x: PAD.left, y: PAD.top, width: w, height: h, fill: "transparent", class: "ob-hit" });
  const box = svgEl("rect", { class: "ob-drag", visibility: "hidden" });
  root.append(hit, box);
  let from: [number, number] | undefined;
  const at = (e: PointerEvent): [number, number] => {
    const r = root.getBoundingClientRect();
    const clamp = (v: number) => Math.min(1, Math.max(0, v));
    return [clamp((((e.clientX - r.left) / r.width) * W - PAD.left) / w), clamp(1 - (((e.clientY - r.top) / r.height) * H - PAD.top) / h)];
  };
  hit.addEventListener("pointerdown", (e) => {
    from = at(e);
    hit.setPointerCapture?.(e.pointerId);
  });
  hit.addEventListener("pointermove", (e) => {
    if (from === undefined) return;
    const to = at(e);
    const [x0, x1] = [Math.min(from[0], to[0]), Math.max(from[0], to[0])];
    const [y0, y1] = both ? [Math.min(from[1], to[1]), Math.max(from[1], to[1])] : [0, 1];
    for (const [k, v] of Object.entries({ x: PAD.left + x0 * w, width: (x1 - x0) * w, y: PAD.top + (1 - y1) * h, height: (y1 - y0) * h, visibility: "visible" })) box.setAttribute(k, String(v));
  });
  hit.addEventListener("pointerup", (e) => {
    if (from === undefined) return;
    const [a, b] = [from, at(e)];
    from = undefined;
    box.setAttribute("visibility", "hidden");
    if (Math.abs(a[0] - b[0]) * w < 3 && (!both || Math.abs(a[1] - b[1]) * h < 3)) return;
    done([Math.min(a[0], b[0]), Math.max(a[0], b[0])], [Math.min(a[1], b[1]), Math.max(a[1], b[1])]);
  });
}

/** A number column's spread: `rows` faint, `found` among them full; a drag keeps a range. */
export function spread(c: NumberColumn, rows: Uint32Array, found: Uint32Array, range: [number, number] | undefined, keep: (range: [number, number]) => void, colourOf?: (v: number) => Colour): HTMLElement {
  const all = histogram(c, rows, BINS);
  const some = histogram(c, found, BINS, [all.lo, all.hi]);
  const most = Math.max(1, ...all.counts);
  const root = frame(`How many objects have each ${c.title}`);
  axes(root, { lo: all.lo, hi: all.hi, title: c.title }, { lo: 0, hi: most, title: "" });
  const step = w / BINS;
  const bar = (n: number, i: number, cls: string, fill?: string) => {
    if (n === 0) return;
    // One object among a million is still seen.
    const tall = Math.max(1, (n / most) * h);
    root.append(svgEl("rect", { x: PAD.left + i * step, y: PAD.top + h - tall, width: Math.max(0.5, step - 0.6), height: tall, class: cls, ...(fill ? { style: `fill: ${fill}` } : {}) }));
  };
  all.counts.forEach((n, i) => {
    bar(n, i, "ob-all");
    bar(some.counts[i], i, "ob-found", colourOf && css(colourOf(all.lo + ((i + 0.5) / BINS) * (all.hi - all.lo))));
  });
  if (range !== undefined) {
    const sx = (v: number) => PAD.left + Math.min(1, Math.max(0, (v - all.lo) / (all.hi - all.lo || 1))) * w;
    root.append(svgEl("rect", { x: sx(range[0]), y: PAD.top, width: Math.max(1, sx(range[1]) - sx(range[0])), height: h, class: "ob-kept" }));
  }
  dragged(root, false, ([a, b]) => keep([all.lo + a * (all.hi - all.lo), all.lo + b * (all.hi - all.lo)]));
  return el("div", {}, root as unknown as Node);
}

/** How many objects have each name; a click keeps those with it, or lets it go. */
export function names(c: TextColumn, rows: Uint32Array, found: Uint32Array, picked: readonly string[], pick: (name: string) => void, colourOf?: (name: string) => Colour): HTMLElement {
  const all = counts(c, rows);
  const some = new Map(counts(c, found).map((n) => [n.name, n.count]));
  const most = Math.max(1, all[0]?.count ?? 1);
  return el(
    "div",
    { class: "ob-names" },
    ...all.slice(0, MOST).map(({ name, count }) => {
      const n = some.get(name) ?? 0;
      return el(
        "button",
        { type: "button", class: "ob-name", "aria-pressed": String(picked.includes(name)), title: picked.includes(name) ? "Let go of it" : "Show only these", onclick: () => pick(name) },
        el("span", { class: "ob-name-text" }, name || "(none)"),
        el("span", { class: "ob-name-bar" }, el("span", { class: "ob-all", style: `width: ${(100 * count) / most}%` }), el("span", { class: "ob-found", style: `width: ${(100 * n) / most}%${colourOf ? `; background: ${css(colourOf(name))}` : ""}` })),
        el("span", { class: "ob-name-count" }, n === count ? String(count) : `${n} of ${count}`),
      );
    }),
    all.length > MOST ? el("p", { class: "hint" }, `The ${MOST} commonest of ${all.length}: a query finds the others.`) : null,
  );
}

/** Two columns against each other: a point an object, brighter where many lie together; a drag keeps a box. */
export function scatter(x: NumberColumn, y: NumberColumn, rows: Uint32Array, found: Uint32Array, keep: (x: [number, number], y: [number, number]) => void, colourOf?: (row: number) => Colour): HTMLElement {
  const [xs, ys] = [histogram(x, rows, 1), histogram(y, rows, 1)];
  const root = frame(`${y.title} against ${x.title}`);
  axes(root, { ...xs, title: x.title }, { ...ys, title: `${y.title} ↑` });
  // Drawn at twice the size for sharp points; the plot's lines are over it.
  const canvas = el("canvas", { class: "ob-points", width: 2 * w, height: 2 * h, "aria-hidden": "true" });
  const g = canvas.getContext?.("2d");
  if (g) {
    const image = g.createImageData(2 * w, 2 * h);
    const draw = (some: Uint32Array, size: number, of: (row: number) => Colour, strength: number) => {
      for (let i = 0; i < some.length; ++i) {
        const r = some[i];
        const [vx, vy] = [x.values[r], y.values[r]];
        if (!Number.isFinite(vx) || !Number.isFinite(vy)) continue;
        const px = Math.round(((vx - xs.lo) / (xs.hi - xs.lo || 1)) * (2 * w - 1));
        const py = Math.round((1 - (vy - ys.lo) / (ys.hi - ys.lo || 1)) * (2 * h - 1));
        const c = of(r);
        for (let dy = 0; dy < size; ++dy) {
          for (let dx = 0; dx < size; ++dx) {
            const at = 4 * ((py + dy) * 2 * w + px + dx);
            if (px + dx >= 2 * w || py + dy >= 2 * h) continue;
            for (let k = 0; k < 3; ++k) image.data[at + k] = c[k];
            image.data[at + 3] = Math.min(255, image.data[at + 3] + strength);
          }
        }
      }
    };
    const size = found.length > 20000 ? 1 : found.length > 2000 ? 2 : 4;
    const strength = found.length > 200000 ? 40 : found.length > 20000 ? 110 : 220;
    if (rows.length > found.length) draw(rows, size, () => [128, 128, 128], strength / 3);
    draw(found, size, colourOf ?? (() => [160, 160, 160]), strength);
    g.putImageData(image, 0, 0);
  }
  dragged(root, true, (a, b) => {
    const span = (s: { lo: number; hi: number }, v: [number, number]): [number, number] => [s.lo + v[0] * (s.hi - s.lo), s.lo + v[1] * (s.hi - s.lo)];
    keep(span(xs, a), span(ys, b));
  });
  return el("div", { class: "ob-scatter" }, canvas, root as unknown as Node);
}

/** A column's spread for each name: a box from the first to the third quarter with the median across it, and lines to the lowest and highest. */
export function boxes(c: NumberColumn, by: TextColumn, found: Uint32Array, colourOf?: (name: string) => Colour): HTMLElement {
  const groups = summaries(c, by, found, MOST).filter((g) => g.count > 0);
  if (groups.length === 0) return el("p", { class: "hint" }, "No object has both.");
  const lo = Math.min(...groups.map((g) => g.min));
  const hi = Math.max(...groups.map((g) => g.max));
  const row = 18;
  const left = 96;
  const height = groups.length * row + PAD.bottom;
  const root = frame(`${c.title} for each ${by.title}`, height);
  const wide = W - left - PAD.right;
  const sx = (v: number) => left + ((v - lo) / (hi - lo || 1)) * wide;
  for (const t of ticks(lo, hi, 4)) root.append(svgEl("line", { x1: sx(t), x2: sx(t), y1: 0, y2: groups.length * row, class: "ob-grid" }), text(sx(t), groups.length * row + 13, short(t, 3)));
  groups.forEach((g, i) => {
    const y = i * row + row / 2;
    const said = `${g.name || "(none)"}: ${g.count} objects, median ${short(g.median)}, middle half ${short(g.q1)} to ${short(g.q3)}, all ${short(g.min)} to ${short(g.max)}`;
    const title = svgEl("title");
    title.textContent = said;
    const name = g.name || "(none)";
    const group = svgEl("g", {});
    group.append(
      title,
      svgEl("rect", { x: 0, y: y - row / 2, width: W, height: row, fill: "transparent" }),
      text(left - 6, y + 3, name.length > 15 ? `${name.slice(0, 14)}…` : name, "end"),
      svgEl("line", { x1: sx(g.min), x2: sx(g.max), y1: y, y2: y, class: "ob-whisker" }),
      svgEl("rect", { x: sx(g.q1), y: y - 5, width: Math.max(1, sx(g.q3) - sx(g.q1)), height: 10, class: "ob-box", ...(colourOf ? { style: `fill: ${css(colourOf(g.name))}` } : {}) }),
      svgEl("line", { x1: sx(g.median), x2: sx(g.median), y1: y - 6, y2: y + 6, class: "ob-median" }),
    );
    root.append(group);
  });
  root.append(text(W - PAD.right, height - 4, c.title, "end"));
  const total = counts(by, found).length;
  return el("div", {}, root as unknown as Node, total > groups.length ? el("p", { class: "hint" }, `The ${groups.length} commonest of ${total}.`) : null);
}

/** The columns a plot can be of. */
export const numbersOf = (t: ObjectTable) => t.columns.filter((c): c is NumberColumn => c.kind === "number");
export const textsOf = (t: ObjectTable) => t.columns.filter((c): c is TextColumn => c.kind === "text");
