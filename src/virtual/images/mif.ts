/**
 * MRtrix3's images (`.mif`, `.mif.gz`; `.mih` with its voxels in other
 * files): lines of `key: value` to `END`, then the voxels in whatever order
 * `layout` says, each axis forwards or backwards.
 * https://mrtrix.readthedocs.io/en/latest/getting_started/image_data.html
 */
import type { DType } from "./nifti.js";
import { besideIt, joinedSource, type Raster, type Row, unpacked } from "./raster.js";
import { blobSource, gunzipHead, isGzip } from "./store.js";

export const MIF_FILE = /\.(mif(\.gz)?|mih)$/i;

const TYPES: Record<string, DType | "bit"> = {
  bit: "bit", int8: "int8", uint8: "uint8", int16: "int16", uint16: "uint16", int32: "int32", uint32: "uint32",
  int64: "int64", uint64: "uint64", float32: "float32", float64: "float64",
};

export async function mifRaster(file: Blob & { name: string }, related: Record<string, File>): Promise<Raster> {
  const packed = isGzip(new Uint8Array(await file.slice(0, 2).arrayBuffer()));
  // The header can be long: a diffusion scan's directions, and the commands that made it.
  let head: Uint8Array = new Uint8Array(0);
  let text = "";
  for (let length = 2 ** 18; ; length *= 8) {
    head = packed ? await gunzipHead(file, length) : new Uint8Array(await file.slice(0, length).arrayBuffer());
    text = new TextDecoder("latin1").decode(head);
    if (/^END\s*$/m.test(text) || head.byteLength < length || length > 2 ** 26) break;
  }
  if (!text.startsWith("mrtrix image")) throw new Error("not an MRtrix image");
  const end = /^END\s*?$/m.exec(text);
  const fields = new Map<string, string[]>();
  for (const line of (end === null ? text : text.slice(0, end.index)).split("\n").slice(1)) {
    const m = /^([^:]+):\s*(.*?)\s*$/.exec(line);
    if (m !== null) fields.set(m[1].trim().toLowerCase(), [...(fields.get(m[1].trim().toLowerCase()) ?? []), m[2]]);
  }
  const one = (key: string) => fields.get(key)?.[0];
  const dims = (one("dim") ?? "").split(",").map(Number);
  const vox = (one("vox") ?? "").split(",").map(Number);
  const layout = (one("layout") ?? "").split(",").map((s) => ({ order: Math.abs(Number(s)), back: s.trim().startsWith("-") }));
  if (dims.some((n) => !(n > 0)) || layout.length !== dims.length || layout.some((l) => !Number.isFinite(l.order))) throw new Error("the MRtrix header's dim and layout do not match");
  const beyond = dims.map((_, a) => a).filter((a) => a > 2 && dims[a] > 1);
  if (beyond.length > 1) throw new Error(`an MRtrix image of ${dims.join(" × ")} is not read: it has ${beyond.length} axes that are not space, and one is read`);
  if (beyond.some((a) => layout[a].back)) throw new Error("an MRtrix image whose volumes are stored backwards is not read: convert it with mrconvert -strides");

  const said = /^([a-z]+\d*)(LE|BE)?$/i.exec(one("datatype") ?? "");
  const type = TYPES[said?.[1].toLowerCase() ?? ""];
  if (type === undefined) throw new Error(`MRtrix voxels of type ${one("datatype")} are not read`);

  // Its own axes to RAS, the first voxel's centre at the fourth column.
  const step = [0, 1, 2].map((a) => (vox[a] > 0 ? vox[a] : 1));
  const rows = fields.get("transform")?.map((r) => r.split(",").map(Number));
  const count = [0, 1, 2].map((a) => dims[a] ?? 1);
  const rotation = rows !== undefined && rows.length >= 3 ? rows : [0, 1, 2].map((r) => [...[0, 1, 2].map((c) => (r === c ? 1 : 0)), -0.5 * (count[r] - 1) * step[r]]);
  // The axes of space in the file's order; one stored backwards begins at its far end.
  const space = [0, 1, 2].filter((a) => a < dims.length).sort((a, b) => layout[a].order - layout[b].order);
  for (let a = 0; a < 3; ++a) if (!space.includes(a)) space.push(a);
  const voxelToRas = [0, 1, 2].map((r) => {
    const column = (a: number) => rotation[r][a] * step[a];
    const row = space.map((a) => (layout[a]?.back ? -1 : 1) * column(a));
    return [...row, rotation[r][3] + space.reduce((s, a) => s + (layout[a]?.back ? (count[a] - 1) * column(a) : 0), 0)];
  }) as [Row, Row, Row];
  const [other] = beyond;

  // "." is this file; a name has an offset after it, 0 without one.
  const files = (fields.get("file") ?? [". 0"]).flatMap((line) => {
    const m = /^(.*?)(?:\s+(\d+))?$/.exec(line)!;
    const range = /^(.*)\[(\d+):(\d+)\](.*)$/.exec(m[1]);
    const names = range === null ? [m[1]] : Array.from({ length: Number(range[3]) - Number(range[2]) + 1 }, (_, i) => `${range[1]}${String(Number(range[2]) + i).padStart(range[2].length, "0")}${range[4]}`);
    return names.map((name) => ({ name, start: Number(m[2] ?? 0) }));
  });
  const voxels = dims.reduce((a, n) => a * n, 1);
  const bytes = type === "bit" ? Math.ceil(voxels / 8) : (voxels * Number(/\d+/.exec(type)![0])) / 8;
  const inside = files.length === 1 && files[0].name === ".";
  const whole = unpacked(file, 0, packed ? "gzip" : "raw");
  const data = inside ? whole : () => Promise.resolve(joinedSource(files.map(({ name, start }) => ({ source: blobSource(besideIt(related, name, file.name)), start, size: bytes / files.length }))));
  const [inter, slope] = (one("scaling") ?? "0,1").split(",").map(Number);
  return {
    format: "MRtrix image",
    size: space.map((a) => count[a]) as [number, number, number],
    voxelToRas,
    unit: "mm",
    extra: other === undefined ? undefined : { name: "t", size: dims[other], at: space.filter((a) => a < dims.length && layout[a].order < layout[other].order).length as 0 | 1 | 2 | 3 },
    type,
    littleEndian: said![2]?.toUpperCase() !== "BE",
    scale: slope === 1 && inter === 0 ? undefined : { slope: [slope], inter: [inter] },
    data,
    offset: inside ? files[0].start : 0,
    note: one("comments"),
  };
}
