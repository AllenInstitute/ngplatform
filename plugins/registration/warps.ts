/**
 * Warp files as other programs write them, read into one form: for every
 * sample of a grid on the image that stays, the place it goes to in the image
 * that moves (RAS mm).
 *
 * - ANTs (ITK): `1Warp.nii.gz`, displacements in LPS mm, followed by
 *   `0GenericAffine.mat`; or both in one composite `.h5`.
 * - FSL: FNIRT's coefficients (`--cout`), splines with the affine beside them;
 *   or a field (`--fout`, `convertwarp`), displacements or places.  FSL's
 *   millimetres are along each image's own voxels, so both images are needed.
 * - SPM: `y_*.nii`, places in mm.
 * - FreeSurfer: `.m3z`, a grid of places in the moving image's voxels; `.mgz`
 *   warps, in any of their four layouts; and surfa's NIfTI, displacements in
 *   RAS mm.
 *
 * Written from the formats' own descriptions, and from nitransforms (MIT) and
 * surfa (MIT) where those say too little.
 */
import { numbersOf } from "@ngplatform/sdk/numbers";
import { blobSource, Hdf5, MGH_HEADER, linearFit, mghVoxelToRas, type NiftiHeader, niftiAffine, parseMghHeader, parseNiftiHeader, type Vec3, type WarpField, warpFromPlaces, type WarpSummary } from "@ngplatform/sdk/warps";
import { apply4, invert4, type Mat4, multiply4 } from "./fit.js";
import { fslVoxelToCoords, readTransformFile } from "./formats.js";

/** An image's voxels and where they are. */
export interface Placed {
  size: [number, number, number];
  voxelToRas: Mat4;
}

export type Program = "ANTs" | "FSL" | "SPM" | "FreeSurfer";

export interface WarpRead {
  program: Program;
  /** What the file is, in a few words. */
  what: string;
  field: WarpField;
  summary: WarpSummary;
}

/** The file cannot be read without the voxels of an image it does not describe. */
export class NeedsImage extends Error {
  constructor(readonly which: "moving" | "fixed") {
    super(which === "moving" ? "FSL's warps are along the voxels of the image that was moved, so that image is needed" : "the file does not say where the image that stays lies, so that image is needed");
  }
}

interface Grid {
  size: Vec3;
  gridToRas: Mat4;
  places: Float32Array;
}

interface Part extends Grid {
  program: Program;
  what: string;
}

export interface NamedFile {
  name: string;
  file: Blob;
}

const mat4 = (rows: number[][]): Mat4 => Float64Array.from([...rows[0], ...rows[1], ...rows[2], 0, 0, 0, 1]);
const count = (size: ArrayLike<number>) => size[0] * size[1] * size[2];

/** A file's bytes, unpacked. */
async function whole(file: Blob): Promise<Uint8Array> {
  const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  const body = head[0] === 0x1f && head[1] === 0x8b ? new Response(file.stream().pipeThrough(new DecompressionStream("gzip"))) : file;
  return new Uint8Array(await body.arrayBuffer());
}

/** Affine files that come with a warp. */
export const AFFINE_FILE = /\.(mat|txt|tfm|lta|xfm)$/i;
/** Files that may be a warp. */
export const WARP_FILES = /(\.nii(\.gz)?|\.h5|\.m3z|\.mgz|\.mgh)$/i;

// ---------------------------------------------------------------- NIfTI

const TYPES: Record<number, string> = { 2: "uint8", 4: "int16", 8: "int32", 16: "float32", 64: "float64", 256: "int8", 512: "uint16", 768: "uint32" };

