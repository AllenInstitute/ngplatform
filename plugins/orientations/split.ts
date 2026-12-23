/**
 * An image Neuroglancer opened as many layers: added by its address, an
 * image with channels becomes one coloured layer per channel, the first four
 * shown and named "image c0", "image c1" … . For dyes that is right; of an
 * image of directions it shows four of a tensor's numbers as colours, so
 * the plugin makes it one layer again.
 */
type Json = Record<string, unknown>;

/** Whether a layer is one of those, its colours still written by Neuroglancer. */
export function isOneOfMany(spec: Json | undefined): boolean {
  const shader = spec?.shader;
  return typeof shader === "string" && /^#uicontrol invlerp contrast\n#uicontrol vec3 color color\n/.test(shader) && Array.isArray(spec!.localPosition);
}

/** Keeps the first of the layers `names` in a Neuroglancer state, without its channel, colours and place in its name. */
export function gatherLayers(ng: Json, names: string[]): void {
  const layers = (ng.layers ?? []) as Json[];
  const of = new Set(names);
  const first = layers.find((l) => of.has(l.name as string));
  if (first === undefined) return;
  const plain = (first.name as string).replace(/ c-?\d+(\.\d+)?(,-?\d+(\.\d+)?)*$/, "");
  const name = layers.some((l) => l.name === plain) ? (first.name as string) : plain;
  // What Neuroglancer set for a channel among others; the image is as when it is opened alone.
  const kept: Json = { ...first, name };
  for (const key of ["shader", "shaderControls", "localPosition", "localDimensions", "opacity", "blend", "volumeRenderingDepthSamples", "archived", "visible"]) delete kept[key];
  ng.layers = layers.filter((l) => l === first || !of.has(l.name as string)).map((l) => (l === first ? kept : l));
  const selected = ng.selectedLayer as { layer?: string } | undefined;
  if (selected?.layer !== undefined && of.has(selected.layer)) ng.selectedLayer = { ...selected, layer: name };
}
