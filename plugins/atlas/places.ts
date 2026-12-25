/** Where a layer of the scene shows its file, and moving it there: RAS mm throughout, along x, y and z. */
import type { LayerTransform } from "@ngplatform/sdk";
import { invert4, type Mat4, multiply4 } from "@ngplatform/sdk/mat4";
import { neuroglancer, physical } from "../annotations/geometry.js";
import { axisOrder, permute } from "../registration/manual.js";
import { toRasMm } from "../registration/warp_layers.js";

/** Of a layer, its file's places as the views show them; undefined unless it has x, y and z with a unit. */
export function moved(t: LayerTransform): Mat4 | undefined {
  const [now, own] = [toRasMm(t), toRasMm(t, t.defaultMatrix)];
  return now && own && multiply4(now.matrix, invert4(own.matrix));
}

/** The layer's transform with its file's places shown at `move` of them. */
export function movedTo(t: LayerTransform, move: Mat4): Float64Array | undefined {
  const own = physical(t, t.defaultMatrix);
  return own && neuroglancer(t, multiply4(permute(move, axisOrder(t.output.names)), own));
}
