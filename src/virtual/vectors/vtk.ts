/**
 * VTK's polygonal data: legacy `.vtk` (versions 1 to 5, as text or numbers)
 * and `.vtp` (XML, its arrays as text or base64, in the elements or
 * appended, packed with zlib or not).  Points, lines (streamlines),
 * polygons and strips (meshes), and the values at points and cells.
 * https://docs.vtk.org/en/latest/design_documents/VTKFileFormats.html
 *
 * VTK does not say which way its axes run.  3D Slicer writes `SPACE=LPS`
 * or `SPACE=RAS` in the title, which is followed; others are taken as RAS
 * (as in ./mesh_files.ts).
 */
import type { MeshData } from "./mesh_files.js";
import type { Tract } from "./tracts.js";

export interface VtkArray {
  name: string;
  /** Numbers a point or cell. */
  width: number;
  values: Float32Array | Float64Array;
}

export interface VtkCells {
  /** Cell i's points are connectivity[offsets[i] … offsets[i + 1]). */
  offsets: Float64Array;
  connectivity: Uint32Array;
}

export interface VtkPoly {
  title: string;
  points: Float32Array;
  lines: VtkCells;
  polygons: VtkCells;
  strips: VtkCells;
  vertices: number;
  pointValues: VtkArray[];
  /** In the file's order of cells: vertices, lines, polygons, strips. */
  cellValues: VtkArray[];
}

const NO_CELLS = (): VtkCells => ({ offsets: new Float64Array(1), connectivity: new Uint32Array(0) });

const SIZES: Record<string, [size: number, get: string]> = {
  char: [1, "Int8"], signed_char: [1, "Int8"], unsigned_char: [1, "Uint8"], short: [2, "Int16"], unsigned_short: [2, "Uint16"],
  int: [4, "Int32"], unsigned_int: [4, "Uint32"], long: [8, "BigInt64"], unsigned_long: [8, "BigUint64"], vtktypeint64: [8, "BigInt64"], vtkidtype: [4, "Int32"], float: [4, "Float32"], double: [8, "Float64"],
  int8: [1, "Int8"], uint8: [1, "Uint8"], int16: [2, "Int16"], uint16: [2, "Uint16"], int32: [4, "Int32"], uint32: [4, "Uint32"], int64: [8, "BigInt64"], uint64: [8, "BigUint64"], float32: [4, "Float32"], float64: [8, "Float64"],
};

function numbers(bytes: Uint8Array, at: number, count: number, type: string, little: boolean): Float64Array {
  const known = SIZES[type.toLowerCase()];
  if (known === undefined) throw new Error(`VTK values of type ${type} are not read`);
  const [size, get] = known;
  if (at + count * size > bytes.length) throw new Error("the VTK file ends before its data does: it was not copied whole");
  const view = new DataView(bytes.buffer, bytes.byteOffset + at, count * size);
  const read = (view as unknown as Record<string, (o: number, l: boolean) => number | bigint>)[`get${get}`].bind(view);
  const out = new Float64Array(count);
  for (let i = 0; i < count; ++i) out[i] = Number(read(i * size, little));
  return out;
}

const UNFIT = "the VTK file's lines or faces do not fit its points: it was damaged";

/** The same, once its lines and faces are known to be of points it has. */
function checked(poly: VtkPoly): VtkPoly {
  const points = poly.points.length / 3;
  for (const { offsets, connectivity } of [poly.lines, poly.polygons, poly.strips]) {
    if (!offsets.every((o, i) => o >= (i === 0 ? 0 : offsets[i - 1]) && o <= connectivity.length)) throw new Error(UNFIT);
    if (!connectivity.every((p) => p < points)) throw new Error(UNFIT);
  }
  return poly;
}

/** A legacy file's cells, each its count and then its points, as offsets and connectivity. */
function counted(raw: Float64Array, cells: number): VtkCells {
  const offsets = new Float64Array(cells + 1);
  const connectivity = new Uint32Array(Math.max(0, raw.length - cells));
  for (let c = 0, at = 0, n = 0; c < cells; ++c) {
    const count = raw[at++];
    if (!(Number.isInteger(count) && count >= 0 && at + count <= raw.length)) throw new Error(UNFIT);
    for (let k = 0; k < count; ++k) connectivity[n++] = raw[at++];
    offsets[c + 1] = n;
  }
  return { offsets, connectivity };
}

