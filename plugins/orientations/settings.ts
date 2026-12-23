/**
 * The plugin's settings as the workspace keeps them, and how an image is
 * read: what the person set, else what the file says, else a guess, which
 * is said to be one.
 */
import type { Normalise, OrientationKind } from "./glyphs.js";
import type { Opened } from "./reader.js";
import { lmaxOf, SH_BASES, type ShBasis } from "./sh.js";
import { TENSOR_ORDERS, type TensorOrder } from "./tensor.js";

export interface Saved {
  /** Glyphs drawn or not; unset: drawn where an image plausibly holds directions (./probe.ts). */
  on?: boolean;
  /**
   * An image not yet given colours of its own gets a map made from its data
   * behind the glyphs.  Unset in workspaces saved before there was one: they
   * open as they were.
   */
  autoBackground: boolean;
  /** The image layer read; the first that has orientations when unset or gone. */
  layer?: string;
  kind: "auto" | OrientationKind;
  basis: "auto" | ShBasis;
  tensorOrder: "auto" | TensorOrder;
  frame: "auto" | "voxel" | "world";
  flips: [boolean, boolean, boolean];
  normalise: Normalise;
  tensorGlyph: "ellipsoid" | "line";
  /** Spherical harmonics as ODF shapes, or as lines along their peaks. */
  shGlyph: "odf" | "peaks";
  /** A glyph's size: 1 fills its voxel. */
  size: number;
  /** Glyphs at least this many pixels apart: the level is the finest that keeps them so. */
  spacing: number;
  /** At most this many glyphs in a view (a coarser level, or none, beyond). */
  maxGlyphs: number;
  /** Glyphs less anisotropic than this (GFA, FA) are left out. */
  minAnisotropy: number;
  show2d: boolean;
  show3d: boolean;
}

const KINDS: OrientationKind[] = ["sh", "tensor", "vector", "peaks"];

export function readSaved(raw: unknown): Saved {
  const s = (raw ?? {}) as Partial<Saved>;
  const pick = <T extends string>(v: unknown, options: readonly T[], fallback: T): T => (options.includes(v as T) ? (v as T) : fallback);
  const flips = Array.isArray(s.flips) && s.flips.length === 3 ? (s.flips.map((f) => f === true) as [boolean, boolean, boolean]) : [false, false, false];
  const num = (v: unknown, lo: number, hi: number, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback);
  return {
    ...(typeof s.on === "boolean" ? { on: s.on } : {}),
    autoBackground: raw === undefined || raw === null || s.autoBackground === true,
    layer: typeof s.layer === "string" ? s.layer : undefined,
    kind: pick(s.kind, ["auto", ...KINDS], "auto"),
    basis: pick(s.basis, ["auto", ...SH_BASES.map(([b]) => b)], "auto"),
    tensorOrder: pick(s.tensorOrder, ["auto", ...TENSOR_ORDERS.map(([o]) => o)], "auto"),
    frame: pick(s.frame, ["auto", "voxel", "world"], "auto"),
    flips: flips as [boolean, boolean, boolean],
    normalise: pick(s.normalise, ["minmax", "max", "none"], "minmax"),
    tensorGlyph: pick(s.tensorGlyph, ["ellipsoid", "line"], "ellipsoid"),
    shGlyph: pick(s.shGlyph, ["odf", "peaks"], "odf"),
    size: num(s.size, 0.2, 3, 0.85),
    spacing: num(s.spacing, 4, 200, 24),
    maxGlyphs: num(s.maxGlyphs, 100, 50000, 8000),
    minAnisotropy: num(s.minAnisotropy, 0, 1, 0),
    show2d: s.show2d !== false,
    show3d: s.show3d !== false,
  };
}

/** What the data is, from the settings, the store's own attributes and the number of components. */
export function resolveKind(saved: Pick<Saved, "kind">, opened: Pick<Opened, "metadata">, components: number): OrientationKind {
  if (saved.kind !== "auto") return saved.kind;
  const said = opened.metadata?.type;
  if (said !== undefined && KINDS.includes(said)) return said;
  if (components === 3) return "vector";
  if (components === 6) return "tensor";
  if (lmaxOf(components) !== undefined) return "sh";
  return "peaks";
}

/** The basis a store's attributes name, if they do. */
function saidBasis(opened: Pick<Opened, "metadata">): ShBasis | undefined {
  const m = opened.metadata;
  const said = String(m?.basis ?? "").toLowerCase();
  if (said.startsWith("tournier") || said === "mrtrix" || said === "mrtrix3") return m?.legacy === true ? "tournier07-legacy" : "tournier07";
  if (said.startsWith("descoteaux") || said === "dipy") return m?.legacy === false ? "descoteaux07" : "descoteaux07-legacy";
  return undefined;
}

