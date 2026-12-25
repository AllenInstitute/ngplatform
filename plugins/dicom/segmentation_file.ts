/**
 * A label volume as a DICOM segmentation (PS3.3 A.51): a mask of one bit a
 * voxel for each segment, on the slices that have any of it, each where the
 * scan's own image lies.
 */
import type { DicomSource } from "@ngplatform/sdk/dicom";
import { type Grid, type MadeFile, madeFrom, placedSlices } from "./made_from.js";
import { type Code, coded, dicomFile, type Elements, newUid } from "./write.js";

export const SEGMENTATION_CLASS = "1.2.840.10008.5.1.4.1.1.66.4";

export interface FileSegment {
  /** Its number in the volume. */
  value: number;
  name: string;
  colour?: string;
}

/** One slice of the volume, x fastest. */
export type SliceOf = (k: number) => ArrayLike<number>;

/** A label volume and its segments; several on one grid may lie over one another. */
export interface Labels {
  segments: FileSegment[];
  slice: SliceOf;
}

/** Every volume's segments, in order: a segment's number in the file is its place in them, from 1. */
export const allSegments = (volumes: Labels[]): FileSegment[] => volumes.flatMap((v) => v.segments);

const TISSUE: Code = { value: "85756007", scheme: "SCT", meaning: "Tissue" };

