/**
 * A warp file as an OME-Zarr transformation: a group holding the way from the
 * image that moves to the one that stays (OME-Zarr 0.6's coordinate
 * transformations) and, in `field/`, its displacements with coarser levels.
 * Neuroglancer bends images, labels, meshes, skeletons and annotations with it
 * as they are viewed (a data source's "transformSource").
 *
 * A warp says where each place of the image that stays comes from, so the way
 * the transformation is named by is the inverse of what is stored.
 */
import { type Mat4 } from "../../core/mat4.js";
import { readWarpBlob, type Vec3, type WarpField } from "../warp_field.js";
import { jsonBytes, type VirtualStore } from "./store.js";

/** The transformation's two spaces. */
export const MOVING = "moving";
export const FIXED = "fixed";

const CHUNK = 32;
/** Levels stop when the longest side is this many samples. */
const COARSEST = 16;

interface Level {
  size: Vec3;
  spacing: Vec3;
  /** Along x, then y, then z. */
  values: Float32Array;
  /** How far this level, read between its samples, is from the finest one's: at most, and for 99 in 100 (mm). */
  error: { max: number; p99: number };
}

/** Every second sample each way; an axis that is short already is kept. */
function halved(level: Level): Level {
  const step = level.size.map((n) => (n > 4 ? 2 : 1));
  const size = level.size.map((n, k) => Math.ceil(n / step[k])) as Vec3;
  const n = size[0] * size[1] * size[2];
  const from = level.size[0] * level.size[1] * level.size[2];
  const values = new Float32Array(3 * n);
  for (let c = 0, o = 0; c < 3; ++c)
    for (let k = 0; k < size[2]; ++k)
      for (let j = 0; j < size[1]; ++j) for (let i = 0; i < size[0]; ++i, ++o) values[o] = level.values[c * from + i * step[0] + level.size[0] * (j * step[1] + level.size[1] * k * step[2])];
  return { size, spacing: level.spacing.map((s, k) => s * step[k]) as Vec3, values, error: { max: 0, p99: 0 } };
}

/** How far a coarse level is from the finest at the finest's samples. */
function errorOf(fine: Level, coarse: Level): Level["error"] {
  const [nx, ny, nz] = fine.size;
  const n = nx * ny * nz;
  const [cx, cy, cz] = coarse.size;
  const m = cx * cy * cz;
  const along = fine.size.map((count, k) =>
    Array.from({ length: count }, (_, i) => {
      const at = Math.min((i * fine.spacing[k]) / coarse.spacing[k], coarse.size[k] - 1);
      const base = Math.max(0, Math.min(Math.floor(at), coarse.size[k] - 2));
      return [base, at - base] as const;
    }),
  );
  // Every sample: the way back is looked for as far off as the largest of these says.
  const errors = new Float32Array(n);
  let at = 0;
  for (let k = 0; k < nz; ++k) {
    const [k0, fz] = along[2][k];
    for (let j = 0; j < ny; ++j) {
      const [j0, fy] = along[1][j];
      for (let i = 0; i < nx; ++i) {
        const [i0, fx] = along[0][i];
        let sum = 0;
        for (let c = 0; c < 3; ++c) {
          const v = c * m + i0 + cx * (j0 + cy * k0);
          const row = (o: number) => coarse.values[o] * (1 - fx) + (fx > 0 ? coarse.values[o + 1] * fx : 0);
          const plane = (o: number) => row(o) * (1 - fy) + (fy > 0 ? row(o + cx) * fy : 0);
          const d = plane(v) * (1 - fz) + (fz > 0 ? plane(v + cx * cy) * fz : 0) - fine.values[c * n + i + nx * (j + ny * k)];
          sum += d * d;
        }
        errors[at++] = Math.sqrt(sum);
      }
    }
  }
  errors.sort();
  return { max: errors[errors.length - 1], p99: errors[Math.floor(0.99 * (errors.length - 1))] };
}

/** A map of x, y, z written for axes z, y, x: three rows of four. */
const zyx = (m: Mat4): number[][] => [2, 1, 0].map((r) => [...[2, 1, 0].map((c) => m[4 * r + c]), m[4 * r + 3]]);

const axes = [2, 1, 0].map((k) => ({ name: "xyz"[k], type: "space", unit: "millimeter" }));

export class WarpStore implements VirtualStore {
  private readonly levels: Level[];