export function parseLegacyVtk(bytes: Uint8Array): VtkPoly {
  let at = 0;
  const decoder = new TextDecoder("latin1");
  /** The next line that is not blank. */
  const line = (): string | undefined => {
    while (at < bytes.length) {
      let end = bytes.indexOf(10, at);
      if (end === -1) end = bytes.length;
      const text = decoder.decode(bytes.subarray(at, end)).trim();
      at = end + 1;
      if (text !== "") return text;
    }
    return undefined;
  };
  if (!/^# vtk DataFile/i.test(line() ?? "")) throw new Error("not a VTK file");
  // (The title may be blank.)
  let end = bytes.indexOf(10, at);
  const title = decoder.decode(bytes.subarray(at, end)).trim();
  at = end + 1;
  const binary = /^BINARY/i.test(line() ?? "");
  const kind = /^DATASET\s+(\S+)/i.exec(line() ?? "")?.[1].toUpperCase();
  if (kind !== "POLYDATA") throw new Error(`a VTK ${kind?.toLowerCase().replaceAll("_", " ") ?? "file"} is not read here (polygonal data are: lines and surfaces)`);
  const take = (count: number, type: string): Float64Array => {
    if (binary) {
      const values = numbers(bytes, at, count, type, false);
      at += count * SIZES[type.toLowerCase()][0];
      return values;
    }
    const out = new Float64Array(count);
    for (let i = 0; i < count; ++i) {
      while (at < bytes.length && bytes[at] <= 32) ++at;
      end = at;
      while (end < bytes.length && bytes[end] > 32) ++end;
      if (end === at) throw new Error("the VTK file ends before its data does: it was not copied whole");
      out[i] = Number(decoder.decode(bytes.subarray(at, end)));
      at = end;
    }
    return out;
  };
  const out: VtkPoly = { title, points: new Float32Array(0), lines: NO_CELLS(), polygons: NO_CELLS(), strips: NO_CELLS(), vertices: 0, pointValues: [], cellValues: [] };
  let values: VtkArray[] | undefined;
  let count = 0;
  const add = (name: string, width: number, data: Float64Array) => values?.push({ name: decodeURIComponent(name.replace(/%(?![0-9a-f]{2})/gi, "%25")), width, values: data });
  for (let text = line(); text !== undefined; text = line()) {
    const p = text.split(/\s+/);
    const word = p[0].toUpperCase();
    if (word === "POINTS") out.points = Float32Array.from(take(3 * Number(p[1]), p[2]));
    else if (["VERTICES", "LINES", "POLYGONS", "TRIANGLE_STRIPS"].includes(word)) {
      const [n, size] = [Number(p[1]), Number(p[2])];
      const before = at;
      const next = line() ?? "";
      let cells: VtkCells;
      if (/^OFFSETS\s/i.test(next)) {
        // Version 5: the number of offsets, not of cells.
        const offsets = take(n, next.split(/\s+/)[1]);
        const type = (line() ?? "").split(/\s+/)[1];
        cells = { offsets, connectivity: Uint32Array.from(take(size, type)) };
      } else {
        at = before;
        cells = counted(take(size, "int"), n);
      }
      if (word === "VERTICES") out.vertices = cells.offsets.length - 1;
      else out[({ LINES: "lines", POLYGONS: "polygons", TRIANGLE_STRIPS: "strips" } as const)[word as "LINES"]] = cells;
    } else if (word === "POINT_DATA" || word === "CELL_DATA") {
      count = Number(p[1]);
      values = word === "POINT_DATA" ? out.pointValues : out.cellValues;
    } else if (word === "SCALARS") {
      const width = Number(p[3] ?? 1) || 1;
      const before = at;
      if (!/^LOOKUP_TABLE/i.test(line() ?? "")) at = before;
      add(p[1], width, take(count * width, p[2]));
    } else if (word === "COLOR_SCALARS") {
      const width = Number(p[2]);
      add(p[1], width, take(count * width, binary ? "unsigned_char" : "float"));
    } else if (word === "LOOKUP_TABLE") take(4 * Number(p[2]), binary ? "unsigned_char" : "float");
    else if (["VECTORS", "NORMALS"].includes(word)) add(p[1], 3, take(3 * count, p[2]));
    else if (word === "TENSORS") add(p[1], 9, take(9 * count, p[2]));
    else if (word === "TEXTURE_COORDINATES") add(p[1], Number(p[2]), take(Number(p[2]) * count, p[3]));
    else if (word === "FIELD") {
      for (let k = 0; k < Number(p[2]); ++k) {
        const said = (line() ?? "").split(/\s+/);
        // (A line of what an array is about comes between arrays, and ends with a blank one.)
        if (/^METADATA/i.test(said[0])) {
          skipMetadata();
          --k;
          continue;
        }
        const [name, width, tuples, type] = [said[0], Number(said[1]), Number(said[2]), said[3]];
        if (/^string$/i.test(type)) throw new Error("a VTK file with text among its values is not read");
        const data = take(width * tuples, type);
        if (values !== undefined && tuples === count) add(name, width, data);
      }
    } else if (word === "METADATA") skipMetadata();
  }
  return out;

  function skipMetadata() {
    while (at < bytes.length) {
      let stop = bytes.indexOf(10, at);
      if (stop === -1) stop = bytes.length;
      const blank = decoder.decode(bytes.subarray(at, stop)).trim() === "";
      at = stop + 1;
      if (blank) return;
    }
  }
}

async function inflate(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer());
}

