/**
 * Writing geometry to files: tractograms as TrackVis .trk, TRX and MRtrix .tck,
 * meshes as OBJ, binary STL and binary PLY, points as CSV.  Coordinates are
 * RAS millimetres, as the platform's readers give them.  A mesh says so as 3D
 * Slicer does (`SPACE=RAS`), which takes one that does not for LPS.
 */
import { zipStore } from "../../core/zip.js";
import type { MeshData } from "../vectors/mesh_files.js";

export interface Curves {
  /** x y z per point, RAS mm, every streamline's in turn. */
  positions: Float32Array;
  /** Streamline i's points are [offsets[i], offsets[i + 1]). */
  offsets: Uint32Array;
  /** Values at each point and of each streamline, side by side, with their names (a .tck has no place for them). */
  scalarNames?: string[];
  scalars?: Float32Array;
  propertyNames?: string[];
  properties?: Float32Array;
}

/** The 1 mm RAS grid that covers the points: where its first voxel is, and how many there are. */
function gridOver(positions: Float32Array): { origin: number[]; dims: number[] } {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let k = 0; k < 3; ++k) {
      lo[k] = Math.min(lo[k], positions[i + k]);
      hi[k] = Math.max(hi[k], positions[i + k]);
    }
  }
  const origin = lo.map((v) => (Number.isFinite(v) ? Math.floor(v) : 0));
  return { origin, dims: hi.map((v, k) => (Number.isFinite(v) ? Math.min(32767, Math.max(1, Math.ceil(v - origin[k]) + 1)) : 1)) };
}

/** A .trk names at most this many values of each kind, in 20 bytes each. */
const TRK_VALUES = 10;

const ascii = (view: DataView, at: number, text: string) => {
  for (let i = 0; i < text.length; ++i) view.setUint8(at + i, text.charCodeAt(i));
};

/**
 * A TrackVis v2 .trk on a 1 mm RAS grid covering the points.  TrackVis keeps
 * points in "voxmm" from the grid's corner; with 1 mm voxels and voxel to
 * RAS a translation to the grid's origin, nibabel's reading (RAS = voxel to
 * RAS · (voxmm / voxel size - 0.5)) gives the points back.
 */
export function trkFile(curves: Curves): Uint8Array {
  const { positions, offsets } = curves;
  const n = offsets.length - 1;
  const { origin, dims } = gridOver(positions);
  const points = positions.length / 3;
  const { scalarNames = [], scalars = [], propertyNames = [], properties = [] } = curves;
  const [allScalars, allProperties] = [scalarNames.length, propertyNames.length];
  const [ns, np] = [Math.min(TRK_VALUES, allScalars), Math.min(TRK_VALUES, allProperties)];
  const out = new Uint8Array(1000 + 4 * n * (1 + np) + 4 * points * (3 + ns));
  const view = new DataView(out.buffer);
  ascii(view, 0, "TRACK");
  dims.forEach((d, k) => view.setInt16(6 + 2 * k, d, true));
  for (let k = 0; k < 3; ++k) view.setFloat32(12 + 4 * k, 1, true);
  const name = (text: string) => text.replace(/[^\x20-\x7e]+/g, "_").slice(0, 19);
  view.setInt16(36, ns, true);
  scalarNames.slice(0, ns).forEach((t, i) => ascii(view, 38 + 20 * i, name(t)));
  view.setInt16(238, np, true);
  propertyNames.slice(0, np).forEach((t, i) => ascii(view, 240 + 20 * i, name(t)));
  // vox_to_ras: the grid's origin.
  const voxToRas = [1, 0, 0, origin[0], 0, 1, 0, origin[1], 0, 0, 1, origin[2], 0, 0, 0, 1];
  voxToRas.forEach((v, i) => view.setFloat32(440 + 4 * i, v, true));
  ascii(view, 948, "RAS");
  view.setInt32(988, n, true);
  view.setInt32(992, 2, true);
  view.setInt32(996, 1000, true);
  let at = 1000;
  for (let s = 0; s < n; ++s) {
    const first = offsets[s];
    const last = offsets[s + 1];
    view.setInt32(at, last - first, true);
    at += 4;
    for (let p = first; p < last; ++p) {
      for (let k = 0; k < 3; ++k) view.setFloat32(at + 4 * k, positions[3 * p + k] - origin[k] + 0.5, true);
      at += 12;
      for (let c = 0; c < ns; ++c, at += 4) view.setFloat32(at, scalars[allScalars * p + c], true);
    }
    for (let c = 0; c < np; ++c, at += 4) view.setFloat32(at, properties[allProperties * s + c], true);
  }
  return out;
}

