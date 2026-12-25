/**
 * The looks the panel offers (a few settings made together, by a plain
 * name), what it says of each kind of layer, and what x, y and z are called.
 * Pure.
 */
import type { LayerTransform } from "@ngplatform/sdk";
import type { StoreInfo } from "./client.js";
import type { LayerStyle } from "./style.js";

/** The settings a layer has: an image's splats, or a store's lines, points or mesh. */
export type SettingsKind = "splats" | "lines" | "points" | "mesh";

export interface Look {
  id: string;
  name: string;
  /** What it is good for, in a line. */
  about: string;
  set: Partial<LayerStyle>;
}

/** What every look sets, unless it says otherwise. */
const BASE: Partial<LayerStyle> = { exposure: 0, sharpness: 0.5, bloom: 0, toneMap: "aces-hue", autoBrightness: true };

const NAMES: Record<Exclude<SettingsKind, "splats">, { solid: string; glow: string; tubes: string; deep: string }> = {
  lines: { solid: "Solid tubes", glow: "Light adds up where lines crowd, so dense bundles stand out.", tubes: "Shaded tubes; the nearest hides what is behind it. Shows shape.", deep: "Thin and faint, over everything: deep bundles show through what is in front of them." },
  points: { solid: "Solid dots", glow: "Light adds up where points crowd, so dense places stand out.", tubes: "Shaded balls; the nearest hides what is behind it.", deep: "Small and faint, over everything: what is deep shows through what is in front of it." },
  mesh: { solid: "Solid", glow: "A lit shell, brighter at its edges and folds.", tubes: "Shaded, opaque; the nearest hides what is behind it.", deep: "Faint, over everything: what is deep shows through what is in front of it." },
};

/** The looks for a kind of layer; the first is what a new layer starts with. */
export function looksFor(kind: SettingsKind): Look[] {
  if (kind === "splats") {
    return [
      { id: "cloud", name: "Cloud", about: "Dense tissue hides what is behind it, as a cloud does.", set: { ...BASE, blending: "emission", absorption: 0.3 } },
      { id: "glow", name: "Glow", about: "Light adds up through the whole image, as in an X-ray.", set: { ...BASE, blending: "glow" } },
    ];
  }
  const n = NAMES[kind];
  return [
    { id: "glow", name: "Glow", about: n.glow, set: { ...BASE, blending: "cover", width: 2, glowDepth: 0.02 } },
    { id: "solid", name: n.solid, about: n.tubes, set: { ...BASE, blending: "solid", width: 2 } },
    { id: "deep", name: "See through", about: n.deep, set: { ...BASE, blending: "cover-through", width: 1.5, exposure: -1, glowDepth: 0.2 } },
  ];
}

/** The look a style is: told by how its light combines (width and brightness are the person's to change). */
export function lookOfStyle(style: LayerStyle, kind: SettingsKind): Look | undefined {
  return looksFor(kind).find((l) => l.set.blending === style.blending);
}

/** What drawing a layer here gives, said while it is off. */
export const GIVES: Record<SettingsKind, string> = {
  lines: "Smooth lines whose light adds up, so dense bundles stand out from single lines.",
  points: "Soft dots whose light adds up, so dense places stand out.",
  mesh: "Smooth surfaces lit from where you look, as a glowing shell or solid.",
  splats: "The image as a cloud of soft spots, one for every few voxels.",
};

/** x, y and z in anatomical words, for coordinates in RAS. */
export const RAS_AXES = ["left–right", "front–back", "up–down"];

/** Streamline files the app reads into RAS millimetres, whatever they hold. */
const RAS_FILES = /\.(trk|tck|trx|tt|niml\.tract)(\.gz)?(\/|\||$)/i;

/**
 * What x, y and z are called, when it is known: the store says its
 * coordinates are RAS (or it is a tractography file), and the layer has not
 * been moved from where the store puts itself.
 */
export function axisWords(info: StoreInfo | undefined, source: string | undefined, transform: LayerTransform | undefined): string[] | undefined {
  if (!(info?.space?.toUpperCase().startsWith("RAS") || (source !== undefined && RAS_FILES.test(source)))) return undefined;
  if (transform === undefined || !["x", "y", "z"].every((a) => transform.output.names.includes(a))) return undefined;
  const { matrix, defaultMatrix } = transform;
  return matrix.every((v, i) => Math.abs(v - defaultMatrix[i]) < 1e-6) ? RAS_AXES : undefined;
}
