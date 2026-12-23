/**
 * Boxes of voxels read from an image as the platform's engine serves it
 * (OME-Zarr 0.5 under <app>/virtual/ngp/, whatever the image's own format):
 * the image as it is (a pipeline with no steps, which needs no Python), or
 * a filtered layer itself.
 */
import type { Block, Box, Three } from "./preview.js";

export interface Level {
  path: string;
  shape: Three;
  chunk: Three;
  /** A voxel's size along each axis, in the image's unit. */
  scale: Three;
}

export interface Opened {
  axes: string[];
  levels: Level[];
}

const TYPES: Record<string, (b: ArrayBuffer) => ArrayLike<number> | BigInt64Array | BigUint64Array> = {
  uint8: (b) => new Uint8Array(b),
  int8: (b) => new Int8Array(b),
  uint16: (b) => new Uint16Array(b),
  int16: (b) => new Int16Array(b),
  uint32: (b) => new Uint32Array(b),
  int32: (b) => new Int32Array(b),
  uint64: (b) => new BigUint64Array(b),
  int64: (b) => new BigInt64Array(b),
  float32: (b) => new Float32Array(b),
  float64: (b) => new Float64Array(b),
};

async function get(url: string, signal?: AbortSignal): Promise<Response> {
  const r = await fetch(url, { signal });
  if (r.ok) return r;
  const said = (await r.text().catch(() => "")).trim();
  throw new Error(said && said.length < 300 ? said : `it answered ${r.status}`);
}

export class Region {
  private readonly types: string[] = [];
  private constructor(
    private readonly url: string,
    readonly opened: Opened,
    types: string[],
  ) {
    this.types = types;
  }

  static async open(url: string, signal?: AbortSignal): Promise<Region> {
    const base = url.replace(/\/*$/, "/");
    const group = (await (await get(`${base}zarr.json`, signal)).json()) as {
      attributes?: { ome?: { multiscales?: { axes?: { name: string }[]; coordinateSystems?: { axes: { name: string }[] }[]; datasets: { path: string; coordinateTransformations?: { type: string; scale?: number[] }[] }[] }[] } };
    };
    const ms = group.attributes?.ome?.multiscales?.[0];
    if (ms === undefined) throw new Error("it is not an image the engine serves");
    const arrays = await Promise.all(ms.datasets.map(async (d) => (await (await get(`${base}${d.path}/zarr.json`, signal)).json()) as { shape: number[]; data_type: string; chunk_grid: { configuration: { chunk_shape: number[] } }; dimension_names?: string[] }));
    const levels = ms.datasets.map((d, i): Level => {
      const { shape, chunk_grid } = arrays[i];
      if (shape.length !== 3) throw new Error(`it has ${shape.length} axes`);
      const scale = d.coordinateTransformations?.find((t) => t.type === "scale")?.scale ?? firstShape(arrays).map((n, a) => n / shape[a]);
      return { path: d.path, shape: shape as Three, chunk: chunk_grid.configuration.chunk_shape as Three, scale: scale as Three };
    });
    const axes = arrays[0].dimension_names ?? (ms.axes ?? ms.coordinateSystems?.[0]?.axes ?? []).map((a) => a.name);
    return new Region(base, { axes, levels }, arrays.map((a) => a.data_type));
  }

  /**
   * The voxels of `box` grown by `margin` on each side, as float32 (as the
   * filters take them); beyond the image's edge, its edge again (as the
   * engine pads a chunk).
   */
  async read(level: number, box: Box, margin: number, signal?: AbortSignal): Promise<Block> {
    const { path, shape: full, chunk } = this.opened.levels[level];
    const typed = TYPES[this.types[level]];
    if (typed === undefined) throw new Error(`values of type ${this.types[level]} are not read`);
    const lo = box.lo.map((v) => v - margin) as Three;
    const shape = box.hi.map((v, a) => v + margin - lo[a]) as Three;
    const from = lo.map((v) => Math.max(0, v));
    const to = lo.map((v, a) => Math.min(full[a], v + shape[a]));
    const data = new Float32Array(shape[0] * shape[1] * shape[2]);
    const reads: Promise<void>[] = [];
    const [c0, c1, c2] = chunk;
    for (let z = Math.floor(from[0] / c0); z * c0 < to[0]; z++)
      for (let y = Math.floor(from[1] / c1); y * c1 < to[1]; y++)
        for (let x = Math.floor(from[2] / c2); x * c2 < to[2]; x++)
          reads.push(
            get(`${this.url}${path}/c/${z}/${y}/${x}`, signal)
              .then((r) => r.arrayBuffer())
              .then((bytes) => {
                const v = typed(bytes);
                const [i1, j1, k1] = [Math.min(to[0], (z + 1) * c0), Math.min(to[1], (y + 1) * c1), Math.min(to[2], (x + 1) * c2)];
                for (let i = Math.max(from[0], z * c0); i < i1; i++)
                  for (let j = Math.max(from[1], y * c1); j < j1; j++) {
                    let p = ((i - z * c0) * c1 + (j - y * c1)) * c2 + Math.max(from[2], x * c2) - x * c2;
                    let q = ((i - lo[0]) * shape[1] + (j - lo[1])) * shape[2] + Math.max(from[2], x * c2) - lo[2];
                    for (let k = Math.max(from[2], x * c2); k < k1; k++) data[q++] = Number(v[p++]);
                  }
              }),
          );
    await Promise.all(reads);
    extend({ data, shape }, from.map((v, a) => v - lo[a]) as Three, to.map((v, a) => v - lo[a]) as Three);
    return { data, shape };
  }
}

const firstShape = (arrays: { shape: number[] }[]) => arrays[0].shape;

/** Fills what of a block lies outside [from, to) with the nearest voxel inside. */
export function extend({ data, shape }: Block, from: Three, to: Three): void {
  if (from.every((v) => v === 0) && to.every((v, a) => v === shape[a])) return;
  const near = (v: number, a: number) => Math.min(to[a] - 1, Math.max(from[a], v));
  let q = 0;
  for (let i = 0; i < shape[0]; i++)
    for (let j = 0; j < shape[1]; j++) {
      const row = (near(i, 0) * shape[1] + near(j, 1)) * shape[2];
      for (let k = 0; k < shape[2]; k++, q++) data[q] = data[row + near(k, 2)];
    }
}