/**
 * A TRX (https://github.com/tee-ar-ex/trx-spec): a zip of arrays, stored as
 * they are so that it can be read in place: the points as they were read
 * (RAS mm, float32), where each streamline starts and the last ends, and
 * the values under their names.
 */
export async function trxFile(curves: Curves): Promise<Uint8Array> {
  const { positions, offsets, scalarNames = [], scalars = [], propertyNames = [], properties = [] } = curves;
  const { origin, dims } = gridOver(positions);
  const header = {
    DIMENSIONS: dims,
    VOXEL_TO_RASMM: [[1, 0, 0, origin[0]], [0, 1, 0, origin[1]], [0, 0, 1, origin[2]], [0, 0, 0, 1]],
    NB_VERTICES: positions.length / 3,
    NB_STREAMLINES: offsets.length - 1,
  };
  const raw = (a: Float32Array | Uint32Array) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  const files = [
    { name: "header.json", data: new TextEncoder().encode(JSON.stringify(header)) },
    { name: "positions.3.float32", data: raw(positions) },
    { name: "offsets.uint32", data: raw(offsets) },
  ];
  const add = (folder: string, names: string[], values: ArrayLike<number>) => {
    const used = new Set<string>();
    names.forEach((n, c) => {
      // (A file's name: the dots in it part name, columns and type.)
      const base = n.replace(/[^\w-]+/g, "_") || "value";
      let own = base;
      for (let i = 2; used.has(own); ++i) own = `${base}_${i}`;
      used.add(own);
      files.push({ name: `${folder}/${own}.float32`, data: raw(Float32Array.from({ length: values.length / names.length }, (_, i) => values[i * names.length + c])) });
    });
  };
  add("dpv", scalarNames, scalars);
  add("dps", propertyNames, properties);
  return new Uint8Array(await new Blob(zipStore(files, undefined, "too large for a .trx written here (over 4 GB)")).arrayBuffer());
}

/** An MRtrix .tck: a text header, then each streamline's points (float32, RAS mm), NaNs between, infinities at the end. */
export function tckFile(curves: Curves): Uint8Array {
  const { positions, offsets } = curves;
  const n = offsets.length - 1;
  const points = positions.length / 3;
  const head = (offset: number) => `mrtrix tracks\ndatatype: Float32LE\ncount: ${n}\nfile: . ${offset}\nEND\n`;
  let offset = head(0).length;
  while (head(offset).length > offset) offset = head(offset).length;
  const header = head(offset).padEnd(offset, "\n");
  const out = new Uint8Array(offset + 12 * (points + n + 1));
  const view = new DataView(out.buffer);
  ascii(view, 0, header);
  let at = offset;
  const triple = (x: number, y: number, z: number) => {
    view.setFloat32(at, x, true);
    view.setFloat32(at + 4, y, true);
    view.setFloat32(at + 8, z, true);
    at += 12;
  };
  for (let s = 0; s < n; ++s) {
    for (let p = offsets[s]; p < offsets[s + 1]; ++p) triple(positions[3 * p], positions[3 * p + 1], positions[3 * p + 2]);
    triple(NaN, NaN, NaN);
  }
  triple(Infinity, Infinity, Infinity);
  return out;
}

/** Wavefront OBJ: vertices, then each object's faces under its name (1-based indices). */
export function objFile(mesh: MeshData): Uint8Array {
  const lines = ["# SPACE=RAS"];
  const p = mesh.positions;
  for (let i = 0; i < p.length; i += 3) lines.push(`v ${p[i]} ${p[i + 1]} ${p[i + 2]}`);
  for (let o = 0; o < mesh.objects.length; ++o) {
    if (mesh.objects.length > 1) lines.push(`o ${mesh.objects[o]}`);
    const t = mesh.triangles;
    for (let f = 0; f < t.length / 3; ++f) if (mesh.triangleObject[f] === o) lines.push(`f ${t[3 * f] + 1} ${t[3 * f + 1] + 1} ${t[3 * f + 2] + 1}`);
  }
  return new TextEncoder().encode(lines.join("\n") + "\n");
}

