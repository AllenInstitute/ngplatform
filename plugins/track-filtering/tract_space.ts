/** Between a tractogram's own coordinates and an image layer's voxels, for this plugin and those that read its streamlines. */
import type { PlatformContext } from "@ngplatform/sdk";
import { multiply, placement } from "../annotations/geometry.js";
import type { Dimensions, StoreInfo } from "./roi_client.js";

/** The map (rows of 4) from a store's coordinates to a layer's voxels, through the viewer's coordinates and the layer's placement there. */
export function storeToVoxel(ctx: Pick<PlatformContext, "viewer">, layer: string, voxelToRas: ArrayLike<number>, dims: Dimensions, info: Pick<StoreInfo, "axisNames" | "axisScales" | "coordinateOffset">): number[] {
  const globalSpace = { names: Object.keys(dims), scales: Object.values(dims).map((d) => d[0]), units: Object.values(dims).map((d) => d[1]) };
  const placed = placement(ctx.viewer.layerTransform(layer), Float64Array.from(voxelToRas), globalSpace);
  if (placed === undefined) throw new Error(`${layer} is not placed in x, y and z`);
  // Store coordinates to the viewer's, in the rows of the placement's dimensions.
  const toGlobal = new Float64Array(16);
  toGlobal[15] = 1;
  const offset = info.coordinateOffset ?? [0, 0, 0];
  placed.dims.forEach((d, r) => {
    const k = info.axisNames.indexOf(globalSpace.names[d]);
    if (k < 0) throw new Error(`the tracks have no ${globalSpace.names[d]} axis`);
    const factor = info.axisScales[k] > 0 && dims[info.axisNames[k]] ? dims[info.axisNames[k]][0] / info.axisScales[k] : 1;
    toGlobal[4 * r + k] = 1 / factor;
    toGlobal[4 * r + 3] = (offset[k] ?? 0) / factor;
  });
  return Array.from(multiply(placed.globalToVoxel, toGlobal));
}