/** Stored numbers as float32, without a copy in double where they are float32 already. */
function floatsOf(bytes: Uint8Array, type: string, big: boolean): Float32Array {
  if (type !== "float32") return Float32Array.from(numbersOf(bytes, type, big));
  if (!big) return new Float32Array(bytes.slice().buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Float32Array.from({ length: Math.floor(bytes.length / 4) }, (_, i) => view.getFloat32(4 * i));
}

/** The numbers of a NIfTI of three components, one component after another, and its header. */
function components(bytes: Uint8Array): { header: NiftiHeader; size: Vec3; gridToRas: Mat4; values: Float32Array } {
  const header = parseNiftiHeader(bytes);
  const [rank, nx, ny, nz, nt, nu] = header.dim;
  const vectors = rank === 5 ? nu : rank === 4 ? nt : 1;
  if (vectors !== 3 || (rank === 5 && nt > 1)) {
    throw new Error(rank >= 4 && vectors === 2 ? "this warp is of a flat image (two displacements a place), and only warps in three dimensions are read" : "this is an image, not a warp: a warp has three numbers at every voxel");
  }
  const type = TYPES[header.datatype];
  if (type === undefined) throw new Error("the warp's numbers are of a kind that is not read");
  const n = 3 * nx * ny * nz;
  const width = header.bitpix / 8;
  if (bytes.byteLength < header.voxOffset + n * width) throw new Error("the file is cut short");
  const values = floatsOf(bytes.subarray(header.voxOffset, header.voxOffset + n * width), type, !header.littleEndian);
  const { sclSlope: slope, sclInter: inter } = header;
  if (Number.isFinite(slope) && slope !== 0 && (slope !== 1 || inter !== 0)) for (let i = 0; i < n; ++i) values[i] = slope * values[i] + inter;
  return { header, size: [nx, ny, nz], gridToRas: mat4(niftiAffine(header).matrix), values };
}

/** Each sample's own place: `add(place, sample)` turns it into where it goes. */
function eachPlace(size: Vec3, gridToRas: Mat4, to: (x: number, y: number, z: number, v: number, out: Float32Array) => void): Float32Array {
  const out = new Float32Array(3 * count(size));
  const m = gridToRas;
  for (let k = 0, v = 0; k < size[2]; ++k) {
    for (let j = 0; j < size[1]; ++j) {
      for (let i = 0; i < size[0]; ++i, ++v) {
        to(m[0] * i + m[1] * j + m[2] * k + m[3], m[4] * i + m[5] * j + m[6] * k + m[7], m[8] * i + m[9] * j + m[10] * k + m[11], v, out);
      }
    }
  }
  return out;
}

/** How far a map is from keeping lengths and angles: 0 for one that only turns and shifts. */
function stretch(m: ArrayLike<number>): number {
  let sum = 0;
  for (let a = 0; a < 3; ++a) for (let b = 0; b < 3; ++b) sum += (m[a] * m[b] + m[4 + a] * m[4 + b] + m[8 + a] * m[8 + b] - (a === b ? 1 : 0)) ** 2;
  return sum;
}

/**
 * Whether three components are places rather than displacements (`at`: the
 * samples' own places).  Read the right way they turn and shift the image with
 * little stretching; read the other way they do not: displacements taken for
 * places squeeze it to a point, places taken for displacements stretch it.
 */
function arePlaces(size: Vec3, at: Mat4, values: Float32Array): boolean {
  const n = count(size);
  const read = (own: number) => {
    const out = eachPlace(size, at, (x, y, z, v, to) => {
      to[3 * v] = own * x + values[v];
      to[3 * v + 1] = own * y + values[n + v];
      to[3 * v + 2] = own * z + values[2 * n + v];
    });
    try {
      return stretch(linearFit(size, at, out));
    } catch {
      return Infinity;
    }
  };
  return read(0) < read(1);
}

function niftiWarp(bytes: Uint8Array, name: string, images: { moving?: Placed; fixed?: Placed }): Part {
  const first = parseNiftiHeader(bytes);
  const code = first.intentCode;
  const intent = new TextDecoder().decode(first.version === 1 ? bytes.subarray(328, 344) : bytes.subarray(508, 524)).replace(/\0.*$/s, "").trim();
  if (code === 2006 || code === 2007 || code === 2009 || (first.dim[0] === 4 && first.dim[4] === 3 && code !== 1006 && code !== 1007)) return fslWarp(bytes, first, images);
  if (code === 2008) throw new Error("FNIRT's warp in cosine terms is not read: save it as a field (fnirt --fout, or fnirtfileutils --out)");
  if (code >= 2016 && code <= 2018) throw new Error("this is a field of TOPUP's, for distortions along one direction, not a warp between images");
  if (intent.startsWith("NREG")) throw new Error("warps by NiftyReg are not read: save it as ITK's displacements (reg_transform -disp)");
  if (/^velocit/i.test(intent)) throw new Error("this is a flow field of SPM's (u_…), which has to be followed to become a warp: use the y_… file (Deformations: write)");
  if (/inversewarp/i.test(name)) throw new Error("this is the warp for the other way (InverseWarp): choose 1Warp and 0GenericAffine, and tick The other way round");
  const { size, gridToRas, values } = components(bytes);
  const n = count(size);
  if (/^mapping$/i.test(intent) || (code !== 1006 && arePlaces(size, gridToRas, values))) {
    const places = new Float32Array(3 * n);
    for (let v = 0; v < n; ++v) for (let c = 0; c < 3; ++c) places[3 * v + c] = values[c * n + v];
    return { program: "SPM", what: "SPM deformation", size, gridToRas, places };
  }
  // ITK's axes run to the left and to the back; surfa's run as RAS.
  const s = code === 1006 ? 1 : -1;
  const places = eachPlace(size, gridToRas, (x, y, z, v, out) => {
    out[3 * v] = x + s * values[v];
    out[3 * v + 1] = y + s * values[n + v];
    out[3 * v + 2] = z + values[2 * n + v];
  });
  return code === 1006 ? { program: "FreeSurfer", what: "displacements in RAS", size, gridToRas, places } : { program: "ANTs", what: "ANTs displacements", size, gridToRas, places };
}

// ---------------------------------------------------------------- FSL

/** The splines FNIRT builds a warp from: their value t knots from the middle. */
const SPLINE: Record<number, (t: number) => number> = {
  3: (t) => {
    const a = Math.abs(t);
    return a < 1 ? 2 / 3 - a * a + (a * a * a) / 2 : a < 2 ? (2 - a) ** 3 / 6 : 0;
  },
  2: (t) => {
    const a = Math.abs(t);
    return a < 0.5 ? 0.75 - a * a : a < 1.5 ? (1.5 - a) ** 2 / 2 : 0;
  },
};

/** Coefficients along one axis summed into values: `from` has `coefficients` along it, knots `step` samples apart; the axis is the one with `stride`. */
function alongAxis(from: Float32Array, shape: number[], axis: number, samples: number, step: number, order: number): { values: Float32Array; shape: number[] } {
  const spline = SPLINE[order];
  const to = shape.slice();
  to[axis] = samples;
  const out = new Float32Array(to.reduce((a, b) => a * b, 1));
  const before = shape.slice(0, axis).reduce((a, b) => a * b, 1);
  const after = shape.slice(axis + 1).reduce((a, b) => a * b, 1);
  for (let s = 0; s < samples; ++s) {
    // The first knot is one step before the first sample.
    const middle = s / step + 1;
    for (let c = Math.max(0, Math.ceil(middle - 2)); c <= Math.min(shape[axis] - 1, Math.floor(middle + 2)); ++c) {
      const w = spline(middle - c);
      if (w === 0) continue;
      for (let a = 0; a < after; ++a) {
        const o = before * (s + samples * a);
        const i = before * (c + shape[axis] * a);
        for (let b = 0; b < before; ++b) out[o + b] += w * from[i + b];
      }
    }
  }
  return { values: out, shape: to };
}

function fslWarp(bytes: Uint8Array, header: NiftiHeader, { moving, fixed }: { moving?: Placed; fixed?: Placed }): Part {
  if (moving === undefined) throw new NeedsImage("moving");
  const splines = header.intentCode === 2007 ? 3 : header.intentCode === 2009 ? 2 : 0;
  let { size, gridToRas, values } = components(bytes);
  /** Before the bending: the image that stays to the one that moves, FSL's mm. */
  let affine: Mat4 | undefined;
  if (splines > 0) {
    if (fixed === undefined) throw new NeedsImage("fixed");
    // The reference's size is where a NIfTI has its place, the knots' spacing where it has its voxels, the affine where it has its matrix.
    const reference = header.qoffset.map(Math.round) as Vec3;
    if (reference.some((n, k) => n !== fixed.size[k])) throw new Error(`the warp was made onto an image of ${reference.join(" × ")} voxels, and the one chosen has ${fixed.size.join(" × ")}`);
    const n = count(size);
    const full = count(reference);
    const summed = new Float32Array(3 * full);
    for (let c = 0; c < 3; ++c) {
      let part = { values: values.subarray(c * n, (c + 1) * n), shape: [...size] };
      for (let axis = 0; axis < 3; ++axis) part = alongAxis(part.values, part.shape, axis, reference[axis], header.pixdim[1 + axis], splines);
      summed.set(part.values, c * full);
    }
    affine = invert4(mat4(header.srow));
    [size, gridToRas, values] = [reference, fixed.voxelToRas, summed];
  }
  const toFsl = fslVoxelToCoords({ size, voxelToRas: gridToRas });
  const toRas = multiply4(moving.voxelToRas, invert4(fslVoxelToCoords(moving)));
  const places = affine === undefined && arePlaces(size, toFsl, values);
  const n = count(size);
  const from = affine === undefined ? toFsl : multiply4(affine, toFsl);
  const out = eachPlace(size, from, (x, y, z, v, to) => {
    const [a, b, c] = places ? [values[v], values[n + v], values[2 * n + v]] : [x + values[v], y + values[n + v], z + values[2 * n + v]];
    to[3 * v] = toRas[0] * a + toRas[1] * b + toRas[2] * c + toRas[3];
    to[3 * v + 1] = toRas[4] * a + toRas[5] * b + toRas[6] * c + toRas[7];
    to[3 * v + 2] = toRas[8] * a + toRas[9] * b + toRas[10] * c + toRas[11];
  });
  return { program: "FSL", what: splines > 0 ? "FNIRT coefficients" : places ? "FSL field of places" : "FSL field of displacements", size, gridToRas, places: out };
}

// ---------------------------------------------------------------- FreeSurfer

/** Bytes an image's voxels and place take: whether they are known, its size, voxels, axes and middle, and a name of 512 letters. */
const GEOMETRY = 588;

function geometryAt(view: DataView, at: number): Placed | undefined {
  if (view.getInt32(at) !== 1) return undefined;
  const f = (k: number) => view.getFloat32(at + 16 + 4 * k);
  const size = [4, 8, 12].map((o) => view.getInt32(at + o)) as Vec3;
  if (!size.every((n) => n > 0)) return undefined;
  const m = [0, 1, 2].map((r) => [0, 1, 2].map((c) => f(3 + 3 * c + r) * f(c)));
  return { size, voxelToRas: mat4(m.map((row, r) => [...row, f(12 + r) - row.reduce((s, v, c) => s + v * (size[c] / 2), 0)])) };
}

/** The tags after a warp's numbers: both images' voxels, and how the numbers are meant. */
function freesurferTags(bytes: Uint8Array, start: number, m3z: boolean): { moving?: Placed; fixed?: Placed; type?: number; spacing?: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: ReturnType<typeof freesurferTags> = {};
  for (let at = start; at + 4 <= bytes.length; ) {
    const tag = view.getInt32(at);
    at += 4;
    if (tag === 0) break;
    if (tag === 10) {
      if (at + 2 * GEOMETRY > bytes.length) break;
      out.moving = geometryAt(view, at);
      out.fixed = geometryAt(view, at + GEOMETRY);
      at += 2 * GEOMETRY;
    } else if (m3z && tag === 11) {
      out.type = view.getInt32(at);
      at += 4;
    } else if (m3z) {
      // The labels and what follows them say nothing about places.
      break;
    } else {
      const length = Number(view.getBigInt64(at));
      at += 8;
      if (tag === 13) {
        out.type = view.getInt32(at);
        out.spacing = view.getInt32(at + 4);
      }
      if (!(length >= 0)) break;
      at += length;
    }
  }
  return out;
}

function m3zWarp(bytes: Uint8Array): Part {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 24 || view.getFloat32(0) !== 1) throw new Error("this is not a FreeSurfer morph of the version that is read (1)");
  const size = [4, 8, 12].map((o) => view.getInt32(o)) as Vec3;
  const spacing = view.getInt32(16);
  const node = 36;
  const start = 24;
  const end = start + node * count(size);
  if (!size.every((n) => n > 0) || end > bytes.length) throw new Error("the file is cut short");
  const { moving, fixed, type } = freesurferTags(bytes, end, true);
  if (moving === undefined || fixed === undefined) throw new Error("the morph does not say which images' voxels it is between, so it cannot be placed");
  const m = moving.voxelToRas;
  const places = new Float32Array(3 * count(size));
  // The last axis varies fastest here.
  for (let i = 0, at = start + 12; i < size[0]; ++i) {
    for (let j = 0; j < size[1]; ++j) {
      for (let k = 0; k < size[2]; ++k, at += node) {
        const [x, y, z] = [view.getFloat32(at), view.getFloat32(at + 4), view.getFloat32(at + 8)];
        const v = 3 * (i + size[0] * (j + size[1] * k));
        // A node the program gave up on is at 0, 0, 0.
        if (x === 0 && y === 0 && z === 0) places[v] = places[v + 1] = places[v + 2] = NaN;
        else if (type === 1) [places[v], places[v + 1], places[v + 2]] = [x, y, z];
        else for (let r = 0; r < 3; ++r) places[v + r] = m[4 * r] * x + m[4 * r + 1] * y + m[4 * r + 2] * z + m[4 * r + 3];
      }
    }
  }
  const step = Float64Array.from([spacing, 0, 0, 0, 0, spacing, 0, 0, 0, 0, spacing, 0, 0, 0, 0, 1]);
  return { program: "FreeSurfer", what: "FreeSurfer morph", size, gridToRas: multiply4(fixed.voxelToRas, step), places };
}

