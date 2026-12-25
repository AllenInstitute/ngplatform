/**
 * What Neuroglancer keeps by address, and how to have it read again.
 *
 * Its chunk manager keeps the sources of images' pieces, and every
 * description (metadata) it read, by keys that contain their addresses.  A
 * description that could not be read is kept as well, as a failure, for as
 * long as the page is open: opening the layer again gives the same error
 * without a request.  So a server that was away, or data that needed
 * permission, stays failed until it is forgotten here.
 */

import { readAt } from "../core/image_address.js";

export { readAt };

/** An entry: the source of an image's pieces (with `invalidateCache`), or something read once (with `value`, a function). */
export interface Kept {
  value?: unknown;
  invalidateCache?(): void;
  addRef(): void;
  dispose(): void;
}

/** A layer's data source: what this needs of Neuroglancer's LayerDataSource.  Setting `spec` opens it. */
export interface OpenedSource<Spec extends { url: string } = { url: string }> {
  spec: Spec;
  readonly loadState: { error?: unknown } | undefined;
}

export function keptBy(chunkManager: { memoize: unknown }): Map<string, Kept> {
  return (chunkManager.memoize as { map: Map<string, Kept> }).map;
}

/**
 * Opens again, each in its own layer, the sources that failed to load and
 * whose address contains `within`; the other layers, and the order of the
 * axes, stay as they are.  Returns how many were opened again.
 */
export function reopenFailed<Spec extends { url: string }>(sources: readonly OpenedSource<Spec>[], kept: Map<string, Kept>, within = ""): number {
  const failed = sources.filter((s) => s.loadState?.error !== undefined && s.spec.url.includes(within));
  // All forgotten before any is opened: layers of one image share what is read.
  for (const at of new Set(failed.map((s) => readAt(s.spec.url)))) {
    for (const [key, entry] of [...kept]) if (typeof entry.value === "function" && key.includes(at)) kept.delete(key);
  }
  for (const s of failed) s.spec = { ...s.spec };
  return failed.length;
}

/** Reads the pieces of the images whose address contains `url` again: those shown, and those that failed. */
export function readAgain(kept: Map<string, Kept>, url: string): void {
  // A volume's sources (all its levels) are found by the store's address in their keys.
  // Each is held a moment: the worker answers an invalidation with an
  // update, and a source let go before it arrives (a level scrolled out
  // of view) would leave Neuroglancer an update for nothing.
  for (const [key, source] of kept) {
    if (!key.includes(url) || source.invalidateCache === undefined) continue;
    source.addRef();
    source.invalidateCache();
    setTimeout(() => source.dispose(), 2000);
  }
}

/** Opens the sources at `url` again in their layers, descriptions and all: how the image is read has changed. */
export function reopen<Spec extends { url: string }>(sources: readonly OpenedSource<Spec>[], kept: Map<string, Kept>, url: string): number {
  const at = readAt(url);
  const theirs = sources.filter((s) => readAt(s.spec.url) === at);
  for (const [key, entry] of [...kept]) if (typeof entry.value === "function" && key.includes(at)) kept.delete(key);
  readAgain(kept, at);
  for (const s of theirs) s.spec = { ...s.spec };
  return theirs.length;
}
