/**
 * S3's ListObjectsV2 answer read without DOMParser, which workers lack
 * (Neuroglancer's own S3 listing uses it, so it fails in the chunk workers,
 * where data sources such as the Zarr Vectors plugin list).  Pure.
 */

/** S3's XML with its five entities decoded. */
function xmlText(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" })[e]!);
}

/** The common prefixes, keys and continuation token of one ListObjectsV2 page. */
export function parseListing(xml: string): { prefixes: string[]; keys: string[]; next?: string } {
  if (!/<ListBucketResult[\s>]/.test(xml)) throw new Error("Not an S3 listing");
  const all = (re: RegExp) => [...xml.matchAll(re)].map((m) => xmlText(m[1]));
  return {
    prefixes: all(/<CommonPrefixes>\s*<Prefix>([^<]*)<\/Prefix>/g),
    keys: all(/<Contents>\s*<Key>([^<]*)<\/Key>/g),
    next: all(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/g)[0],
  };
}

/** A ListObjectsV2 request for one level under `prefix` of the bucket at `bucketUrl` (ending in `/`). */
export function listingUrl(bucketUrl: string, prefix: string, token?: string): string {
  const query = new URLSearchParams({ "list-type": "2", prefix, delimiter: "/" });
  if (token !== undefined) query.set("continuation-token", token);
  return `${bucketUrl}?${query}`;
}
