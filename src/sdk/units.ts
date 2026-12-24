/**
 * Units of length by name, for every reader of an image's or a store's own metadata.  The runner has the same table
 * (runner/ngplatform_render/units.py); runner/tests/data/reader_vectors.json holds it for both sides' tests.
 */
import type { ViewerApi } from "./types.js";

/** SI prefixes: as spelled out (OME-NGFF), as a symbol (N5), and the power of ten. */
const PREFIXES: [string, string, number][] = [
  ["yotta", "Y", 24],
  ["zetta", "Z", 21],
  ["exa", "E", 18],
  ["peta", "P", 15],
  ["tera", "T", 12],
  ["giga", "G", 9],
  ["mega", "M", 6],
  ["kilo", "k", 3],
  ["hecto", "h", 2],
  ["deca", "da", 1],
  ["", "", 0],
  ["deci", "d", -1],
  ["centi", "c", -2],
  ["milli", "m", -3],
  ["micro", "\u00b5", -6],
  ["nano", "n", -9],
  ["pico", "p", -12],
  ["femto", "f", -15],
  ["atto", "a", -18],
  ["zepto", "z", -21],
  ["yocto", "y", -24],
];

const OTHERS = { angstrom: 1e-7, inch: 25.4, foot: 304.8, yard: 914.4, mile: 1609344, parsec: 3.085677581491367e19 };

/** The names OME-NGFF lists for a space axis's unit: the only ones to write in OME metadata. */
export const OME_LENGTHS: readonly string[] = [...PREFIXES.map(([long]) => `${long}meter`), ...Object.keys(OTHERS)];

/** Millimetres in one of each unit of length. */
export const UNIT_MM: Readonly<Record<string, number>> = {
  ...Object.fromEntries(PREFIXES.flatMap(([long, symbol, power]) => [`${long}meter`, `${symbol}m`].map((name) => [name, Number(`1e${power + 3}`)]))),
  ...OTHERS,
  um: 1e-3,
  // µ is written as the micro sign (above) or the Greek letter, which look the same; so are Å and the Ångström sign.
  "\u03bcm": 1e-3,
  micron: 1e-3,
  microns: 1e-3,
  "\u00c5": 1e-7,
  "\u212b": 1e-7,
};

/**
 * Millimetres in one `unit`: a symbol as written (Mm is not mm), a name spelled out in any case.  Undefined for a name
 * that is not a unit of length known here.
 */
export function knownUnitMm(unit: string): number | undefined {
  const name = Object.hasOwn(UNIT_MM, unit) ? unit : unit.toLowerCase();
  return Object.hasOwn(UNIT_MM, name) && (name === unit || name.length > 3) ? UNIT_MM[name] : undefined;
}

/** As {@link knownUnitMm}; for another name an error, `what` saying what is in it (a store's address and axis). */
export function unitMm(unit: string, what: string): number {
  const mm = knownUnitMm(unit);
  if (mm === undefined) throw new Error(`${what} is in "${unit}", which is not a unit of length known here (such as millimeter, micrometer or nm), so its size cannot be told`);
  return mm;
}

// ------------------------------------------------ images that state no unit

/**
 * Before a length is measured or saved: asks for the unit of each image that
 * states none (`ViewerApi.askUnit`).  Undefined when every length can
 * already be told, so that nothing waits; else true once they can.
 */
export function askUnit(viewer: Pick<ViewerApi, "hasUnit" | "askUnit">, layers?: readonly string[]): Promise<boolean> | undefined {
  return viewer.hasUnit?.(layers) === false ? viewer.askUnit?.(layers) : undefined;
}

/** What one step of an image's own file is, for an image whose file states no unit. */
interface Step {
  /** In mm along x, y and z: as the user said, or as Neuroglancer shows it until they do. */
  mm: readonly [number, number, number];
  /** What the readers here take it for by themselves, in mm: 1, or a micrometre for an N5 image. */
  taken: number;
}

/** By the image's address, as its layer has it.  The page's alone: a worker is told with the store's address (plugins/volume-view/sources.ts). */
const steps = new Map<string, Step>();
const stepKey = (source: string) => source.trim().replace(/\/+$/, "");

/** Notes a file's step (src/platform/image_units.ts); undefined: nobody has said. */
export function noteStep(source: string, step: Step | undefined): void {
  if (step === undefined) steps.delete(stepKey(source));
  else steps.set(stepKey(source), step);
}

export function stepOf(source: string | undefined): Step | undefined {
  return source === undefined ? undefined : steps.get(stepKey(source));
}
