/**
 * Saving labels drawn on a DICOM scan as DICOM (a segmentation, or
 * radiotherapy outlines), with a report of each segment's size and
 * brightness.  The files themselves are written by ../dicom/.
 */
import type { DicomSource } from "@ngplatform/sdk/dicom";
import { outlinesFile } from "../dicom/outlines_file.js";
import { gridOf, type MadeFile } from "../dicom/made_from.js";
import { reportFile, type SegmentMeasures } from "../dicom/report_file.js";
import { type Labels, segmentationFile } from "../dicom/segmentation_file.js";
import { CHUNK, type LabelVolume, type Vec3 } from "./label_volume.js";
import type { SavedLabel } from "./save.js";

export interface DrawnLabels {
  volume: LabelVolume;
  labels: SavedLabel[];
  /** The scan's values over a box of the labels' voxels. */
  values(lo: Vec3, hi: Vec3): Promise<{ lo: ArrayLike<number>; size: ArrayLike<number>; data: ArrayLike<number> } | undefined>;
}

/** Each segment's size, and the scan's values in it: read a chunk of labels at a time, only where something is painted. */
export async function measuresOf(drawn: DrawnLabels[], progress?: (done: number, total: number) => void): Promise<SegmentMeasures[]> {
  const out: SegmentMeasures[] = [];
  const total = drawn.reduce((n, d) => n + d.volume.keys().length, 0);
  let done = 0;
  for (const { volume, labels, values } of drawn) {
    const m = volume.voxelToRas;
    const voxel = Math.abs(m[0] * (m[5] * m[10] - m[6] * m[9]) - m[1] * (m[4] * m[10] - m[6] * m[8]) + m[2] * (m[4] * m[9] - m[5] * m[8]));
    const sums = new Map(labels.map((l) => [l.value, { n: 0, seen: 0, mean: 0, square: 0, min: Infinity, max: -Infinity }]));
    for (const key of volume.keys()) {
      const lo = volume.coords(key).map((c) => c * CHUNK) as unknown as Vec3;
      const hi = lo.map((v, k) => Math.min(volume.size[k], v + CHUNK)) as unknown as Vec3;
      const own = volume.dense({ lo, hi });
      if (own.some((v) => v > 0)) {
        const image = await values(lo, hi);
        for (let i = 0; i < own.length; ++i) {
          const s = own[i] === 0 ? undefined : sums.get(own[i]);
          if (s === undefined) continue;
          ++s.n;
          const v = image?.data[i];
          if (v === undefined || !Number.isFinite(v)) continue;
          // (Welford: no large sums of squares.)
          const d = v - s.mean;
          s.mean += d / ++s.seen;
          s.square += d * (v - s.mean);
          s.min = Math.min(s.min, v);
          s.max = Math.max(s.max, v);
        }
      }
      progress?.(++done, total);
    }
    for (const l of labels) {
      const s = sums.get(l.value)!;
      out.push({ segment: out.length + 1, name: l.name || `Segment ${l.value}`, volume: s.n * voxel, ...(s.seen === 0 ? {} : { values: { mean: s.mean, sd: Math.sqrt(s.square / Math.max(1, s.seen - 1)), min: s.min, max: s.max } }) });
    }
  }
  return out.filter((m) => m.volume > 0);
}

/** The file (and the report, when asked for) of labels that lie on one grid. */
export async function dicomOf(source: DicomSource, drawn: DrawnLabels[], options: { kind: "segmentation" | "outlines"; description: string; report: boolean; progress?: (text: string) => void }): Promise<{ made: MadeFile; report?: MadeFile }> {
  const { volume } = drawn[0];
  const [nx, ny] = volume.size;
  const volumes = drawn.map((d): Labels => ({
    segments: d.labels.map((l) => ({ value: l.value, name: l.name ?? "", colour: l.colour })),
    slice: (k) => d.volume.dense({ lo: [0, 0, k], hi: [nx, ny, k + 1] }),
  }));
  const grid = gridOf(volume.size, volume.voxelToRas);
  options.progress?.("Writing…");
  if (options.kind === "outlines") return { made: outlinesFile(source, grid, volumes, options.description) };
  const made = segmentationFile(source, grid, volumes, options.description);
  if (!options.report) return { made };
  const measures = await measuresOf(drawn, (done, total) => options.progress?.(`Measuring: ${Math.round((100 * done) / total)}%`));
  return { made, report: reportFile(source, made, measures, `${options.description}: measures`) };
}
