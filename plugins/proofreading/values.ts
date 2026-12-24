/** The object under the mouse in a segmentation layer, from `cursor().values[layer]`. */
export function labelOf(selected: unknown): bigint | undefined {
  let v = (selected as { value?: unknown } | undefined)?.value;
  if (typeof v === "object" && v !== null) v = (v as { value?: unknown; key?: unknown }).value ?? (v as { key?: unknown }).key;
  if (typeof v === "string" && /^\d+$/.test(v)) return BigInt(v);
  if (typeof v === "number" && Number.isInteger(v) && v >= 0) return BigInt(v);
  return undefined;
}
