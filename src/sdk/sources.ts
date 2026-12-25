/** Recognising data sources by their URL, for plugins (light: no readers). */
import type { LayerTransform } from "./types.js";

/** Finds, in a source, the address of a file the page made itself (`workspace.local.open` with `derived`). */
export { DERIVED_LOCAL } from "../core/workspace.js";

/** The http(s) URL, ending in "/", of a `precomputed://` source; undefined for other sources. */
export function precomputedUrl(source: string | undefined): string | undefined {
  const m = /^precomputed:\/\/(.+)$/i.exec(source?.trim() ?? "");
  if (m === null) return undefined;
  let url = m[1].replace(/\|.*$/, "");
  url = url.replace(/^gs:\/\/([^/]+)\/?/, "https://storage.googleapis.com/$1/").replace(/^s3:\/\/([^/]+)\/?/, "https://$1.s3.amazonaws.com/");
  if (!/^https?:\/\//.test(url)) return undefined;
  return url.endsWith("/") ? url : `${url}/`;
}

/**
 * The address a page fetches a Cloud Storage object at: a bucket's own
 * (`https://storage.googleapis.com/<bucket>/<object>`) as the JSON API's,
 * which answers pages from any origin, as Neuroglancer reads `gs://`; the
 * bucket's own address answers only origins its CORS settings name, and a
 * bucket with none (most) refuses every page ("Failed to fetch"). Other
 * addresses are unchanged.
 */
export function gcsReadable(url: string): string {
  const m = /^https:\/\/storage\.googleapis\.com\/([^/?#]+)\/([^?#]+)$/.exec(url);
  if (m === null || m[1] === "storage") return url;
  return `https://storage.googleapis.com/storage/v1/b/${m[1]}/o/${encodeURIComponent(decodeURIComponent(m[2]))}?alt=media`;
}

/**
 * A layer's first source as a URL, whatever form its spec gives it in (a
 * string, a list, `{ url }`).  None for a layer bent as it is viewed
 * ("transformSource"): the data behind the address is not where the layer
 * shows it, so a tool that read it would measure another place.
 */
export function layerSourceUrl(spec: unknown): string | undefined {
  const source = (spec as { source?: unknown } | undefined)?.source;
  const first = Array.isArray(source) ? source[0] : source;
  if ((first as { transformSource?: unknown } | undefined)?.transformSource !== undefined) return undefined;
  if (typeof first === "string") return first;
  const url = (first as { url?: unknown } | undefined)?.url;
  return typeof url === "string" ? url : undefined;
}

/** The local entry (src/virtual/local_data.ts) whose files are those of the web, each at its own address. */
export const WEB_FILES = "web";

/**
 * The store a NIfTI on a web server is read as: `nifti://https://…/a.nii.gz`, which Neuroglancer reads by itself, at an
 * address under this app's local ones, where it is read as a NIfTI of this computer is.  Undefined for other sources, and
 * for an address with a query or a sign-in.
 */
export function webNiftiStore(source: string | undefined, base: string = defaultBase()): string | undefined {
  const m = /^nifti:\/\/((?:https?|gs|s3):\/\/[^?#|]+\.nii(?:\.gz)?)$/i.exec(source?.trim() ?? "");
  if (m === null) return undefined;
  const url = m[1].replace(/^gs:\/\/([^/]+)\//, "https://storage.googleapis.com/$1/").replace(/^s3:\/\/([^/]+)\//, "https://$1.s3.amazonaws.com/");
  return `${base}local/${WEB_FILES}/${url.split("/").map(encodeURIComponent).join("/")}/`;
}

/** The sign-in a data source's reads need, as its URL's scheme says. */
export type SourceSignInNeed = { kind: "google" } | { kind: "aws" } | { kind: "middleauth"; app: string } | { kind: "ngauth"; server: string; bucket: string };

/**
 * A store's address with a sign-in in its scheme, as the app reads it, and
 * the sign-in its reads need: `gs+google://` and `s3+aws://` through the
 * app's own signed-in routes under `base` (`gcs-google/` and `s3-aws/`),
 * `gs+ngauth+https://server/bucket/…` and `middleauth+https://…` at their
 * plain address.  Any other address is as it was.
 */
export function signedAddress(address: string, base: string = defaultBase()): { address: string; signIn?: SourceSignInNeed } {
  let g: RegExpExecArray | null;
  if ((g = /^gs\+google:\/\/(.+)$/.exec(address)) !== null) return { address: `${base}gcs-google/${g[1]}`, signIn: { kind: "google" } };
  if ((g = /^s3\+aws:\/\/(.+)$/.exec(address)) !== null) return { address: `${base}s3-aws/${g[1]}`, signIn: { kind: "aws" } };
  if ((g = /^gs\+ngauth\+(https?:\/\/[^/]+)\/([^/]+)\/?(.*)$/.exec(address)) !== null) {
    return { address: `https://storage.googleapis.com/${g[2]}/${g[3]}`, signIn: { kind: "ngauth", server: g[1], bucket: g[2] } };
  }
  if ((g = /^middleauth\+(https?:\/\/.+)$/.exec(address)) !== null) return { address: g[1], signIn: { kind: "middleauth", app: new URL(g[1]).origin } };
  return { address };
}

/**
 * Where a segmentation's meshes are read from: `volume`, the volume's
 * http(s) URL ending in "/" (`graphene+https://…/` for a graphene one,
 * whose manifests come from its meshing server), and the sign-in its reads
 * need, if any.  For `precomputed://` and `graphene://` sources, with the
 * sign-in schemes Neuroglancer takes (`signedAddress`).  Undefined for
 * other sources.
 */
export function meshSourceOf(source: string | undefined, base: string = defaultBase()): { volume: string; signIn?: SourceSignInNeed } | undefined {
  const m = /^(precomputed|graphene):\/\/(.+)$/i.exec(source?.trim() ?? "");
  if (m === null) return undefined;
  const graphene = m[1].toLowerCase() === "graphene";
  const { address, signIn } = signedAddress(m[2].replace(/\|.*$/, ""), base);
  let url = address.replace(/^gs:\/\/([^/]+)\/?/, "https://storage.googleapis.com/$1/").replace(/^s3:\/\/([^/]+)\/?/, "https://$1.s3.amazonaws.com/");
  if (!/^https?:\/\//.test(url)) return undefined;
  if (!url.endsWith("/")) url = `${url}/`;
  return { volume: graphene ? `graphene+${url}` : url, ...(signIn ? { signIn } : {}) };
}

/** The app's base URL (where its signed-in routes are), or none outside a page. */
function defaultBase(): string {
  const href = (globalThis as { location?: { href?: string } }).location?.href;
  return href === undefined ? "/" : new URL(".", href).href;
}

/** A layer's own axes by the names its file gives them, in Neuroglancer's order of them; by Neuroglancer's names where the file does not say which are x, y and z. */
export function fileAxes({ input }: { input: Pick<LayerTransform["input"], "names" | "stored"> }): string[] {
  const plain = (names: string[]) => names.map((n) => n.replace(/['^]$/, "").toLowerCase());
  const stored = plain(input.stored ?? []);
  return ["x", "y", "z"].every((n) => stored.includes(n)) ? stored : plain(input.names);
}