export function resolveBasis(saved: Pick<Saved, "basis">, opened: Pick<Opened, "metadata">): ShBasis {
  return saved.basis !== "auto" ? saved.basis : (saidBasis(opened) ?? "descoteaux07-legacy");
}

/** The tensor order a store's attributes name, or a NIfTI's intent (symmetric matrix: its lower triangle by rows, DIPY's), if they do. */
function saidOrder(opened: Pick<Opened, "metadata" | "nifti">): TensorOrder | undefined {
  const said = String(opened.metadata?.order ?? "");
  if (said === "dipy" || said === "mrtrix" || said === "fsl") return said;
  return opened.nifti?.intent === 1005 ? "dipy" : undefined;
}

/** The tensors' component order: the setting, else what the file says, else FSL's. */
export function resolveTensorOrder(saved: Pick<Saved, "tensorOrder">, opened: Pick<Opened, "metadata" | "nifti">): TensorOrder {
  return saved.tensorOrder !== "auto" ? saved.tensorOrder : (saidOrder(opened) ?? "fsl");
}

function saidFrame(opened: Pick<Opened, "metadata">): "voxel" | "world" | undefined {
  const said = opened.metadata?.frame;
  return said === "voxel" || said === "world" ? said : undefined;
}

export function resolveFrame(saved: Pick<Saved, "frame">, opened: Pick<Opened, "metadata">, basis: ShBasis, kind: OrientationKind): "voxel" | "world" {
  // MRtrix writes directions in world (scanner) space; DIPY and FSL along the voxel axes.
  return saved.frame !== "auto" ? saved.frame : (saidFrame(opened) ?? (kind === "sh" && basis.startsWith("tournier") ? "world" : "voxel"));
}

const PROGRAMS: Record<TensorOrder, string> = { fsl: "FSL", dipy: "DIPY", mrtrix: "MRtrix" };
const BASIS_WORDS: Record<ShBasis, string> = {
  "descoteaux07-legacy": "DIPY's basis (descoteaux07 legacy)",
  descoteaux07: "the descoteaux07 basis",
  tournier07: "MRtrix's basis (tournier07)",
  "tournier07-legacy": "MRtrix 0.2's basis",
};

/** An order's or a basis's name, in words. */
export const readingWords = (reading: TensorOrder | ShBasis): string => (reading in PROGRAMS ? `${PROGRAMS[reading as TensorOrder]}'s order` : BASIS_WORDS[reading as ShBasis]);

/** How an image is read, in words, and which of it was assumed (neither the file nor the person said so). */
export function describeReading(saved: Saved, opened: Pick<Opened, "metadata" | "nifti">, components: number): { what: string; how: string; assumed: string[] } {
  const kind = resolveKind(saved, opened, components);
  const basis = resolveBasis(saved, opened);
  const order = resolveTensorOrder(saved, opened);
  const frame = resolveFrame(saved, opened, basis, kind);
  const assumed: string[] = [];
  // Three values are a vector and 15, 28, 45 … harmonics; six could be either.
  if (saved.kind === "auto" && opened.metadata?.type === undefined && components === 6 && opened.nifti?.intent !== 1005) assumed.push("tensors");
  if (kind === "tensor" && saved.tensorOrder === "auto" && saidOrder(opened) === undefined) assumed.push("the order of their values");
  if (kind === "sh" && saved.basis === "auto" && saidBasis(opened) === undefined) assumed.push("the basis");
  if (saved.frame === "auto" && saidFrame(opened) === undefined) assumed.push("the axes");
  const what =
    kind === "sh"
      ? `Spherical harmonics of order ${lmaxOf(components) ?? "?"}, ${components} values`
      : kind === "tensor"
        ? "Diffusion tensors"
        : kind === "vector"
          ? "Vectors, one per voxel"
          : `Peaks, ${Math.floor(components / 3)} per voxel`;
  const flipped = ["x", "y", "z"].filter((_, k) => saved.flips[k]);
  const how = [
    ...(kind === "tensor" ? [`in ${PROGRAMS[order]}'s order`] : kind === "sh" ? [`in ${BASIS_WORDS[basis]}`] : []),
    frame === "voxel" ? "along the image's own axes" : "along the scanner's axes",
    ...(flipped.length > 0 ? [`${flipped.join(" and ")} mirrored`] : []),
  ].join(", ");
  return { what, how, assumed };
}
