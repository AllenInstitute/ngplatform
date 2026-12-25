/**
 * Where a part of a SpatialData set lies: the transform its metadata gives
 * from its own axes to a space all parts share ("global"), as one matrix.
 */

/** Rows: x, y, z as they come out; each from x, y, z as they go in, then what is added. */
export type Placement = number[][];

type Row = Map<string, number>;
const AXES = ["x", "y", "z"];

const axesNamed = (space: any): string[] | undefined => (Array.isArray(space?.axes) ? space.axes.map((a: any) => String(typeof a === "string" ? a : a?.name)) : undefined);

/** One transform as rows: each axis that comes out, from those that go in ("1": what is added). */
function rowsOf(t: any, given: string[]): Map<string, Row> {
  const input = axesNamed(t?.input) ?? given;
  const output = axesNamed(t?.output) ?? input;
  const each = (value: (i: number) => [string, number][]) => new Map(output.map((name, i) => [name, new Map(value(i))]));
  const from = (i: number) => (input.includes(output[i]) ? input.indexOf(output[i]) : i);
  switch (t?.type) {
    case "identity":
      return each((i) => [[output[i], 1]]);
    case "scale":
      return each((i) => [[output[i], Number(t.scale[from(i)])]]);
    case "translation":
      return each((i) => [[output[i], 1], ["1", Number(t.translation[from(i)])]]);
    case "affine":
      return each((i) => [...input.map((name, k): [string, number] => [name, Number(t.affine[i][k])]), ["1", Number(t.affine[i][input.length])]]);
    case "mapAxis":
      // The axis each one that comes out was: by name, or by place.
      return each((i) => [[Array.isArray(t.mapAxis) ? input[t.mapAxis[i]] : String(t.mapAxis?.[output[i]] ?? output[i]), 1]]);
    case "sequence": {
      let all: Map<string, Row> | undefined;
      let axes = input;
      for (const part of t.transformations ?? []) {
        const next = rowsOf(part, axes);
        all = all === undefined ? next : after(all, next);
        axes = [...next.keys()];
      }
      return all ?? each((i) => [[output[i], 1]]);
    }
    default:
      throw new Error(`a transform of a kind that is not read (${String(t?.type)})`);
  }
}

/** `second` applied to what `first` gives; an axis `second` does not name is left as it is. */
function after(first: Map<string, Row>, second: Map<string, Row>): Map<string, Row> {
  const out = new Map(first);
  for (const [name, row] of second) {
    const sum: Row = new Map();
    for (const [axis, by] of row) {
      const source: Row = axis === "1" ? new Map([["1", 1]]) : (first.get(axis) ?? new Map([[axis, 1]]));
      for (const [a, v] of source) sum.set(a, (sum.get(a) ?? 0) + by * v);
    }
    out.set(name, sum);
  }
  return out;
}

/** The placement in "global" (or the first space given) from an element's `coordinateTransformations`. */
export function placementOf(transformations: unknown): Placement {
  const list = Array.isArray(transformations) ? transformations : [];
  const nameOf = (t: any) => (typeof t?.output === "string" ? t.output : t?.output?.name);
  const chosen = list.find((t) => nameOf(t) === "global") ?? list[0];
  const rows = chosen === undefined ? new Map<string, Row>() : rowsOf(chosen, AXES);
  return AXES.map((name) => {
    const row = rows.get(name);
    return [...AXES.map((a) => (row === undefined ? Number(a === name) : (row.get(a) ?? 0))), row?.get("1") ?? 0];
  });
}

export const isIdentity = (p: Placement) => p.every((row, i) => row.every((v, k) => v === Number(i === k)));

/** Places (x y z after x y z) moved, in place. */
export function place(positions: Float64Array, p: Placement): void {
  if (isIdentity(p)) return;
  for (let i = 0; i + 2 < positions.length; i += 3) {
    const [x, y, z] = [positions[i], positions[i + 1], positions[i + 2]];
    for (let k = 0; k < 3; ++k) positions[i + k] = p[k][0] * x + p[k][1] * y + p[k][2] * z + p[k][3];
  }
}

/**
 * An image's metadata as Neuroglancer reads it: a version it knows (0.6,
 * whose turned images it also frames as turned; Zarr 2 has only 0.4, framed
 * upright), and its placement as one matrix over the image's own axes.  SpatialData's
 * places count from a pixel's corner and OME-Zarr's from its centre, so half
 * a pixel is added first.
 */
export function imageMetadata(attributes: Record<string, any>): Record<string, any> {
  const own = attributes.ome ?? attributes;
  if (!Array.isArray(own.multiscales)) return attributes;
  const multiscales = own.multiscales.map((m: any) => {
    const names: string[] = (m.axes ?? []).map((a: any) => String(typeof a === "string" ? a : a.name));
    const p = placementOf(m.coordinateTransformations);
    const scale: number[] = (m.datasets?.[0]?.coordinateTransformations ?? []).find((t: any) => t.type === "scale")?.scale ?? names.map(() => 1);
    const matrix = names.map((out) => {
      const row = AXES.indexOf(out);
      if (row < 0) return [...names.map((n) => Number(n === out)), 0];
      let added = p[row][3];
      const by = names.map((n, k) => {
        const v = AXES.includes(n) ? p[row][AXES.indexOf(n)] : 0;
        added += v * 0.5 * (AXES.includes(n) ? Number(scale[k]) : 0);
        return v;
      });
      return [...by, added];
    });
    return { ...m, version: attributes.ome === undefined ? "0.4" : undefined, coordinateTransformations: [{ type: "affine", affine: matrix }] };
  });
  // Channels without names are numbered, where Neuroglancer reads only text.
  const omero = Array.isArray(own.omero?.channels) ? { omero: { ...own.omero, channels: own.omero.channels.map((c: any) => (typeof c?.label === "number" ? { ...c, label: String(c.label) } : c)) } } : {};
  return attributes.ome === undefined ? { ...attributes, multiscales, ...omero } : { ...attributes, ome: { ...own, version: "0.6", multiscales, ...omero } };
}