function fromBase64(text: string): Uint8Array {
  const raw = atob(text);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; ++i) out[i] = raw.charCodeAt(i);
  return out;
}

export async function parseVtp(bytes: Uint8Array): Promise<VtkPoly> {
  const decoder = new TextDecoder("latin1");
  // The appended data are not text: the elements before them are.
  const head = decoder.decode(bytes);
  const mark = head.search(/<AppendedData\b/);
  const xml = mark === -1 ? head : head.slice(0, mark);
  const attribute = (tag: string, key: string) => new RegExp(`\\b${key}\\s*=\\s*"([^"]*)"`).exec(tag)?.[1];
  const file = /<VTKFile\b[^>]*>/.exec(xml)?.[0];
  if (file === undefined || attribute(file, "type") !== "PolyData") throw new Error(`a VTK file of ${file === undefined ? "an unknown kind" : attribute(file, "type")} is not read here (PolyData are)`);
  const little = attribute(file, "byte_order") !== "BigEndian";
  const wide = attribute(file, "header_type") === "UInt64";
  const compressor = attribute(file, "compressor");
  if (compressor !== undefined && !/ZLib/i.test(compressor)) throw new Error(`a .vtp packed by ${compressor} is not read (zlib is): save it without compression`);
  const word = wide ? 8 : 4;
  const appendedTag = mark === -1 ? "" : /<AppendedData\b[^>]*>/.exec(head.slice(mark))![0];
  const appendedAt = mark === -1 ? 0 : head.indexOf("_", mark + appendedTag.length) + 1;
  const appendedText = attribute(appendedTag, "encoding") === "base64";

  /** An array's bytes from where it starts: its size (or its blocks' sizes), then the bytes. */
  const unpack = async (raw: (from: number, to: number) => Uint8Array, base64: string | undefined): Promise<Uint8Array> => {
    const header = (n: number) => numbers(base64 === undefined ? raw(0, n * word) : fromBase64(base64.slice(0, 4 * Math.ceil((n * word) / 3))), 0, n, wide ? "uint64" : "uint32", little);
    if (compressor === undefined) {
      const [size] = header(1);
      return base64 === undefined ? raw(word, word + size) : fromBase64(base64.slice(0, 4 * Math.ceil((word + size) / 3))).subarray(word, word + size);
    }
    const [blocks] = header(1);
    const sizes = header(3 + blocks);
    const before = (3 + blocks) * word;
    const packed = sizes.subarray(3).reduce((a, b) => a + b, 0);
    // In base64 the sizes and the blocks are coded apart.
    const from = 4 * Math.ceil(before / 3);
    const body = base64 === undefined ? raw(before, before + packed) : fromBase64(base64.slice(from, from + 4 * Math.ceil(packed / 3)));
    const parts: Uint8Array[] = [];
    for (let b = 0, at = 0; b < blocks; at += sizes[3 + b++]) parts.push(await inflate(body.subarray(at, at + sizes[3 + b])));
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    parts.reduce((at, p) => (out.set(p, at), at + p.length), 0);
    return out;
  };
  const array = async (tag: string, body: string): Promise<VtkArray> => {
    const type = attribute(tag, "type") ?? "Float32";
    const format = attribute(tag, "format") ?? "ascii";
    const width = Number(attribute(tag, "NumberOfComponents") ?? 1) || 1;
    const name = attribute(tag, "Name") ?? "";
    const own = body.replace(/<InformationKey[\s\S]*?<\/InformationKey>/g, "");
    let data: Float64Array;
    if (format === "ascii") data = Float64Array.from(own.split(/\s+/).filter(Boolean), Number);
    else {
      const start = appendedAt + Number(attribute(tag, "offset") ?? 0);
      const raw = await unpack((a, b) => bytes.subarray(start + a, start + b), format === "binary" ? own.replace(/\s+/g, "") : appendedText ? head.slice(start) : undefined);
      data = numbers(raw, 0, Math.floor(raw.length / (SIZES[type.toLowerCase()]?.[0] ?? 1)), type, little);
    }
    return { name, width, values: data };
  };
  const arrays = async (piece: string, section: string): Promise<VtkArray[]> => {
    const body = new RegExp(`<${section}\\b[^>]*>([\\s\\S]*?)</${section}>`).exec(piece)?.[1] ?? "";
    const out: VtkArray[] = [];
    for (const m of body.matchAll(/(<DataArray\b[^>]*?)(?:\/>|>([\s\S]*?)<\/DataArray>)/g)) if (attribute(m[1], "type") !== "String") out.push(await array(m[1], m[2] ?? ""));
    return out;
  };
  const cells = async (piece: string, section: string): Promise<VtkCells> => {
    const found = await arrays(piece, section);
    const [ends, connectivity] = ["offsets", "connectivity"].map((n) => found.find((a) => a.name === n)?.values ?? new Float64Array(0));
    // (Each cell's end; the first starts at 0.)
    const offsets = new Float64Array(ends.length + 1);
    offsets.set(ends, 1);
    return { offsets, connectivity: Uint32Array.from(connectivity) };
  };
  const pieces = [...xml.matchAll(/<Piece\b[^>]*>([\s\S]*?)<\/Piece>/g)].map((m) => m[0]);
  if (pieces.length > 1) throw new Error("a .vtp in several pieces is not read: join them with VTK's append filter");
  const piece = pieces[0] ?? "";
  return {
    title: /SPACE=(LPS|RAS)/.exec(xml)?.[0] ?? "",
    points: Float32Array.from((await arrays(piece, "Points"))[0]?.values ?? []),
    lines: await cells(piece, "Lines"),
    polygons: await cells(piece, "Polys"),
    strips: await cells(piece, "Strips"),
    vertices: (await cells(piece, "Verts")).offsets.length - 1,
    pointValues: await arrays(piece, "PointData"),
    cellValues: await arrays(piece, "CellData"),
  };
}

