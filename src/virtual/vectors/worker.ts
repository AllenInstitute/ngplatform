/**
 * Serves files on this computer as virtual zarr-vectors stores (see
 * ./virtual.ts): a tractogram, mesh, SWC file, graph or point table is read once, when its store is first
 * asked for, then every key is made from what was read.
 */
import { serveVirtualStores } from "../../sdk/virtual.js";
import { featherPoints } from "./feather.js";
import { hdf5Tree } from "../tree.js";
import { BENT_FILE, type Move, openBent } from "./bent.js";
import { readCells } from "./anndata.js";
import { EDGE_LIST, SPATIAL_FOLDER } from "./formats.js";
import { lazToLas } from "./laz.js";
import { lazPerf } from "./laz_module.js";
import { FREESURFER_SURFACE, type MeshData, parseMeshFile } from "./mesh_files.js";
import { openMeshStore } from "./mesh_cells.js";
import { graphStore, parseEdgeList, parseGraphml, splitEdgeList } from "./graphs.js";
import { parseLas, parsePointParquet, parsePointTable, parseSwc, parseSwcCollection, type SwcNode } from "./point_files.js";
import { openSpatial } from "./spatial_data.js";
import { ownValues, surfaceCompanions } from "./surfaces.js";
import { pointStore, skeletonStore } from "./points.js";
import { openTract, openTractogram } from "./tractograms.js";
import { parseVtk, vtkMesh, vtkTract } from "./vtk.js";
import { setSpillSettings, type SpillSettings } from "./spill.js";

// The page's limits (Settings › Storage): memory for decoded cells, storage for a tractogram's spill.
self.addEventListener("message", (event: MessageEvent<{ type?: string; settings?: SpillSettings }>) => {
  if (event.data?.type === "settings" && event.data.settings !== undefined) setSpillSettings(event.data.settings);
});

/** What moves a file's points as they are read (./bent.ts); without it they stay. */
interface Moved {
  move: Move;
  mirrored: boolean;
}

/** A surface's vertices moved, its triangles turned to face the same way after a map that mirrors. */
function movedMesh(mesh: MeshData, moved: Moved | undefined): MeshData {
  if (moved === undefined) return mesh;
  moved.move(mesh.positions);
  const t = mesh.triangles;
  if (moved.mirrored) for (let i = 0; i + 2 < t.length; i += 3) [t[i], t[i + 1]] = [t[i + 1], t[i]];
  return mesh;
}

/** The same for what has its places in `positions`. */
function movedPlaces<T extends { positions: Float32Array | Float64Array }>(what: T, moved: Moved | undefined): T {
  moved?.move(what.positions);
  return what;
}

function movedNodes(nodes: SwcNode[], moved: Moved | undefined): SwcNode[] {
  if (moved === undefined) return nodes;
  const p = new Float64Array(3 * nodes.length);
  nodes.forEach((n, i) => p.set(n.position, 3 * i));
  moved.move(p);
  return nodes.map((n, i) => ({ ...n, position: [p[3 * i], p[3 * i + 1], p[3 * i + 2]] }));
}

type Serve = Parameters<typeof serveVirtualStores>[0];