/** Binary STL: each triangle with its normal. */
export function stlFile(mesh: MeshData): Uint8Array {
  const t = mesh.triangles;
  const p = mesh.positions;
  const n = t.length / 3;
  const out = new Uint8Array(84 + 50 * n);
  const view = new DataView(out.buffer);
  ascii(view, 0, "binary STL written by ngplatform, SPACE=RAS");
  view.setUint32(80, n, true);
  for (let f = 0, at = 84; f < n; ++f, at += 50) {
    const v = [0, 1, 2].map((c) => [p[3 * t[3 * f + c]], p[3 * t[3 * f + c] + 1], p[3 * t[3 * f + c] + 2]]);
    const a = [0, 1, 2].map((k) => v[1][k] - v[0][k]);
    const b = [0, 1, 2].map((k) => v[2][k] - v[0][k]);
    const normal = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const length = Math.hypot(...normal) || 1;
    normal.forEach((x, k) => view.setFloat32(at + 4 * k, x / length, true));
    v.forEach((vertex, c) => vertex.forEach((x, k) => view.setFloat32(at + 12 + 12 * c + 4 * k, x, true)));
  }
  return out;
}

/** Binary little-endian PLY: float vertices, faces as lists of three int indices. */
export function plyFile(mesh: MeshData): Uint8Array {
  const vertices = mesh.positions.length / 3;
  const faces = mesh.triangles.length / 3;
  const header = `ply\nformat binary_little_endian 1.0\ncomment written by ngplatform\ncomment SPACE=RAS\nelement vertex ${vertices}\nproperty float x\nproperty float y\nproperty float z\nelement face ${faces}\nproperty list uchar int vertex_indices\nend_header\n`;
  const out = new Uint8Array(header.length + 12 * vertices + 13 * faces);
  const view = new DataView(out.buffer);
  ascii(view, 0, header);
  let at = header.length;
  for (let i = 0; i < mesh.positions.length; ++i, at += 4) view.setFloat32(at, mesh.positions[i], true);
  for (let f = 0; f < faces; ++f) {
    view.setUint8(at++, 3);
    for (let c = 0; c < 3; ++c, at += 4) view.setInt32(at, mesh.triangles[3 * f + c], true);
  }
  return out;
}

/** A GraphML graph: each node's x, y, z and other values, and the edges (undirected). */
export function graphmlFile(positions: ArrayLike<number>, edges: ArrayLike<number>, columns: { name: string; values: ArrayLike<number> }[] = []): Uint8Array {
  const names = ["x", "y", "z", ...columns.map((c) => c.name)];
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<graphml xmlns="http://graphml.graphdrawing.org/xmlns">',
    ...names.map((n, i) => `  <key id="d${i}" for="node" attr.name="${n}" attr.type="double"/>`),
    '  <graph edgedefault="undirected">',
  ];
  for (let i = 0; i < positions.length / 3; ++i) {
    const values = [positions[3 * i], positions[3 * i + 1], positions[3 * i + 2], ...columns.map((c) => c.values[i])];
    lines.push(`    <node id="n${i}">${values.map((v, k) => `<data key="d${k}">${v}</data>`).join("")}</node>`);
  }
  for (let e = 0; e < edges.length; e += 2) lines.push(`    <edge source="n${edges[e]}" target="n${edges[e + 1]}"/>`);
  lines.push("  </graph>", "</graphml>");
  return new TextEncoder().encode(lines.join("\n") + "\n");
}

/** A CSV of points: x, y, z and any other columns. */
export function csvFile(positions: ArrayLike<number>, columns: { name: string; values: ArrayLike<number>; names?: string[] }[] = []): Uint8Array {
  const field = (t: string) => (/[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t);
  // A name is made fit for CSV once, however many rows have it; a value that is not there is an empty field.
  const texts = columns.map((c) => c.names?.map(field));
  const value = (k: number, i: number) => {
    const v = columns[k].values[i];
    return texts[k] !== undefined ? (texts[k][v] ?? "") : v !== v ? "" : v;
  };
  const lines = [["x", "y", "z", ...columns.map((c) => c.name)].join(",")];
  for (let i = 0; i < positions.length / 3; ++i) lines.push([positions[3 * i], positions[3 * i + 1], positions[3 * i + 2], ...columns.map((_c, k) => value(k, i))].join(","));
  return new TextEncoder().encode(lines.join("\n") + "\n");
}