function mgzWarp(bytes: Uint8Array): Part {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // (What the numbers are for is kept in the version's upper bytes, which an image leaves at 0.)
  const version = view.getInt32(0);
  if ((version & 0xff) !== 1) throw new Error("this is not a FreeSurfer volume");
  const plain = bytes.slice(0, MGH_HEADER);
  new DataView(plain.buffer).setInt32(0, 1);
  const header = parseMghHeader(plain);
  if (header.frames !== 3 || header.type !== 3) throw new Error("this is an image, not a warp: a warp has three numbers at every voxel");
  const size = header.dims;
  const n = count(size);
  const end = MGH_HEADER + 12 * n;
  if (bytes.length < end) throw new Error("the file is cut short");
  // After the numbers, five of the scan's settings, then the tags.
  const { moving, fixed, type, spacing } = freesurferTags(bytes, end + 20, false);
  if (moving === undefined || fixed === undefined || type === undefined) throw new Error("this volume of three numbers a voxel does not say it is a warp");
  if (spacing !== undefined && spacing !== 1 && header.dims.some((d, k) => d * spacing > fixed.size[k] + spacing)) throw new Error("the warp's samples do not fit the image it says it is on");
  const gridToRas = mat4(mghVoxelToRas(header));
  const values = floatsOf(bytes.subarray(MGH_HEADER, end), "float32", true);
  const m = moving.voxelToRas;
  const own = multiply4(invert4(fixed.voxelToRas), gridToRas);
  const displaced = type === 1 || type === 3;
  const voxels = type === 0 || type === 1;
  const places = eachPlace(size, voxels ? own : gridToRas, (x, y, z, v, out) => {
    const [a, b, c] = displaced ? [x + values[v], y + values[n + v], z + values[2 * n + v]] : [values[v], values[n + v], values[2 * n + v]];
    if (!voxels) [out[3 * v], out[3 * v + 1], out[3 * v + 2]] = [a, b, c];
    else for (let r = 0; r < 3; ++r) out[3 * v + r] = m[4 * r] * a + m[4 * r + 1] * b + m[4 * r + 2] * c + m[4 * r + 3];
  });
  return { program: "FreeSurfer", what: "FreeSurfer warp", size, gridToRas, places };
}

