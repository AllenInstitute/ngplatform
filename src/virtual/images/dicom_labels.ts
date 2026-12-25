/**
 * DICOM segmentations and radiotherapy outlines as label volumes.
 *
 * A segmentation file holds a stack of masks for each of its segments, only
 * the slices with something in them; an outline file (RT structure set)
 * holds polygons in millimetres.  Each becomes a volume of numbers, a number
 * a segment, with the file's names and colours.  Where segments lie over one
 * another a single number a voxel cannot hold both, so the later ones go in
 * a further volume.
 */
import { decompress } from "./dicom_codecs.js";
import type { DicomFile, DicomSet } from "./dicom_file.js";
import { numbersOf } from "./dicom_pixels.js";
import { type DicomVolume, frameBytes, type Slice, slicesOf, type Vec3 } from "./dicom_series.js";

export const SEGMENTATION = "1.2.840.10008.5.1.4.1.1.66.4";
export const LABEL_MAP = "1.2.840.10008.5.1.4.1.1.66.7";
export const OUTLINES = "1.2.840.10008.5.1.4.1.1.481.3";

export interface DicomLabel {
  value: number;
  name: string;
  colour?: [number, number, number];
}

const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const minus = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const times = (a: Vec3, n: number): Vec3 => [a[0] * n, a[1] * n, a[2] * n];
const length = (a: Vec3) => Math.hypot(...a);

/** A colour as DICOM writes one (CIELab in 16 bits, white D65 as DCMTK and 3D Slicer take it). */
export function rgbOfLab(v: number[]): [number, number, number] {
  const [l, a, b] = [(v[0] * 100) / 65535, (v[1] * 255) / 65535 - 128, (v[2] * 255) / 65535 - 128];
  const fy = (l + 16) / 116;
  const g = (t: number) => (t > 6 / 29 ? t ** 3 : 3 * (6 / 29) ** 2 * (t - 4 / 29));
  const [x, y, z] = [0.950456 * g(fy + a / 500), g(fy), 1.088754 * g(fy - b / 200)];
  const s = (c: number) => Math.round(255 * Math.max(0, Math.min(1, c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055)));
  return [s(3.2406255 * x - 1.5372080 * y - 0.4986286 * z), s(-0.9689307 * x + 1.8757561 * y + 0.0415175 * z), s(0.0557101 * x - 0.2040211 * y + 1.0569959 * z)];
}

/** Segments put into as few volumes as hold them without one lying over another, in the order given. */
class Shelves {
  /** By volume: the voxels taken on each slice, a bit each. */
  private readonly taken: Map<number, Uint8Array>[] = [];
  /** The volume with room for these masks (slice → a bit a voxel), which are then in it. */
  put(masks: Map<number, Uint8Array>): number {
    let at = this.taken.findIndex((t) => [...masks].every(([k, m]) => {
      const own = t.get(k);
      if (own !== undefined) for (let i = 0; i < m.length; ++i) if (own[i] & m[i]) return false;
      return true;
    }));
    if (at < 0) at = this.taken.push(new Map()) - 1;
    for (const [k, m] of masks) {
      const own = this.taken[at].get(k);
      if (own === undefined) this.taken[at].set(k, m.slice());
      else for (let i = 0; i < m.length; ++i) own[i] |= m[i];
    }
    return at;
  }
}

const bitsOf = (inside: ArrayLike<unknown>): Uint8Array => {
  const out = new Uint8Array((inside.length + 7) >> 3);
  for (let i = 0; i < inside.length; ++i) if (inside[i]) out[i >> 3] |= 1 << (i & 7);
  return out;
};

/** Of planes at some heights (in order) on `count` places `gap` apart from the first: the places each is the nearest to, no farther than `reach`. */
function nearestPlaces(heights: number[], gap: number, count: number, reach: number): Map<number, number[]> {
  const out = new Map<number, number[]>();
  for (let k = 0, i = 0; k < count; ++k) {
    const here = heights[0] + k * gap;
    while (i + 1 < heights.length && Math.abs(heights[i + 1] - here) <= Math.abs(heights[i] - here)) ++i;
    if (Math.abs(heights[i] - here) <= reach) out.set(heights[i], [...(out.get(heights[i]) ?? []), k]);
  }
  return out;
}

