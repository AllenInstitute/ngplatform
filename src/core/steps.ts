/**
 * The number of the step `at` is in along a dimension whose steps begin at
 * `lower` (or a whole number of them from it).  Where they begin near a half,
 * whole numbers are the steps' middles (an image read from a file: voxel 74
 * lies from 73.5 to 74.5); elsewhere their corners, as Neuroglancer counts.
 */
export function stepAt(at: number, lower: number): number {
  const part = Number.isFinite(lower) ? lower - Math.floor(lower) : 0;
  return part > 0.25 && part < 0.75 ? Math.floor(at - part) + 1 : Math.floor(at);
}