const open = async (file: Parameters<Serve>[0], related: Parameters<Serve>[1], progress: Parameters<Serve>[2], moved?: Moved): Promise<Awaited<ReturnType<Serve>>> => {
  if (BENT_FILE.test(file.name)) {
    const { file: own, related: beside, ...how } = await openBent(file);
    return open(own, beside, progress, how);
  }
  if (/\.vt[kp]$/i.test(file.name)) {
    const poly = await parseVtk(new Uint8Array(await file.arrayBuffer()));
    const name = file.name.replace(/\.vt[kp]$/i, "");
    const mesh = movedMesh(vtkMesh(poly, name), moved);
    if (mesh.triangles.length > 0) return openMeshStore(mesh, name, ownValues(mesh, file.name));
    if (poly.lines.offsets.length > 1) return openTract(vtkTract(poly), name, moved?.move);
    throw new Error("the VTK file holds neither lines nor a surface");
  }
  if (/\.mz3$/i.test(file.name)) {
    const mesh = movedMesh(await parseMeshFile(new Uint8Array(await file.arrayBuffer()), file.name), moved);
    return openMeshStore(mesh, file.name.replace(/\.mz3$/i, ""), ownValues(mesh, file.name));
  }
  if (/\.(obj|stl|ply|gii)$/i.test(file.name) || FREESURFER_SURFACE.test(file.name)) {
    const mesh = movedMesh(await parseMeshFile(new Uint8Array(await file.arrayBuffer()), file.name), moved);
    // A surface's values on its vertices, from the files beside it.
    const companions = await surfaceCompanions(file.name, related, mesh.positions.length / 3);
    if (companions.skipped.length > 0) console.info(`${file.name}: files beside it left out: ${companions.skipped.join("; ")}`);
    // Past a million triangles (and not a surface with values beside it), in cells with coarser levels.
    return openMeshStore(mesh, file.name.replace(/\.(surf\.gii|gii|obj|stl|ply)$/i, ""), companions);
  }
  if (/^@all\.swc$/i.test(file.name)) {
    // A folder's SWC files, which local data hands over as one text.
    const { nodes, files, fileOf, skipped } = parseSwcCollection(await file.text());
    if (skipped.length > 0) console.warn(`SWC files left out (they did not parse): ${skipped.join(", ")}`);
    return skeletonStore(movedNodes(nodes, moved), "neurons", { names: files, fileOf });
  }
  if (/\.swc$/i.test(file.name)) return skeletonStore(movedNodes(parseSwc(await file.text()), moved), file.name.replace(/\.swc$/i, ""));
  if (/\.graphml$/i.test(file.name)) return graphStore(movedPlaces(parseGraphml(await file.text()), moved), file.name.replace(/\.graphml$/i, ""));
  if (EDGE_LIST.test(file.name)) {
    const { edges, nodes } = splitEdgeList(await file.text());
    return graphStore(movedPlaces(parseEdgeList(edges, nodes), moved), file.name.replace(/[_\-. ]?edges?\.(csv|tsv)$/i, "") || "graph");
  }
  if (/\.h5ad$/i.test(file.name)) {
    const { table } = await readCells(await hdf5Tree(file));
    if (table === undefined) throw new Error("the AnnData file gives its cells no place (obsm/spatial, x and y columns, or a map such as X_umap)");
    return pointStore(movedPlaces(table, moved), file.name.replace(/\.h5ad$/i, ""));
  }
  const spatial = SPATIAL_FOLDER.exec(file.name);
  // Local data names the folder in the file it makes for it.
  if (spatial !== null && moved !== undefined) throw new Error("the parts of a SpatialData set are not bent: bend its table of cells, exported as CSV");
  if (spatial !== null) return openSpatial(spatial[1], await file.text(), related);
  if (/\.parquet$/i.test(file.name)) return pointStore(movedPlaces(await parsePointParquet(file), moved), file.name.replace(/\.parquet$/i, ""));
  if (/\.(feather|arrow)$/i.test(file.name)) return pointStore(movedPlaces(featherPoints(new Uint8Array(await file.arrayBuffer())), moved), file.name.replace(/\.(feather|arrow)$/i, ""));
  if (/\.las$/i.test(file.name)) return pointStore(movedPlaces(parseLas(new Uint8Array(await file.arrayBuffer())), moved), file.name.replace(/\.las$/i, ""));
  if (/\.laz$/i.test(file.name)) return pointStore(movedPlaces(parseLas(lazToLas(new Uint8Array(await file.arrayBuffer()), await lazPerf())), moved), file.name.replace(/\.laz$/i, ""));
  if (/\.(csv|tsv|xyz)$/i.test(file.name)) return pointStore(movedPlaces(parsePointTable(await file.text()), moved), file.name.replace(/\.(csv|tsv|xyz)$/i, ""));
  return openTractogram(file, file.name, progress, moved?.move);
};

serveVirtualStores((file, related, progress) => open(file, related, progress));