/** The middle one of the distances between heights in order. */
const middleGap = (heights: number[]) => heights.slice(1).map((v, i) => v - heights[i]).sort((a, b) => a - b)[(heights.length - 1) >> 1];
/** Whether heights in order are whole numbers of `gap` apart. */
const evenly = (heights: number[], gap: number) => heights.every((v) => Math.abs((v - heights[0]) / gap - Math.round((v - heights[0]) / gap)) < 0.1);

/** A name for one of several volumes of a file. */
const part = (name: string, i: number, n: number) => (n === 1 ? name : `${name}, part ${i + 1}`);
const apart = (n: number) => (n === 1 ? [] : [`some of its segments lie over others, so they are in ${n} parts`]);

/** The volumes of a DICOM segmentation. */
export async function readSegmentation(file: DicomFile, path: string, id: (i: number) => string, name: string): Promise<DicomVolume[]> {
  const s = file.set;
  const slices = slicesOf(file, path, true);
  if (slices.length === 0) return [];
  const one = slices[0];
  if (one.position === undefined) throw new Error("the segmentation does not say where it lies");
  const map = s.text(0x00080016) === LABEL_MAP;
  const labels: DicomLabel[] = s.items(0x00620002).map((x, i) => {
    const lab = x.numbers(0x0062000d, "US");
    return { value: x.number(0x00620004, "US") ?? i + 1, name: x.words(0x00620005, s) || x.items(0x0062000f)[0]?.words(0x00080104, s) || `Segment ${i + 1}`, ...(lab.length === 3 ? { colour: rgbOfLab(lab) } : {}) };
  });
  const each = s.items(0x52009230);
  const all = s.items(0x52009229)[0]?.items(0x0062000a)[0]?.number(0x0062000b, "US");
  const segmentOf = (x: Slice) => (map ? 0 : (each[x.frame]?.items(0x0062000a)[0]?.number(0x0062000b, "US") ?? all ?? 1));
  // Where each frame lies along the stack.
  const normal = cross(one.across, one.down);
  const at = slices.map((x) => dot(x.position!, normal));
  const sorted = [...new Set(at.map((v) => Math.round(v * 1000) / 1000))].sort((a, b) => a - b);
  const [low, high] = [at.indexOf(Math.min(...at)), at.indexOf(Math.max(...at))];
  const span = at[high] - at[low];
  const least = sorted.length > 1 ? Math.min(...sorted.slice(1).map((v, i) => v - sorted[i])) : undefined;
  let gap = one.thick ?? least ?? 1;
  const notes: string[] = [];
  let even = true;
  if (span > 0 && !evenly(sorted, gap)) {
    gap = least!;
    even = evenly(sorted, gap);
    if (!even) notes.push("its slices are unevenly apart: each place shows the nearest one");
  }
  const count = Math.round(span / gap) + 1;
  if (count > 65536) throw new Error("the segmentation's slices are too unevenly apart to make one volume");
  const step = count > 1 ? times(minus(slices[high].position!, slices[low].position!), 1 / (count - 1)) : times(normal, gap);
  const origin = slices[low].position!;
  for (const x of slices) {
    const off = minus(x.position!, [0, 1, 2].map((k) => origin[k] + step[k] * Math.round((dot(x.position!, normal) - at[low]) / gap)) as Vec3);
    if (Math.abs(dot(off, one.across)) > one.spacing[1] / 2 || Math.abs(dot(off, one.down)) > one.spacing[0] / 2 || x.rows !== one.rows || x.cols !== one.cols) throw new Error("a segmentation made of tiles, as of a slide, is not read");
  }
  const most = s.number(0x0062000e, "US") ?? 1;
  const fraction = s.text(0x00620001) === "FRACTIONAL";
  if (fraction) notes.push("it says how much of each voxel is in a segment: half or more is shown as in it");
  const values = async (x: Slice) => {
    const raw = await frameBytes(x.image, x.frame);
    const { syntax, pixels, set } = x.image.file;
    return numbersOf(pixels!.encapsulated ? decompress(syntax, raw, x.image.format).bytes : raw, x.image.format, pixels!.encapsulated || set.little, pixels!.encapsulated ? 0 : x.frame);
  };
  const inside = (v: ArrayLike<number>) => (fraction ? Uint8Array.from(v, (x) => (x * 2 >= most ? 1 : 0)) : v);
  /** The slices of a scan unevenly apart by the places they are nearest to, no farther than half their spacing. */
  const places = even ? undefined : nearestPlaces(sorted, gap, count, Math.max(middleGap(sorted), one.measured ?? 0) / 2 + 0.01);
  /** By segment, its frames by slice. */
  const frames = new Map<number, Map<number, Slice>>();
  slices.forEach((x, i) => {
    const g = segmentOf(x);
    if (!frames.has(g)) frames.set(g, new Map());
    for (const k of places === undefined ? [Math.round((at[i] - at[low]) / gap)] : (places.get(Math.round(at[i] * 1000) / 1000) ?? [])) frames.get(g)!.set(k, x);
  });
  const parts: { segments: number[] }[] = [];
  if (map) parts.push({ segments: [0] });
  else {
    const shelves = new Shelves();
    for (const [segment, own] of [...frames].sort((a, b) => a[0] - b[0])) {
      const masks = new Map<number, Uint8Array>();
      for (const [k, x] of own) masks.set(k, bitsOf(inside(await values(x))));
      const p = shelves.put(masks);
      (parts[p] ??= { segments: [] }).segments.push(segment);
    }
  }
  return parts.map(({ segments }, i) => ({
    id: id(i), name: part(name, i, parts.length), modality: "SEG", files: [path],
    slices: [], size: [one.cols, one.rows, count, 1], origin,
    steps: [times(one.across, one.spacing[1]), times(one.down, one.spacing[0]), step],
    repetition: undefined, window: undefined, notes: i === 0 ? [...notes, ...apart(parts.length)] : [],
    set: s,
    labels: map ? labels.filter((l) => l.value > 0) : labels.filter((l) => segments.includes(l.value)),
    plane: async (k) => {
      const out = new Uint16Array(one.rows * one.cols);
      for (const segment of segments) {
        const x = frames.get(segment)?.get(k);
        if (x === undefined) continue;
        const v = map ? await values(x) : inside(await values(x));
        if (map) out.set(v);
        else for (let j = 0; j < out.length; ++j) if (v[j]) out[j] = segment;
      }
      return out;
    },
  }));
}

