/** What can be exported, and as what (see export_worker.ts). */

export type ImageFormat = "nii.gz" | "nii" | "mgz" | "mgh" | "zarr" | "tif" | "ome.tif";
export type GeometryFormat = "trk" | "trx" | "tck" | "obj" | "stl" | "ply" | "csv" | "graphml";
export type ExportFormat = ImageFormat | GeometryFormat;

/** What a file on this computer is, for exporting: by its name. */
export function exportKind(given: string): "image" | "streamlines" | "mesh" | "points" | "graph" | undefined {
  // (A file moved by a warp, ../vectors/bent.ts, is of its own file's kind.)
  const name = given.replace(/\.vbent$/i, "");
  if (/\.(nii(\.gz)?|hdr|mg[hz]|npy|nrrd|nhdr|mh[ad]|mif(\.gz)?|mih|head|mnc(\.gz)?|mrcs?|rec|st|ali|map|h5|hdf5|he5|nwb|ims|hdfimage|p?tiff?|svs|ndpi)$/i.test(name)) return "image";
  if (/\.(trk|tck|trx|tt(\.gz)?|niml\.tract)$/i.test(name)) return "streamlines";
  if (/\.(obj|stl|ply|gii|mz3|vt[kp])$/i.test(name) || /^[lr]h\.[a-z0-9_.-]+$/i.test(name)) return "mesh";
  if (/\.graphml$/i.test(name) || /(^|[_\-. ])edges?\.(csv|tsv)$/i.test(name)) return "graph";
  if (/\.(csv|tsv|xyz|swc|las|laz|parquet|feather|arrow)$/i.test(name)) return "points";
  return undefined;
}

/** The same, for a file whose name leaves it open: a VTK file is streamlines where it holds lines and no surface. */
export async function exportKindOf(file: Blob & { name: string }): Promise<ReturnType<typeof exportKind>> {
  if (/\.vt[kp]\.vbent$/i.test(file.name)) return exportKindOf((await (await import("../vectors/bent.js")).openBent(file)).file);
  if (!/\.vt[kp]$/i.test(file.name)) return exportKind(file.name);
  const { parseVtk } = await import("../vectors/vtk.js");
  const poly = await parseVtk(new Uint8Array(await file.arrayBuffer()));
  return poly.polygons.offsets.length + poly.strips.offsets.length === 2 && poly.lines.offsets.length > 1 ? "streamlines" : "mesh";
}
