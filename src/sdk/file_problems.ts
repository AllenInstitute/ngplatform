/**
 * How what is wrong with a file on this computer reaches whoever reads the
 * store made from it: in a header of the answer (422), from the worker that
 * reads the file, through the service worker, to the page or a reader of its.
 */
import type { Problem } from "./data_problems.js";

const HEADER = "x-ngplatform-problem";

/** The header of an answer that says what is wrong. */
export const problemHeader = (problem: unknown): Record<string, string> => (problem === undefined ? {} : { [HEADER]: encodeURIComponent(JSON.stringify(problem)) });

const FILE = /^.*\/local\/[^/]+\/.*?\.(nii|nii\.gz|hdr|mg[hz]|npy|nrrd|nhdr|mh[ad]|mif|mif\.gz|mih|head|mnc|mnc\.gz|mrcs?|rec|st|ali|map|h5|hdf5|he5|nwb|ims|hdfimage|tiff?|vfilter)(~labels)?(?=\/)/i;

/** The store made from a file on this computer that an address is of, or is in; undefined for any other. */
export const madeFromFile = (address: string): string | undefined => FILE.exec(address.endsWith("/") ? address : `${address}/`)?.[0];

/** What an answer says is wrong with the file it was to be read from; undefined when it says nothing, or comes from elsewhere. */
export function problemIn(address: string, response: Response): Problem | undefined {
  const text = madeFromFile(address) === undefined ? null : response.headers.get(HEADER);
  if (text === null) return undefined;
  try {
    const problem = JSON.parse(decodeURIComponent(text)) as Problem;
    return typeof problem?.code === "string" ? problem : undefined;
  } catch {
    return undefined;
  }
}
