/** Where an image is, by its layer's source: the same for every way of writing it. */

/** The address a source's files are kept under: zarr3://http://host/a.zarr/ and http://host/a.zarr/|zarr3: are both http://host/a.zarr. */
export function readAt(source: string): string {
  return source
    .replace(/^[a-z][a-z0-9+.-]*:\/\/(?=[a-z][a-z0-9+.-]*:\/\/)/i, "")
    .replace(/\|.*$/s, "")
    .replace(/\/+$/, "");
}

/**
 * Where an image, or a piece of one, is, however it is written: a layer's
 * source (`zarr3://gs://bucket/…`, `s3+aws://…|zarr2:`) and the address its
 * files are read at (Cloud Storage's JSON API, a bucket's own host).
 */
export function addressOf(source: string): string {
  let url = readAt(source)
    .replace(/[?#].*$/s, "")
    .replace(/^gs\+ngauth\+https?:\/\/[^/]+\//, "gs://")
    .replace(/^(gs|s3)\+[a-z]+:\/\//, "$1://")
    .replace(/^middleauth\+/, "")
    .replace(/^https:\/\/storage\.googleapis\.com\/storage\/v1\/b\/([^/]+)\/o\//, "gs://$1/")
    .replace(/^https:\/\/storage\.googleapis\.com\//, "gs://")
    .replace(/^https:\/\/([^/]+)\.s3(\.[a-z0-9-]+)?\.amazonaws\.com\//, "s3://$1/")
    .replace(/^https:\/\/s3(\.[a-z0-9-]+)?\.amazonaws\.com\//, "s3://");
  try {
    url = decodeURIComponent(url);
  } catch {
    // Not encoded: as it is.
  }
  return url.replace(/\/+$/, "");
}