/** A colour (#rrggbb) as DICOM writes one: CIELab in 16 bits, white D65 as DCMTK and 3D Slicer take it. */
export function labOf(hex: string): number[] {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  const f = (t: number) => (t > (6 / 29) ** 3 ? Math.cbrt(t) : t / (3 * (6 / 29) ** 2) + 4 / 29);
  const [x, y, z] = [f((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.950456), f(0.2126729 * r + 0.7151522 * g + 0.072175 * b), f((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.088754)];
  return [((116 * y - 16) * 65535) / 100, ((500 * (x - y) + 128) * 65535) / 255, ((200 * (y - z) + 128) * 65535) / 255].map((v) => Math.max(0, Math.min(65535, Math.round(v))));
}

/** The images a file refers to, as a sequence of theirs. */
export const referenced = (images: { sopClass: string; sopInstance: string }[]): Elements[] =>
  [...new Map(images.map((i) => [i.sopInstance, i])).values()].map((i) => [[0x00081150, "UI", i.sopClass], [0x00081155, "UI", i.sopInstance]]);

export function segmentationFile(source: DicomSource, grid: Grid, volumes: Labels[], description: string): MadeFile & { frames: number } {
  const segments = allSegments(volumes);
  const [cols, rows] = grid.size;
  const plane = cols * rows;
  const slices = placedSlices(grid, source);
  /** By segment, the slices with any of it, and where in them. */
  const masks: { segment: number; at: number; where: Uint32Array }[][] = segments.map(() => []);
  let first = 0;
  for (const { segments: own, slice } of volumes) {
    const order = new Map(own.map((s, i) => [s.value, first + i]));
    first += own.length;
    slices.forEach((s, at) => {
      const values = slice(s.k);
      const found = new Map<number, number[]>();
      for (let i = 0; i < plane; ++i) {
        const v = values[i];
        if (v === 0) continue;
        let places = found.get(v);
        if (places === undefined) found.set(v, (places = []));
        places.push(i);
      }
      for (const [v, where] of found) {
        const i = order.get(v);
        if (i !== undefined) masks[i].push({ segment: i + 1, at, where: Uint32Array.from(where) });
      }
    });
  }
  const frames = masks.flat();
  if (frames.length === 0) throw new Error("nothing is painted on the scan's slices");
  const bytes = Math.ceil((frames.length * plane) / 8);
  if (bytes > 0xfffffff0) throw new Error("too large for one DICOM segmentation");
  // One frame's bits follow the last one's.
  const bits = new Uint8Array(bytes);
  frames.forEach((f, n) => {
    const from = n * plane;
    for (const i of f.where) {
      const k = from + i;
      bits[Math.floor(k / 8)] |= 1 << (k % 8);
    }
  });
  const { elements, sopInstance, series } = madeFrom(source, SEGMENTATION_CLASS, "SEG", description, 300);
  const images = slices.flatMap((s) => (s.image === undefined ? [] : [s.image]));
  const used = [...new Set(frames.map((f) => f.at))].sort((a, b) => a - b);
  const unit = (v: number[]) => v.map((x) => x / Math.hypot(...v));
  const [across, down] = [unit(grid.steps[0]), unit(grid.steps[1])];
  const normal = [across[1] * down[2] - across[2] * down[1], across[2] * down[0] - across[0] * down[2], across[0] * down[1] - across[1] * down[0]];
  const gap = Math.abs(grid.steps[2].reduce((n, v, i) => n + v * normal[i], 0));
  const dimensions = newUid();
  const file = dicomFile([
    ...elements,
    [0x00080008, "CS", ["DERIVED", "PRIMARY"]],
    [0x00200052, "UI", source.frameOfReference || newUid()], [0x00201040, "LO", source.about.find((a) => a.tag === 0x00201040)?.text ?? ""],
    [0x00280002, "US", 1], [0x00280004, "CS", "MONOCHROME2"], [0x00280008, "IS", frames.length], [0x00280010, "US", rows], [0x00280011, "US", cols],
    [0x00280100, "US", 1], [0x00280101, "US", 1], [0x00280102, "US", 0], [0x00280103, "US", 0], [0x00282110, "CS", "00"],
    [0x00620001, "CS", "BINARY"], [0x00620013, "CS", "UNDEFINED"],
    [0x00700080, "CS", "SEGMENTATION"], [0x00700081, "LO", description], [0x00700084, "PN", ""],
    [0x00081115, "SQ", images.length === 0 ? undefined : [[[0x0020000e, "UI", source.series], [0x0008114a, "SQ", referenced(images)]]]],
    [0x00620002, "SQ", segments.map((s, i): Elements => [
      [0x00620004, "US", i + 1], [0x00620005, "LO", s.name || `Segment ${s.value}`],
      [0x00620003, "SQ", coded(TISSUE)], [0x0062000f, "SQ", coded(TISSUE)],
      [0x00620008, "CS", "SEMIAUTOMATIC"], [0x00620009, "LO", "ngplatform Segmentation"],
      [0x0062000d, "US", s.colour === undefined ? undefined : labOf(s.colour)],
    ])],
    [0x00209311, "CS", "3D"],
    [0x00209221, "SQ", [[[0x00209164, "UI", dimensions]]]],
    [0x00209222, "SQ", [
      [[0x00209164, "UI", dimensions], [0x00209165, "AT", 0x0062000b], [0x00209167, "AT", 0x0062000a], [0x00209421, "LO", "Segment"]],
      [[0x00209164, "UI", dimensions], [0x00209165, "AT", 0x00200032], [0x00209167, "AT", 0x00209113], [0x00209421, "LO", "Position"]],
    ]],
    [0x52009229, "SQ", [[
      [0x00209116, "SQ", [[[0x00200037, "DS", [...across, ...down]]]]],
      [0x00289110, "SQ", [[[0x00280030, "DS", [Math.hypot(...grid.steps[1]), Math.hypot(...grid.steps[0])]], [0x00180050, "DS", slices[0].thick ?? gap], [0x00180088, "DS", gap]]]],
    ]]],
    [0x52009230, "SQ", frames.map(({ segment, at }): Elements => {
      const { position, image } = slices[at];
      return [
        [0x00209111, "SQ", [[[0x00209157, "UL", [segment, used.indexOf(at) + 1]]]]],
        [0x00209113, "SQ", [[[0x00200032, "DS", position]]]],
        [0x0062000a, "SQ", [[[0x0062000b, "US", segment]]]],
        [0x00089124, "SQ", image === undefined ? undefined : [[
          [0x00082112, "SQ", [[
            [0x00081150, "UI", image.sopClass], [0x00081155, "UI", image.sopInstance], [0x00081160, "IS", image.frames > 1 ? image.frame : undefined],
            [0x0040a170, "SQ", coded({ value: "121322", scheme: "DCM", meaning: "Source image for image processing operation" })],
          ]]],
          [0x00089215, "SQ", coded({ value: "113076", scheme: "DCM", meaning: "Segmentation" })],
        ]]],
      ];
    })],
    [0x7fe00010, "OB", bits],
  ].map((e) => e as Elements[number]));
  return { sopClass: SEGMENTATION_CLASS, sopInstance, series, file, frames: frames.length };
}
