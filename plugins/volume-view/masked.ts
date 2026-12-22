/**
 * Images shown through a mask (the Segmentation plugin's masks.ts): their layer reads a store this page makes, the
 * image with everything outside the mask hidden. What another tool needs to know of one:
 *
 * - its store's metadata (`ngplatform.masked`, {@link MaskedInfo}): the image under the mask, and the values the
 *   reader takes for 0 and 255, so that a render's contrast is the whole image's, not the masked part's;
 * - the image under the mask, by the masked store's address ({@link originalSource}), for what is kept by image
 *   (a colourmap tuned for it), and for a tool that wants its values as they are.
 */

/** In a masked store's root attributes, under `ngplatform.masked`. */
export interface MaskedInfo {
  /** The image under the mask, as the volume reader opens it. */
  of: string;
  /** Its values read as 0 and 255 for rendering. */
  range: [number, number];
}

/** Each masked store's address (ending in "/"), and the layer source of the image under it. */
const originals = new Map<string, { source: string; moved: boolean }>();

/** Records a masked store until the returned function is called. `moved`: its layer had moved the image from its own place. */
export function registerMasked(url: string, source: string, moved: boolean): () => void {
  originals.set(url, { source, moved });
  return () => void originals.delete(url);
}

/** The layer source of the image under the mask, when `source` (a layer's, or a store's address) is a masked store; `unmoved`: only if it lies where the masked one does by its own metadata. */
export function originalSource(source: string | undefined, unmoved = false): string | undefined {
  if (source === undefined || originals.size === 0) return undefined;
  for (const [url, o] of originals) if (`${source}/`.includes(url)) return unmoved && o.moved ? undefined : o.source;
  return undefined;
}

/** A root group's masked-image record, if it has one that can be used. */
export function maskedInfo(attributes: unknown): MaskedInfo | undefined {
  const m = (attributes as { ngplatform?: { masked?: Partial<MaskedInfo> } } | undefined)?.ngplatform?.masked;
  if (typeof m?.of !== "string" || !Array.isArray(m.range) || m.range.length !== 2 || !m.range.every(Number.isFinite) || m.range[0] >= m.range[1]) return undefined;
  return { of: m.of, range: [m.range[0], m.range[1]] };
}
