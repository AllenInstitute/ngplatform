/** Which image sources the volume view reads, kept apart from the readers so the main thread loads no decoders. */
import { precomputedUrl, signedAddress, webNiftiStore } from "@ngplatform/sdk/sources";
import { type Choices, choicesOf, withChoices, withoutChoices } from "@ngplatform/sdk/choices";
import { stepOf } from "@ngplatform/sdk/units";
import { needSignIn } from "./signed_reads.js";

export { precomputedUrl };

/** A store given to the reader as `precomputed:<url>` is a Neuroglancer precomputed image, `n5:<url>` an N5 pyramid; others are OME-Zarr. */
export const PRECOMPUTED = "precomputed:";
export const N5 = "n5:";

/** After a store's address, one step of its file in mm along x, y and z, for one that states no unit and was given one. */
const STEP = "#mm=";

/** After a store's address (before the step), which of its image's channels is meant, for a layer that shows one of several. */
const CHANNEL = "#c=";

/** A store's address, and what was said of it (`storeOf`), apart: the channel meant, the step of its file, and how it is to be read. */
export function withoutStep(address: string): { store: string; step?: [number, number, number]; channel?: number; choices?: Choices } {
  const { store, choices } = withoutChoices(address);
  const at = store.lastIndexOf(STEP);
  const rest = at === -1 ? store : store.slice(0, at);
  const c = rest.lastIndexOf(CHANNEL);
  return {
    store: c === -1 ? rest : rest.slice(0, c),
    ...(at !== -1 && { step: store.slice(at + STEP.length).split(",").map(Number) as [number, number, number] }),
    ...(c !== -1 && { channel: Number(rest.slice(c + CHANNEL.length)) }),
    ...(choices !== undefined && { choices }),
  };
}

/** The channel an image layer shows, as its state says (Neuroglancer makes a layer for each); undefined where it has none of its own. */
export function channelOf(spec: unknown): number | undefined {
  const { type, localDimensions, localPosition } = (spec ?? {}) as { type?: string; localDimensions?: object; localPosition?: number[] };
  if (type === "segmentation") return undefined;
  const at = Object.keys(localDimensions ?? {}).findIndex((n) => /^c['^]?$/.test(n));
  const position = at === -1 ? undefined : localPosition?.[at];
  return position !== undefined && position >= 0 ? Math.floor(position) : undefined;
}

/** A store's address with the step its layer's image was given, if its file states no unit. */
export function withStepOf(store: string, source: string | undefined): string {
  const step = stepOf(source);
  return withChoices(step === undefined ? store : `${store}${STEP}${step.mm.join(",")}`, choicesOf(source));
}

/** The OME-Zarr store an image layer's source names, as an http(s) URL; undefined for other formats. */
export function omeZarrUrl(source: string | undefined): string | undefined {
  if (source === undefined) return undefined;
  let url = source.trim();
  const scheme = /^(zarr2?|zarr3):\/\//i.exec(url);
  // `|zarr:`, `|zarr2:`, `|zarr3:` (not `|zarr-vectors:`).
  const pipe = /\|zarr[23]?(:[^|]*)?$/i.exec(url);
  if (scheme === null && pipe === null && !/\.ome\.zarr\/?$/i.test(url)) return undefined;
  if (scheme) url = url.slice(scheme[0].length);
  if (pipe) url = url.slice(0, pipe.index);
  return storeHttpUrl(url);
}

/** A store's address (http(s), gs:// or s3://, or this app's own path) as the http(s) URL a page reads it at, ending in "/"; undefined for others. */
export function storeHttpUrl(address: string): string | undefined {
  const url = address.replace(/^gs:\/\/([^/]+)\//, "https://storage.googleapis.com/$1/").replace(/^s3:\/\/([^/]+)\//, "https://$1.s3.amazonaws.com/");
  if (!/^https?:\/\//.test(url) && !url.startsWith("/")) return undefined;
  return url.endsWith("/") ? url : `${url}/`;
}

/**
 * The store the reader opens for an image layer: an OME-Zarr URL or `precomputed:<url>`; undefined for formats it does
 * not read.  A NIfTI on a web server is read as one of this computer is (`webNiftiStore`).  A private one is given at the address the app reads it at, its sign-in noted for the reads (./signed_reads.ts).
 * One whose file states no unit has the step the user gave after it, so what is kept by store is read again for another
 * (`withoutStep`; the volume reader takes it off).  With `spec`, the layer's state, the store of an OME-Zarr image has
 * the layer's own channel after it, which is then the one read.
 */
export function storeOf(source: string | undefined, spec?: unknown): string | undefined {
  const m = /^((?:zarr[23]?|n5|precomputed|nifti):\/\/)?(.+)$/i.exec(source?.trim() ?? "");
  if (m === null) return undefined;
  const { address, signIn } = signedAddress(m[2]);
  // (A NIfTI is fetched whole by the page, which goes signed in to Google's and Amazon's stores only.)
  if (/^nifti:/i.test(m[1] ?? "") && (signIn?.kind === "ngauth" || signIn?.kind === "middleauth")) return undefined;
  const store = storeAt(`${m[1] ?? ""}${address}`);
  if (store === undefined) return undefined;
  if (signIn !== undefined) needSignIn(signIn);
  if (store.startsWith(PRECOMPUTED)) return store;
  const channel = store.startsWith(N5) ? undefined : channelOf(spec);
  return withStepOf(channel === undefined ? store : `${store}${CHANNEL}${channel}`, source);
}

function storeAt(source: string): string | undefined {
  const pre = precomputedUrl(source);
  if (pre !== undefined) return PRECOMPUTED + pre;
  const n5 = n5Url(source);
  return n5 !== undefined ? N5 + n5 : (webNiftiStore(source) ?? omeZarrUrl(source));
}

/** The store an N5 source names (`n5://<url>`, or a path ending `.n5`), as an http(s) URL ending in "/"; else undefined. */
export function n5Url(source: string | undefined): string | undefined {
  if (source === undefined) return undefined;
  let url = source.trim();
  const scheme = /^n5:\/\//i.exec(url);
  const pipe = /\|n5(:[^|]*)?$/i.exec(url);
  if (scheme === null && pipe === null && !/\.n5\/?$/i.test(url)) return undefined;
  if (scheme) url = url.slice(scheme[0].length);
  if (pipe) url = url.slice(0, pipe.index);
  return storeHttpUrl(url);
}
