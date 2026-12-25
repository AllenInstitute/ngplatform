/** What every DICOM file made from a scan says alike: whose it is, of which study, and what made it. */
import type { DicomSource } from "@ngplatform/sdk/dicom";
import { dateTime, type Elements, newUid } from "./write.js";

export interface MadeFile {
  sopClass: string;
  sopInstance: string;
  series: string;
  file: Blob;
}

export function madeFrom(source: DicomSource, sopClass: string, modality: string, description: string, number: number): { elements: Elements; sopInstance: string; series: string } {
  const { date, time } = dateTime();
  const [sopInstance, series] = [newUid(), newUid()];
  return {
    sopInstance, series,
    elements: [
      ...source.about.filter((a) => a.tag !== 0x00201040).map((a): Elements[number] => [a.tag, a.vr, a.tag === 0x0020000d && a.text === "" ? newUid() : a.text]),
      [0x00080012, "DA", date], [0x00080013, "TM", time], [0x00080023, "DA", date], [0x00080033, "TM", time],
      [0x00080021, "DA", date], [0x00080031, "TM", time],
      [0x00080016, "UI", sopClass], [0x00080018, "UI", sopInstance],
      [0x00080060, "CS", modality], [0x0008103e, "LO", description],
      [0x00080070, "LO", "ngplatform"], [0x00081090, "LO", "ngplatform"], [0x00181000, "LO", "none"], [0x00181020, "LO", "0.3"],
      [0x0020000e, "UI", series], [0x00200011, "IS", number], [0x00200013, "IS", 1],
    ],
  };
}

const minus = (a: ArrayLike<number>, b: ArrayLike<number>) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

/** A label volume's place: column, row and slice to millimetres, left-posterior-superior. */
export interface Grid {
  size: readonly [number, number, number];
  origin: number[];
  steps: [number[], number[], number[]];
}

/** The place a voxel-to-RAS affine (row by row) gives a grid. */
export function gridOf(size: readonly [number, number, number], voxelToRas: ArrayLike<number>): Grid {
  const column = (c: number) => [-voxelToRas[c], -voxelToRas[4 + c], voxelToRas[8 + c]];
  return { size, origin: column(3), steps: [column(0), column(1), column(2)] };
}

/** A slice of a grid to write: which, where it lies, and the scan's image there when they are pixel for pixel the same. */
export interface PlacedSlice {
  k: number;
  position: number[];
  image?: { sopClass: string; sopInstance: string; frame: number; frames: number };
  thick?: number;
}

/**
 * The slices of a label volume as a file made from the scan has them: one
 * for each image of the scan, where that image is, when the volume is on the
 * scan's grid (a scan unevenly apart shows an image at several places: the
 * one nearest it); otherwise the grid's own.
 */
export function placedSlices(grid: Grid, source: DicomSource): PlacedSlice[] {
  const { origin, steps, size } = grid;
  const own = Array.from({ length: size[2] }, (_v, k): PlacedSlice => ({ k, position: origin.map((v, i) => v + k * steps[2][i]) }));
  const near = (a: ArrayLike<number>, b: ArrayLike<number>, most: number) => Math.hypot(...minus(a, b)) < most;
  const on = [0, 1, 2].every((i) => size[i] === source.size[i]) && near(steps[0], source.across.map((v) => v * source.spacing[0]), 1e-3) && near(steps[1], source.down.map((v) => v * source.spacing[1]), 1e-3);
  const [first] = source.slices;
  if (!on || first?.position === undefined || !near(origin, first.position, source.spacing[0] / 4)) return own;
  const best = new Map<string, { slice: PlacedSlice; off: number }>();
  const alone: PlacedSlice[] = [];
  for (const s of own) {
    const x = source.slices[s.k];
    if (x?.position === undefined) {
      alone.push(s);
      continue;
    }
    const off = Math.hypot(...minus(x.position, s.position));
    const key = `${x.sopInstance}|${x.frame}`;
    const was = best.get(key);
    if (was === undefined || off < was.off) best.set(key, { slice: { k: s.k, position: x.position, image: x, thick: x.thick }, off });
  }
  return [...[...best.values()].map((b) => b.slice), ...alone].sort((a, b) => a.k - b.k);
}
