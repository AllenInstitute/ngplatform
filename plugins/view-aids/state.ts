/**
 * What the view aids keep in the workspace (each scene's own, in the link,
 * undoable): the cube and labels switches, what Hide graphics turned off
 * (to put back exactly), the bookmarks and whether their pictures are
 * folded away.  Everything added since the first version is optional, so old
 * links read as they did and older builds read new ones.
 */
import { type Camera, readCamera } from "./camera.js";

export interface Bookmark {
  id: string;
  name: string;
  /** A small picture of the 3-D view (a data URL). */
  thumbnail?: string;
  camera: Camera;
  /** Which layers were shown (by name), when the bookmark brings that back too; layers it does not name are left as they are. */
  layers?: Record<string, boolean>;
}

/** Neuroglancer's switches Hide graphics turns off. */
export const GRAPHICS = ["showAxisLines", "showDefaultAnnotations", "showScaleBar"] as const;
export type GraphicsKey = (typeof GRAPHICS)[number];

export interface Saved {
  cube: boolean;
  labels: boolean;
  /** While graphics are hidden: what each of Neuroglancer's switches was before. */
  hidden?: Record<GraphicsKey, boolean>;
  bookmarks: Bookmark[];
  /** The bookmarks' pictures folded away, their controls left. */
  folded?: true;
}

/** Pictures' size, pixels (shown at 96 × 60). */
export const THUMB = { width: 160, height: 100 };

/** Reads the saved state, whatever an older version (or nothing) left. */
export function readSaved(raw: unknown): Saved {
  const r = (raw ?? {}) as Partial<Record<keyof Saved, unknown>>;
  const saved: Saved = {
    cube: r.cube !== false,
    labels: r.labels !== false,
    bookmarks: [],
  };
  if (r.hidden !== null && typeof r.hidden === "object") {
    const h = r.hidden as Record<string, unknown>;
    saved.hidden = Object.fromEntries(GRAPHICS.map((k) => [k, h[k] !== false])) as Record<GraphicsKey, boolean>;
  }
  if (Array.isArray(r.bookmarks)) {
    for (const b of r.bookmarks as Record<string, unknown>[]) {
      if (b === null || typeof b !== "object" || typeof b.id !== "string") continue;
      saved.bookmarks.push({
        id: b.id,
        name: typeof b.name === "string" ? b.name : "View",
        ...(typeof b.thumbnail === "string" && b.thumbnail.startsWith("data:image/") ? { thumbnail: b.thumbnail } : {}),
        camera: readCamera(b.camera),
        ...(readLayers(b.layers) ?? {}),
      });
    }
  }
  if (r.folded === true) saved.folded = true;
  return saved;
}

function readLayers(raw: unknown): { layers: Record<string, boolean> } | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return { layers: Object.fromEntries(Object.entries(raw).filter((e): e is [string, boolean] => typeof e[1] === "boolean")) };
}

type StateLayer = Record<string, unknown>;

/** Which of a state's layers are shown, by name. */
export function layersShown(layers: unknown): Record<string, boolean> {
  return Object.fromEntries((Array.isArray(layers) ? (layers as StateLayer[]) : []).filter((l) => l.archived !== true).map((l) => [String(l.name), l.visible !== false]));
}

/** Shows and hides a state's layers as `shown` says; those it does not name stay as they are. */
export function showLayers(layers: unknown, shown: Record<string, boolean>): void {
  if (!Array.isArray(layers)) return;
  for (const layer of layers as StateLayer[]) {
    const name = String(layer.name);
    if (!Object.hasOwn(shown, name) || (layer.visible !== false) === shown[name]) continue;
    if (shown[name]) delete layer.visible;
    else layer.visible = false;
  }
}

/** The list with the item `id` put before the one at `to` (counted in the list as it is; its length for the end). */
export function moved<T extends { id: string }>(list: readonly T[], id: string, to: number): T[] {
  const from = list.findIndex((x) => x.id === id);
  if (from < 0) return [...list];
  const out = [...list];
  const [item] = out.splice(from, 1);
  out.splice(Math.max(0, Math.min(out.length, to > from ? to - 1 : to)), 0, item);
  return out;
}

/** A name for a new bookmark: "View 1", "View 2"… the first not taken. */
export function nextName(bookmarks: readonly { name: string }[]): string {
  const taken = new Set(bookmarks.map((b) => b.name));
  let k = bookmarks.length + 1;
  while (taken.has(`View ${k}`)) k++;
  return `View ${k}`;
}

/** The state's values Hide graphics changes: all off. */
export function graphicsOff(): Record<GraphicsKey, boolean> {
  return Object.fromEntries(GRAPHICS.map((k) => [k, false])) as Record<GraphicsKey, boolean>;
}

/** Each of Neuroglancer's switches as the state has it (Neuroglancer's default, on, when not written). */
export function graphicsNow(part: (key: string) => unknown): Record<GraphicsKey, boolean> {
  return Object.fromEntries(GRAPHICS.map((k) => [k, part(k) !== false])) as Record<GraphicsKey, boolean>;
}
