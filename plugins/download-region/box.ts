/**
 * The box to save: where it lies, its line-up with a section, and the grid
 * of voxels it is saved on.  Pure: no DOM, no viewer.
 *
 * A box is in millimetres along x, y and z as the image is shown, so that
 * choosing another voxel size never moves it.  Its axes point across, down
 * and through (into the screen) as it was lined up: a file whose columns,
 * rows and slices run along them shows what the section showed, not
 * mirrored.  Matrices are 4 x 4 row-major; voxels are whole numbers at
 * their centres.
 */
import { apply4, invert4, type Mat4, multiply4, type Vec3 } from "@ngplatform/sdk/mat4";

export interface Box {
  centre: Vec3;
  /** Unit vectors: across, down and through. */
  axes: [Vec3, Vec3, Vec3];
  /** Its lengths along them. */
  size: Vec3;
}

/** A section on screen: its middle, the directions across and down it, and how much of them the view shows (mm). */
export interface Section {
  centre: Vec3;
  right: Vec3;
  down: Vec3;
  width: number;
  height: number;
}

/** A level of an image as it is shown: its voxels along x, y and z, and where they are (mm). */
export interface PlacedLevel {
  size: Vec3;
  voxelToShown: Mat4;
}

/** The voxels a box is saved as. */
export interface SaveGrid {
  /** Columns, rows and slices. */
  size: Vec3;
  /** From a voxel of the file to where it is shown (mm), and to the voxel of the level there. */
  voxelToShown: Mat4;
  toVoxel: Mat4;
}

/** How the values are made: between the voxels (any angle), or copied. */
export type Values = "tilted" | "upright";

const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const plus = (a: Vec3, b: Vec3, s = 1): Vec3 => [a[0] + s * b[0], a[1] + s * b[1], a[2] + s * b[2]];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const unit = (v: Vec3): Vec3 => {
  const n = Math.hypot(...v);
  return [v[0] / n, v[1] / n, v[2] / n];
};
const column = (m: Mat4, k: number): Vec3 => [m[k], m[4 + k], m[8 + k]];
const matrix = (columns: Vec3[], origin: Vec3): Mat4 =>
  Float64Array.from([0, 1, 2].flatMap((r) => [columns[0][r], columns[1][r], columns[2][r], origin[r]]).concat([0, 0, 0, 1]));

/** A voxel's edges (mm). */
export const edgesOf = (m: Mat4): Vec3 => [0, 1, 2].map((k) => Math.hypot(...column(m, k))) as Vec3;

/** How much of the view a new box takes, so that its outline can be seen and dragged. */
const OF_VIEW = 0.9;

/**
 * A box lined up with a section: across and down as the screen, its middle
 * slice the section, as large as the part of the image the view shows, a
 * tenth as thick; undefined when the section does not show the image.
 */
export function lineUp(section: Section, image: PlacedLevel): Box | undefined {
  const right = unit(section.right);
  // (Square to it, whatever rounding the view's numbers have.)
  const down = unit(plus(section.down, right, -dot(section.down, right)));
  const through = cross(right, down);
  // Where the section's plane cuts the edges of the image's box, across and down from its middle.
  const corner = (c: number) => plus(apply4(image.voxelToShown, [0, 1, 2].map((k) => ((c >> k) & 1 ? image.size[k] - 0.5 : -0.5))), section.centre, -1);
  const cut: [number, number][] = [];
  for (let c = 0; c < 8; ++c) {
    for (let k = 0; k < 3; ++k) {
      if ((c >> k) & 1) continue;
      const [a, b] = [corner(c), corner(c | (1 << k))];
      const [da, db] = [dot(a, through), dot(b, through)];
      if (da * db > 0) continue;
      const at = da === db ? [a, b] : [plus(a, plus(b, a, -1), da / (da - db))];
      for (const p of at) cut.push([dot(p, right), dot(p, down)]);
    }
  }
  if (cut.length === 0) return undefined;
  const span = (k: 0 | 1, half: number): [number, number] => [Math.max(-half, Math.min(...cut.map((p) => p[k]))), Math.min(half, Math.max(...cut.map((p) => p[k])))];
  const [x0, x1] = span(0, (OF_VIEW * section.width) / 2);
  const [y0, y1] = span(1, (OF_VIEW * section.height) / 2);
  if (!(x1 > x0 && y1 > y0)) return undefined;
  return {
    centre: plus(plus(section.centre, right, (x0 + x1) / 2), down, (y0 + y1) / 2),
    axes: [right, down, through],
    size: [x1 - x0, y1 - y0, Math.min(x1 - x0, y1 - y0) / 10],
  };
}