/** Voxels whose middle is in some closed outlines on a plane (columns and rows, in voxels): in an odd number of them, so an outline in another cuts a hole. */
export function fill(outlines: Float64Array[], wide: number, tall: number): Uint8Array {
  const out = new Uint8Array(wide * tall);
  const crossings: number[][] = Array.from({ length: tall }, () => []);
  for (const p of outlines) {
    const n = p.length / 2;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const [x0, y0, x1, y1] = [p[2 * j], p[2 * j + 1], p[2 * i], p[2 * i + 1]];
      const [lo, hi] = y0 < y1 ? [y0, y1] : [y1, y0];
      for (let y = Math.max(0, Math.ceil(lo)); y < hi && y < tall; ++y) crossings[y].push(x0 + ((y - y0) * (x1 - x0)) / (y1 - y0));
    }
  }
  crossings.forEach((xs, y) => {
    xs.sort((a, b) => a - b);
    for (let i = 0; i + 1 < xs.length; i += 2) for (let x = Math.max(0, Math.ceil(xs[i])); x < xs[i + 1] && x < wide; ++x) out[y * wide + x] = 1;
  });
  return out;
}

interface Region {
  label: DicomLabel;
  outlines: Vec3[][];
}

/** The regions an RT structure set outlines, and what in it is not an outline of a region. */
export function regionsOf(s: DicomSet): { regions: Region[]; points: number } {
  const named = new Map(s.items(0x30060020).map((r) => [r.number(0x30060022, "IS"), r.words(0x30060026, s)]));
  let points = 0;
  const regions = s.items(0x30060039).map((r, i): Region => {
    const number = r.number(0x30060084, "IS") ?? i + 1;
    const colour = r.numbers(0x3006002a, "IS");
    const outlines = r.items(0x30060040).flatMap((c) => {
      const v = c.numbers(0x30060050, "DS");
      if (!/^CLOSED/.test(c.text(0x30060042)) || v.length < 9) {
        ++points;
        return [];
      }
      return [Array.from({ length: Math.floor(v.length / 3) }, (_v, k) => [v[3 * k], v[3 * k + 1], v[3 * k + 2]] as Vec3)];
    });
    return { label: { value: number > 0 && number < 65536 ? number : i + 1, name: named.get(number) || `Region ${number}`, ...(colour.length === 3 ? { colour: colour as [number, number, number] } : {}) }, outlines };
  });
  return { regions: regions.filter((r) => r.outlines.length > 0), points };
}

