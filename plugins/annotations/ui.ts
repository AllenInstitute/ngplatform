/**
 * Small pieces the Annotations tab's sections share: numbers with units,
 * file names and a CSV table (elements and controls: @ngplatform/sdk/dom).
 */
import { safeFileName } from "@ngplatform/sdk/dom";

// ------------------------------------------------------------- numbers

/** A number with about four significant figures, without a trailing exponent where it can do without. */
export function fmt(v: number, digits = 4): string {
  if (!Number.isFinite(v)) return "–";
  if (v === 0) return "0";
  const a = Math.abs(v);
  if (a >= 1e6 || a < 1e-3) return v.toExponential(digits - 1);
  return String(Number(v.toPrecision(digits)));
}

/** A length, an area or a volume in millimetres, and a length's unit: the kit's wording, as every other tool has it. */
export { lengthUnit, physicalText as physical } from "@ngplatform/sdk/format";

// --------------------------------------------------------------- files

/** A file name from a layer's or label's name. */
export const fileName = (name: string) => safeFileName(name, "annotations");
