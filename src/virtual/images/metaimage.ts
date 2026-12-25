/**
 * MetaImage (`.mha`; `.mhd` with its voxels in other files), ITK's own
 * format: lines of `Key = value`, the last of which, `ElementDataFile`,
 * says where the voxels are.  Places are in LPS, as ITK counts.
 * https://itk.org/Wiki/ITK/MetaIO/Documentation
 */
import type { DType } from "./nifti.js";
import { across, besideIt, fromLps, joinedSource, type Piece, type Raster, textSource, unpacked } from "./raster.js";

export const METAIMAGE_FILE = /\.mh[ad]$/i;

const TYPES: Record<string, DType> = {
  CHAR: "int8", UCHAR: "uint8", SHORT: "int16", USHORT: "uint16", INT: "int32", UINT: "uint32", LONG: "int32", ULONG: "uint32",
  LONG_LONG: "int64", ULONG_LONG: "uint64", FLOAT: "float32", DOUBLE: "float64",
};
const WIDTH: Record<DType, number> = { uint8: 1, int8: 1, uint16: 2, int16: 2, uint32: 4, int32: 4, uint64: 8, int64: 8, float32: 4, float64: 8 };

export async function metaImageRaster(file: Blob & { name: string }, related: Record<string, File>): Promise<Raster> {
  const text = new TextDecoder("latin1").decode(await file.slice(0, 2 ** 20).arrayBuffer());
  const fields = new Map<string, string>();
  let end = 0;
  let names: string[] = [];
  for (const m of text.matchAll(/^[ \t]*(\w+)[ \t]*=[ \t]*(.*?)[ \t]*\r?(?:\n|$)/gm)) {
    fields.set(m[1].toLowerCase(), m[2]);
    end = m.index + m[0].length;
    if (m[1].toLowerCase() !== "elementdatafile") continue;
    names = /^LIST/i.test(m[2]) ? text.slice(end).split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "") : [m[2]];
    break;
  }
  const get = (...keys: string[]) => keys.map((k) => fields.get(k)).find((v) => v !== undefined);
  const numbers = (...keys: string[]) => get(...keys)?.split(/\s+/).map(Number);
  const yes = (v: string | undefined) => /^(true|1|yes)$/i.test(v ?? "");
  const dims = numbers("dimsize");
  if (dims === undefined || names.length === 0) throw new Error("not a MetaImage file (no DimSize or ElementDataFile)");
  const rank = dims.length;
  const said = (get("elementtype") ?? "").replace(/^MET_/i, "").replace(/_ARRAY$/i, "").toUpperCase();
  const type = TYPES[said];
  if (type === undefined) throw new Error(`MetaImage voxels of type ${get("elementtype")} are not read`);
  const components = Number(get("elementnumberofchannels") ?? 1);
  const beyond = dims.slice(3).filter((n) => n > 1);
  if (beyond.length + (components > 1 ? 1 : 0) > 1) throw new Error(`a MetaImage of ${dims.join(" × ")} voxels with ${components} components is not read: it has more than one axis that is not space`);

  const spacing = numbers("elementspacing", "elementsize") ?? dims.map(() => 1);
  const matrix = numbers("transformmatrix", "rotation", "orientation");
  const at = numbers("offset", "origin", "position") ?? [];
  const direction = (a: number) => [0, 1, 2].map((r) => (matrix !== undefined && matrix.length === rank * rank && r < rank ? matrix[a * rank + r] : a === r ? 1 : 0));
  const unit = [direction(0), direction(1)];
  unit.push(rank > 2 ? direction(2) : across(unit[0], unit[1]));
  const columns = unit.map((d, a) => d.map((v) => v * (a < rank ? Math.abs(spacing[a]) || 1 : 1)));

  const local = names.length === 1 && /^LOCAL$/i.test(names[0]);
  const pattern = names.length === 1 ? /^(\S*%0?\d*d\S*)\s+(\d+)\s+(\d+)(?:\s+(\d+))?/.exec(names[0]) : null;
  if (pattern !== null) {
    names = [];
    for (let i = Number(pattern[2]); i <= Number(pattern[3]); i += Number(pattern[4] ?? 1)) names.push(pattern[1].replace(/%(0?)(\d*)d/, (_, zero: string, n: string) => String(i).padStart(Number(n || 0), zero ? "0" : " ")));
  }
  const files: Blob[] = local ? [file] : names.map((n) => besideIt(related, n, file.name));
  const plain = get("binarydata") !== undefined && !yes(get("binarydata"));
  const packed = yes(get("compresseddata"));
  const skip = Number(get("headersize") ?? 0);
  const total = dims.reduce((a, n) => a * n, 1) * components * WIDTH[type];
  const data = async () => {
    const pieces = await Promise.all(
      files.map(async (f): Promise<Piece> => {
        const start = local ? end : 0;
        if (plain) return { source: textSource(new TextDecoder("latin1").decode(await f.slice(start).arrayBuffer()), type) };
        const source = await unpacked(f, start, packed ? "deflate" : "raw")();
        return { source, start: skip === -1 ? source.size - total / files.length : local ? 0 : skip, ...(files.length > 1 ? { size: total / files.length } : {}) };
      }),
    );
    return pieces.length === 1 && (pieces[0].start ?? 0) === 0 ? pieces[0].source : joinedSource(pieces);
  };
  return {
    format: "MetaImage",
    size: [dims[0], dims[1] ?? 1, dims[2] ?? 1],
    voxelToRas: fromLps(columns, [0, 1, 2].map((r) => at[r] ?? 0)),
    unit: "mm",
    extra: components > 1 ? { name: "c", size: components, at: 0 } : beyond.length > 0 ? { name: "t", size: beyond[0], at: 3 } : undefined,
    type,
    littleEndian: plain || !yes(get("binarydatabyteordermsb", "elementbyteordermsb")),
    // Three or four bytes a voxel are a photograph's colours, as ITK takes them.
    colour: components === 3 || components === 4,
    data,
    offset: 0,
    note: get("comment"),
  };
}