/** The plane an outline lies in, by its longest way round (Newell). */
function normalOf(p: Vec3[]): Vec3 {
  const n: Vec3 = [0, 0, 0];
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const c = cross(minus(p[j], p[0]), minus(p[i], p[0]));
    for (let k = 0; k < 3; ++k) n[k] += c[k];
  }
  return times(n, 1 / (length(n) || 1));
}

/**
 * The volumes of an RT structure set: on the grid of the scan it was drawn
 * on, when that is among `scans`; otherwise on one of its own, 500 pixels
 * across, a slice for each plane of outlines.
 */
export function readOutlines(file: DicomFile, path: string, scans: DicomVolume[], id: (i: number) => string, name: string): DicomVolume[] {
  const s = file.set;
  const { regions, points } = regionsOf(s);
  if (regions.length === 0) return [];
  const notes: string[] = [];
  if (points > 0) notes.push(`${points} of its marks are points or open lines, which are not shown`);
  const normal = normalOf(regions.flatMap((r) => r.outlines).reduce((a, b) => (b.length > a.length ? b : a)));
  const frame = s.items(0x30060010)[0]?.text(0x00200052) || s.items(0x30060020)[0]?.text(0x30060024) || s.text(0x00200052);
  const series = new Set(s.items(0x30060010).flatMap((f) => f.items(0x30060012)).flatMap((f) => f.items(0x30060014)).map((f) => f.text(0x0020000e)));
  const flat = (v: DicomVolume) => Math.abs(dot(cross(v.steps[0], v.steps[1]), normal)) > 0.999 * length(v.steps[0]) * length(v.steps[1]);
  const scan = scans.find((v) => series.has(v.set.text(0x0020000e)) && flat(v)) ?? scans.find((v) => frame !== "" && v.set.text(0x00200052) === frame && flat(v));
  let [origin, steps, size]: [Vec3, [Vec3, Vec3, Vec3], [number, number, number]] = [[0, 0, 0], [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [1, 1, 1]];
  /** The slices an outline `height` along `normal` is on; undefined: the one its place falls on. */
  let slicesAt: ((height: number) => number[]) | undefined;
  if (scan !== undefined) {
    [origin, steps, size] = [scan.origin, scan.steps, [scan.size[0], scan.size[1], scan.size[2]]];
    // A scan unevenly apart shows some of its slices at several places: their outlines too.
    const shown = scan.slices[0].map((x) => (x?.position === undefined ? undefined : dot(x.position, normal)));
    const own = [...new Set(shown.filter((v) => v !== undefined))];
    if (own.length < shown.filter((v) => v !== undefined).length) {
      slicesAt = (height) => {
        const near = own.reduce((a, b) => (Math.abs(b - height) < Math.abs(a - height) ? b : a));
        return shown.flatMap((v, k) => (v === near ? [k] : []));
      };
    }
  }
  else {
    // The two of the body's axes the outlines lie most along, square to them.
    const up = normal.map((v) => v * (Math.sign(normal[normal.reduce((m, x, k) => (Math.abs(x) > Math.abs(normal[m]) ? k : m), 0)]) || 1)) as Vec3;
    const axis: Vec3 = Math.abs(up[0]) < 0.8 ? [1, 0, 0] : [0, 1, 0];
    const flatAxis = minus(axis, times(up, dot(axis, up)));
    const u = times(flatAxis, 1 / length(flatAxis));
    const w = cross(up, u);
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    const planes = new Set<number>();
    for (const r of regions) {
      for (const o of r.outlines) {
        planes.add(Math.round(dot(o[0], up) * 100) / 100);
        for (const p of o) [u, w, up].forEach((a, k) => {
          lo[k] = Math.min(lo[k], dot(p, a));
          hi[k] = Math.max(hi[k], dot(p, a));
        });
      }
    }
    const heights = [...planes].sort((a, b) => a - b);
    const gap = heights.length > 1 ? Math.min(...heights.slice(1).map((v, i) => v - heights[i])) : 1;
    const pixel = Math.max(hi[0] - lo[0], hi[1] - lo[1]) / 500 || 1;
    size = [Math.ceil((hi[0] - lo[0]) / pixel) + 3, Math.ceil((hi[1] - lo[1]) / pixel) + 3, Math.round((hi[2] - lo[2]) / gap) + 1];
    if (size[2] > 65536) throw new Error("the outlines' planes are too unevenly apart to make one volume");
    const start = [lo[0] - pixel, lo[1] - pixel, lo[2]];
    origin = [0, 1, 2].map((k) => u[k] * start[0] + w[k] * start[1] + up[k] * start[2]) as Vec3;
    steps = [times(u, pixel), times(w, pixel), times(up, gap)];
    if (!evenly(heights, gap)) {
      const places = nearestPlaces(heights, gap, size[2], middleGap(heights) / 2 + 0.01);
      const turn = Math.sign(dot(up, normal));
      slicesAt = (height) => places.get(Math.round(height * turn * 100) / 100) ?? [];
    }
    notes.push(`the scan they were drawn on is not in this folder, so they are filled in on a grid of ${Number(pixel.toPrecision(2))} mm`);
  }
  // Millimetres to voxels.
  const [a, b, c] = steps;
  const det = dot(a, cross(b, c));
  const rows = [times(cross(b, c), 1 / det), times(cross(c, a), 1 / det), times(cross(a, b), 1 / det)];
  const placed = regions.map((r) => {
    const by = new Map<number, Float64Array[]>();
    for (const o of r.outlines) {
      const p = o.map((v) => minus(v, origin));
      const k = Math.round(p.reduce((n, v) => n + dot(v, rows[2]), 0) / p.length);
      const flatOutline = Float64Array.from(p.flatMap((v) => [dot(v, rows[0]), dot(v, rows[1])]));
      for (const at of slicesAt?.(dot(o[0], normal)) ?? [k]) {
        if (at < 0 || at >= size[2]) continue;
        if (!by.has(at)) by.set(at, []);
        by.get(at)!.push(flatOutline);
      }
    }
    return { label: r.label, by };
  });
  const parts: (typeof placed)[] = [];
  const shelves = new Shelves();
  for (const r of placed) (parts[shelves.put(new Map([...r.by].map(([k, o]) => [k, bitsOf(fill(o, size[0], size[1]))])))] ??= []).push(r);
  const files = [path, ...(scan?.files ?? [])];
  return parts.map((own, i) => ({
    id: id(i), name: part(name, i, parts.length), modality: "RTSTRUCT", files,
    slices: [], size: [...size, 1], origin, steps, repetition: undefined, window: undefined,
    notes: i === 0 ? [...notes, ...apart(parts.length)] : [],
    set: s,
    labels: own.map((r) => r.label),
    plane: (k) => {
      const out = new Uint16Array(size[0] * size[1]);
      for (const r of own) {
        const o = r.by.get(k);
        if (o === undefined) continue;
        const m = fill(o, size[0], size[1]);
        for (let j = 0; j < out.length; ++j) if (m[j]) out[j] = r.label.value;
      }
      return Promise.resolve(out);
    },
  }));
}
