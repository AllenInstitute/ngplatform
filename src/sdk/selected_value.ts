/**
 * The object under the mouse in a segmentation layer:
 *
 *     labelOf(ctx.viewer.cursor().values[layer])
 *
 * Neuroglancer writes it as `{ value: "12" }`, as `{ value: { key: "12",
 * label: "a name" } }` where the layer names its segments, and as
 * `{ value: { key: "12", value: "5" } }` where 12 is shown as part of 5.
 */
export function labelOf(selected: unknown): bigint | undefined {
  let v = (selected as { value?: unknown } | undefined | null)?.value;
  if (typeof v === "object" && v !== null) v = (v as { value?: unknown; key?: unknown }).value ?? (v as { key?: unknown }).key;
  if (typeof v === "string" && /^\d+$/.test(v)) return BigInt(v);
  if (typeof v === "number" && Number.isInteger(v) && v >= 0) return BigInt(v);
  return undefined;
}