export async function parseVtk(bytes: Uint8Array): Promise<VtkPoly> {
  const start = new TextDecoder("latin1").decode(bytes.subarray(0, 512));
  const poly = /^\s*<(\?xml|VTKFile)/.test(start) ? checked(await parseVtp(bytes)) : checked(parseLegacyVtk(bytes));
  if (/SPACE=LPS/.test(poly.title)) for (let i = 0; i < poly.points.length; ++i) if (i % 3 !== 2) poly.points[i] = -poly.points[i];
  return poly;
}

/** Arrays as names and numbers side by side, one name to a number: `colour` of three as colour_0, colour_1, colour_2. */
function columns(arrays: VtkArray[], pick: ArrayLike<number>): { names: string[]; values: Float32Array } {
  const names = arrays.flatMap((a) => (a.width === 1 ? [a.name] : Array.from({ length: a.width }, (_, k) => `${a.name}_${k}`)));
  const values = new Float32Array(names.length * pick.length);
  let column = 0;
  for (const a of arrays) for (let k = 0; k < a.width; ++k, ++column) for (let i = 0; i < pick.length; ++i) values[i * names.length + column] = a.values[pick[i] * a.width + k];
  return { names, values };
}

/** The lines as streamlines, with the values at their points and theirs. */
export function vtkTract(poly: VtkPoly): Tract {
  const { offsets, connectivity } = poly.lines;
  const points = new Float32Array(3 * connectivity.length);
  for (let i = 0; i < connectivity.length; ++i) for (let k = 0; k < 3; ++k) points[3 * i + k] = poly.points[3 * connectivity[i] + k];
  const n = offsets.length - 1;
  const cells = poly.vertices + n + poly.polygons.offsets.length - 1 + poly.strips.offsets.length - 1;
  const at = columns(poly.pointValues.filter((a) => a.values.length === (a.width * poly.points.length) / 3), connectivity);
  const of = columns(poly.cellValues.filter((a) => a.values.length === a.width * cells), Array.from({ length: n }, (_, i) => poly.vertices + i));
  return { points, offsets, scalarNames: at.names, scalars: at.values, propertyNames: of.names, properties: of.values };
}

/** The polygons (as fans) and strips as triangles, with the single values at their points. */
export function vtkMesh(poly: VtkPoly, name: string): MeshData {
  const triangles: number[] = [];
  const { polygons, strips } = poly;
  for (let c = 0; c + 1 < polygons.offsets.length; ++c) {
    const first = polygons.offsets[c];
    for (let i = first + 1; i + 1 < polygons.offsets[c + 1]; ++i) triangles.push(polygons.connectivity[first], polygons.connectivity[i], polygons.connectivity[i + 1]);
  }
  for (let c = 0; c + 1 < strips.offsets.length; ++c) {
    const first = strips.offsets[c];
    // (Every other triangle of a strip turns the other way.)
    for (let i = first; i + 2 < strips.offsets[c + 1]; ++i) {
      const odd = (i - first) % 2;
      triangles.push(strips.connectivity[i + odd], strips.connectivity[i + 1 - odd], strips.connectivity[i + 2]);
    }
  }
  const values = poly.pointValues.filter((a) => a.width === 1 && a.values.length === poly.points.length / 3).map((a) => ({ name: a.name, values: Float32Array.from(a.values) }));
  return { positions: poly.points, triangles: Uint32Array.from(triangles), triangleObject: new Uint32Array(triangles.length / 3), objects: [name], ...(values.length > 0 ? { values } : {}) };
}