/** For each of a box's axes, the image's axis nearest it (0 to 2) and which way along it (1 or -1), as many turns as the box. */
function nearest(axes: readonly Vec3[], image: readonly Vec3[]): { along: Vec3; sign: Vec3 } {
  let best: { along: Vec3; sign: Vec3 } | undefined;
  let most = -Infinity;
  const turn = Math.sign(dot(cross(axes[0], axes[1]), axes[2]));
  for (const along of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]] as Vec3[]) {
    for (let s = 0; s < 8; ++s) {
      const sign = [0, 1, 2].map((k) => ((s >> k) & 1 ? -1 : 1)) as Vec3;
      const to = along.map((a, k) => image[a].map((v) => sign[k] * v) as Vec3);
      if (Math.sign(dot(cross(to[0], to[1]), to[2])) !== turn) continue;
      const fits = axes.reduce((sum, a, k) => sum + dot(a, to[k]), 0);
      if (fits > most + 1e-9) [best, most] = [{ along, sign }, fits];
    }
  }
  return best!;
}

/** The box turned the least that sets it along the image's own axes. */
export function straighten(box: Box, image: PlacedLevel): Box {
  const own = [0, 1, 2].map((k) => unit(column(image.voxelToShown, k)));
  const { along, sign } = nearest(box.axes, own);
  return { ...box, axes: along.map((a, k) => own[a].map((v) => sign[k] * v + 0) as Vec3) as Box["axes"] };
}

/** Whether a box lies along the image's own axes. */
export const isStraight = (box: Box, image: PlacedLevel): boolean => straighten(box, image).axes.every((a, k) => dot(a, box.axes[k]) > 1 - 1e-9);

/** An odd number of slices, so that there is a middle one, in the plane the box was lined up with. */
const odd = (n: number) => 2 * Math.max(0, Math.round((n - 1) / 2)) + 1;

/**
 * The grid a box is saved on, from a level.  Tilted: cubic voxels as fine as
 * the level's finest edge, laid out from the box's middle.  Upright: the
 * level's own voxels that best fill the box, which lies along them.  With
 * `slice`, one slice: the middle one.
 */
export function gridFor(box: Box, level: PlacedLevel, values: Values, slice: boolean): SaveGrid {
  const fromShown = invert4(level.voxelToShown);
  const edges = edgesOf(level.voxelToShown);
  if (values === "upright") {
    const own = [0, 1, 2].map((k) => unit(column(level.voxelToShown, k)));
    const { along, sign } = nearest(box.axes, own);
    const middle = apply4(fromShown, box.centre);
    const size = along.map((a, k) => (k === 2 ? (slice ? 1 : odd(box.size[2] / edges[a])) : Math.max(1, Math.round(box.size[k] / edges[a])))) as Vec3;
    const first: Vec3 = [0, 0, 0];
    along.forEach((a, k) => (first[a] = Math.round(middle[a] - (sign[k] * (size[k] - 1)) / 2)));
    const toVoxel = matrix(along.map((a, k) => [0, 1, 2].map((r) => (r === a ? sign[k] : 0)) as Vec3), first);
    return { size, toVoxel, voxelToShown: multiply4(level.voxelToShown, toVoxel) };
  }
  const step = Math.min(...edges);
  const size = box.size.map((mm, k) => (k === 2 ? (slice ? 1 : odd(mm / step)) : Math.max(1, Math.round(mm / step)))) as Vec3;
  const origin = box.axes.reduce((at, a, k) => plus(at, a, (-step * (size[k] - 1)) / 2), box.centre);
  const voxelToShown = matrix(box.axes.map((a) => a.map((v) => step * v) as Vec3), origin);
  return { size, voxelToShown, toVoxel: multiply4(fromShown, voxelToShown) };
}

/** The share (0 to 1) of a grid outside the level, from points spread through it. */
export function shareOutside(grid: SaveGrid, level: PlacedLevel, across = 24): number {
  const at = grid.size.map((n) => {
    const m = Math.min(n, across);
    return Array.from({ length: m }, (_, i) => ((i + 0.5) * n) / m - 0.5);
  });
  let outside = 0;
  for (const z of at[2]) for (const y of at[1]) for (const x of at[0]) if (apply4(grid.toVoxel, [x, y, z]).some((p, k) => p < -0.5 || p > level.size[k] - 0.5)) ++outside;
  return outside / (at[0].length * at[1].length * at[2].length);
}