// ---------------------------------------------------------------- ITK's composites

type Step = { affine: Mat4 } | { warp: Part };

const FLIP = Float64Array.from([-1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** A composite's transforms, in the order points go through them: its last first. */
async function compositeSteps(file: Blob): Promise<Step[]> {
  const h5 = await Hdf5.open(blobSource(file));
  const names = (await h5.children("TransformGroup")) ?? [];
  if (names.length === 0) throw new Error("this HDF5 file holds no transforms of ITK's");
  const steps: Step[] = [];
  for (const name of names.sort((a, b) => Number(b) - Number(a))) {
    const at = `TransformGroup/${name}`;
    const type = String(((await h5.read(`${at}/TransformType`))?.values as string[] | undefined)?.[0] ?? "");
    if (type.startsWith("CompositeTransform")) continue;
    // (ITK misspelt these names for years.)
    const read = async (what: string) => (await h5.read(`${at}/Transform${what}`)) ?? (await h5.read(`${at}/Tranform${what}`));
    const values = (await read("Parameters"))?.values as Float32Array | Float64Array | undefined;
    const fixed = (await read("FixedParameters"))?.values as Float64Array | undefined;
    if (values === undefined || fixed === undefined) throw new Error(`the composite's transform ${name} (${type}) is not there`);
    if (/^(Affine|MatrixOffset|Translation|Identity)/.test(type) && (values.length === 12 || values.length === 3 || values.length === 0)) {
      const all = values.length === 12 ? [...values] : [1, 0, 0, 0, 1, 0, 0, 0, 1, ...(values.length === 3 ? values : [0, 0, 0])];
      const centre = values.length === 12 ? [...fixed] : [0, 0, 0];
      steps.push({ affine: invert4(readTransformFile("a.txt", `Transform: ${type}\nParameters: ${all.join(" ")}\nFixedParameters: ${centre.join(" ")}\n`)) });
    } else if (type.startsWith("DisplacementField")) {
      const size = [...fixed.slice(0, 3)].map(Math.round) as Vec3;
      const [ox, oy, oz, sx, sy, sz] = fixed.slice(3, 9);
      const d = fixed.slice(9, 18);
      const lps = mat4([0, 1, 2].map((r) => [d[3 * r] * sx, d[3 * r + 1] * sy, d[3 * r + 2] * sz, [ox, oy, oz][r]]));
      const gridToRas = multiply4(FLIP, lps);
      if (values.length !== 3 * count(size)) throw new Error("the composite's displacements do not fit their grid");
      const places = eachPlace(size, gridToRas, (x, y, z, v, out) => {
        out[3 * v] = x - values[3 * v];
        out[3 * v + 1] = y - values[3 * v + 1];
        out[3 * v + 2] = z + values[3 * v + 2];
      });
      steps.push({ warp: { program: "ANTs", what: "ANTs composite", size, gridToRas, places } });
    } else throw new Error(`the composite holds a ${type}, which is not read (affine maps and displacements are)`);
  }
  return steps;
}

/** The order ANTs applies its files in: the highest number first (1Warp, then 0GenericAffine); without numbers, the warp first. */
const stage = (name: string) => Number(/(\d+)(?=(Inverse)?Warp|GenericAffine|Rigid|Affine|Translation|DerivedInitial)/i.exec(name.split("/").pop()!)?.[1] ?? NaN);

/** Reads a warp, with the affine files chosen beside it. */
export async function readWarp(files: NamedFile[], images: { moving?: Placed; fixed?: Placed } = {}): Promise<WarpRead> {
  const affines = files.filter((f) => AFFINE_FILE.test(f.name));
  const warps = files.filter((f) => !AFFINE_FILE.test(f.name));
  if (warps.length === 0) throw new Error("no warp among the files chosen: an affine alone opens with Import…, under Save");
  if (warps.length > 1) throw new Error(`choose one warp at a time, with its affine; there are ${warps.length} (${warps.map((w) => w.name).join(", ")})`);
  const [{ name, file }] = warps;
  let steps: Step[];
  if (/\.h5$/i.test(name)) steps = await compositeSteps(file);
  else {
    const bytes = await whole(file);
    steps = [{ warp: /\.m3z$/i.test(name) ? m3zWarp(bytes) : /\.mg[hz]$/i.test(name) ? mgzWarp(bytes) : niftiWarp(bytes, name, images) }];
  }
  const part = steps.find((s): s is { warp: Part } => "warp" in s)?.warp;
  if (part === undefined) throw new Error("the file holds linear transforms only");
  if (affines.length > 0) {
    if (part.program !== "ANTs") throw new Error(`${part.what} already hold their affine: choose the warp's file alone`);
    const own = stage(name);
    const sorted = affines.map((a) => ({ ...a, stage: stage(a.name) })).sort((a, b) => (b.stage || 0) - (a.stage || 0));
    // The files map the image that stays to the one that moves; they are read the other way round.
    const read = (list: typeof sorted) => Promise.all(list.map(async (a) => ({ affine: invert4(readTransformFile(a.name, new Uint8Array(await a.file.arrayBuffer()))) })));
    steps = [...(await read(sorted.filter((a) => a.stage > own))), ...steps, ...(await read(sorted.filter((a) => !(a.stage > own))))];
  }
  const first = steps.findIndex((s) => "warp" in s);
  if (steps.filter((s) => "warp" in s).length > 1) throw new Error("the composite bends more than once, and warps of one bending are read");
  // An affine before the bending moves the grid it is looked up on; those after it, the places.
  let gridToRas = part.gridToRas;
  for (const s of steps.slice(0, first).reverse()) if ("affine" in s) gridToRas = multiply4(invert4(s.affine), gridToRas);
  let after: Mat4 | undefined;
  for (const s of steps.slice(first + 1)) if ("affine" in s) after = after === undefined ? s.affine : multiply4(s.affine, after);
  if (after !== undefined) {
    const p = part.places;
    for (let v = 0; v < p.length; v += 3) [p[v], p[v + 1], p[v + 2]] = apply4(after, [p[v], p[v + 1], p[v + 2]]);
  }
  const what = part.program === "ANTs" && !/composite/.test(part.what) ? `${part.what}${affines.length > 0 ? " and affine" : ", no affine"}` : part.what;
  return { program: part.program, what, ...warpFromPlaces(part.size, gridToRas, part.places) };
}
