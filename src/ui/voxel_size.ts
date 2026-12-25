/** Asks how large an image's voxels are, for a file that states a wrong size, and shows it so. */
import { setVoxelSize, voxelNow } from "../core/voxel_size.js";
import { formDialog, toast } from "./overlays.js";
import type { Workbench } from "./workbench.js";

const UNITS: [string, number][] = [["µm", 1e-6], ["mm", 1e-3], ["nm", 1e-9]];

/** The layers that show the image `layer` shows: its channels are layers of one source. */
function together(wb: Workbench, layer: string) {
  const at = wb.engine.sourceSpaces(layer)[0]?.url;
  return wb.engine.layers().flatMap((l) => {
    const space = wb.engine.sourceSpaces(l.name)[0];
    return at !== undefined && space?.url === at ? [{ layer: l.name, space }] : [];
  });
}

export async function changeVoxelSize(wb: Workbench, layer: string): Promise<void> {
  const space = wb.engine.sourceSpaces(layer)[0];
  if (space === undefined) return toast(`${layer} has not loaded.`);
  if (space.noUnit !== undefined) return void (await wb.units.change(layer));
  const now = voxelNow(space);
  if (now === undefined) return toast(`${layer} has no voxels along x, y and z.`, "error");
  const unit = UNITS.find(([u]) => u === (Math.max(...now) >= 1e-4 ? "mm" : "µm"))!;
  const shown = now.map((v) => Number((v / unit[1]).toPrecision(6)));
  const side = (axis: string) => ({ type: "number" as const, title: `Along ${axis}`, exclusiveMinimum: 0 });
  const answer = await formDialog<{ unit: string; x: number; y: number; z: number }>(
    `Voxel size of ${layer}`,
    { type: "object", properties: { unit: { type: "string", title: "Unit", enum: UNITS.map(([u]) => u), description: "The file states the size shown here. Change it when that is wrong: the scale bar, the tools and Export then use yours. The file stays as it is." }, x: side("x"), y: side("y"), z: side("z") }, required: ["unit", "x", "y", "z"] },
    { unit: unit[0], x: shown[0], y: shown[1], z: shown[2] },
    "Use it",
  );
  if (answer === undefined) return;
  const m = UNITS.find(([u]) => u === answer.unit)![1];
  const metres = [answer.x * m, answer.y * m, answer.z * m] as [number, number, number];
  if (!metres.every((v) => Number.isFinite(v) && v > 0)) return toast("A voxel's size is more than 0.", "error");
  const layers = together(wb, layer);
  // Dimensions that other data is in keep their scales.
  const stated = new Set(
    wb.engine.layers().flatMap(({ name }) => (layers.some((l) => l.layer === name) ? [] : wb.engine.sourceSpaces(name).filter((s) => !s.url.startsWith("local://")).flatMap((s) => s.transform.output.names))),
  );
  wb.store.patchState((ng) => setVoxelSize(ng, layers, metres, stated));
  wb.engine.fitWhenLoaded(layer);
}