  constructor(
    private readonly field: WarpField,
    readonly name: string,
  ) {
    const finest: Level = { size: field.size, spacing: field.spacing, values: field.displacements, error: { max: 0, p99: 0 } };
    this.levels = [finest];
    for (let level = finest; Math.max(...level.size) > COARSEST; ) {
      level = halved(level);
      level.error = errorOf(finest, level);
      this.levels.push(level);
    }
  }

  static async open(file: Blob, name: string): Promise<WarpStore> {
    return new WarpStore(await readWarpBlob(file), name);
  }

  private group(): object {
    const stored = {
      type: "sequence",
      transformations: [
        { type: "affine", affine: zyx(this.field.toGrid) },
        { type: "displacements", path: "field", interpolation: "linear" },
        { type: "affine", affine: zyx(this.field.fromGrid) },
      ],
    };
    return {
      zarr_format: 3,
      node_type: "group",
      attributes: {
        ome: {
          version: "0.6",
          scene: {
            coordinateSystems: [MOVING, FIXED].map((name) => ({ name, axes })),
            coordinateTransformations: [{ type: "inverseOf", transformation: stored, name: `${MOVING} -> ${FIXED}`, input: { name: MOVING }, output: { name: FIXED } }],
          },
        },
      },
    };
  }

  private fieldGroup(): object {
    const system = "grid";
    return {
      zarr_format: 3,
      node_type: "group",
      attributes: {
        ome: {
          version: "0.6",
          multiscales: [
            {
              name: this.name,
              coordinateSystems: [{ name: system, axes: [{ name: "d", type: "displacement", discrete: true }, ...axes] }],
              datasets: this.levels.map((l, i) => ({
                path: String(i),
                coordinateTransformations: [{ type: "scale", scale: [1, l.spacing[2], l.spacing[1], l.spacing[0]], input: { path: String(i) }, output: { name: system } }],
              })),
            },
          ],
        },
        warpsz: { levels: this.levels.map((l, i) => ({ path: String(i), interpolation_error: l.error })) },
      },
    };
  }

  private array(l: Level): object {
    return {
      zarr_format: 3,
      node_type: "array",
      shape: [3, l.size[2], l.size[1], l.size[0]],
      data_type: "float32",
      chunk_grid: { name: "regular", configuration: { chunk_shape: [3, CHUNK, CHUNK, CHUNK] } },
      chunk_key_encoding: { name: "default", configuration: { separator: "/" } },
      fill_value: 0,
      codecs: [{ name: "bytes", configuration: { endian: "little" } }],
      dimension_names: ["d", "z", "y", "x"],
      attributes: {},
    };
  }

  private chunk(l: Level, [cz, cy, cx]: number[]): Uint8Array | undefined {
    const [nx, ny, nz] = l.size;
    const at = [cx * CHUNK, cy * CHUNK, cz * CHUNK];
    if (at.some((a, k) => !(a >= 0 && a < l.size[k]))) return undefined;
    const out = new Float32Array(3 * CHUNK ** 3);
    const n = nx * ny * nz;
    const wide = Math.min(CHUNK, nx - at[0]);
    // The components stand in the axes' order: z, y, x.
    for (let c = 0; c < 3; ++c) {
      for (let k = 0; k < Math.min(CHUNK, nz - at[2]); ++k) {
        for (let j = 0; j < Math.min(CHUNK, ny - at[1]); ++j) {
          const from = (2 - c) * n + at[0] + nx * (at[1] + j + ny * (at[2] + k));
          out.set(l.values.subarray(from, from + wide), CHUNK * (j + CHUNK * (k + CHUNK * c)));
        }
      }
    }
    return new Uint8Array(out.buffer);
  }

  get(key: string): Promise<Uint8Array | undefined> {
    const answer = (): Uint8Array | undefined => {
      if (key === "zarr.json") return jsonBytes(this.group());
      if (key === "field/zarr.json") return jsonBytes(this.fieldGroup());
      const m = /^field\/(\d+)\/(?:zarr\.json|c\/0\/(\d+)\/(\d+)\/(\d+))$/.exec(key);
      const level = m === null ? undefined : this.levels[Number(m[1])];
      if (level === undefined) return undefined;
      return m![2] === undefined ? jsonBytes(this.array(level)) : this.chunk(level, m!.slice(2).map(Number));
    };
    return Promise.resolve(answer());
  }
}
