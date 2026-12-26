/**
 * How what is wrong with a file on this computer reaches whoever reads the
 * store made from it: in a header of the answer (422), from the worker that
 * reads the file, through the service worker, to the page or a reader of its.
 */
import { type Problem, problemOf } from "./data_problems.js";

const HEADER = "x-ngplatform-problem";

/** The header of an answer that says what is wrong. */
export const problemHeader = (problem: unknown): Record<string, string> => (problem === undefined ? {} : { [HEADER]: encodeURIComponent(JSON.stringify(problem)) });

/** The kinds of file on this computer that are read as stores: images, then streamlines, surfaces, points and graphs. */
const KINDS = [
  "nii|nii\\.gz|hdr|mg[hz]|npy|nrrd|nhdr|mh[ad]|mif|mif\\.gz|mih|head|mnc|mnc\\.gz|mrcs?|rec|st|ali|map|h5|hdf5|he5|nwb|ims|hdfimage|tiff?|ptiff?|svs|ndpi|vfilter",
  "trk|tck|trx|tt|tt\\.gz|tract|vt[kp]|obj|stl|ply|gii|mz3|swc|csv|tsv|xyz|las|laz|parquet|feather|arrow|graphml|h5ad|vbent",
].join("|");
const FILE = new RegExp(`^.*\\/local\\/[^/]+\\/.*?\\.(${KINDS})(~labels)?(?=\\/)`, "i");

/** What an error says when a file's bytes ran out, or do not unpack, in the words of each browser; not one for want of memory. */
const DAMAGE = /^$|outside the bounds|out of (range|bounds)|start offset|should be a multiple|invalid (typed )?array( buffer)? length|compressed (input|data)|corrupt|incorrect (header|data)|unexpected end|invalid character|not correctly encoded/i;

/**
 * What is wrong with a file on this computer that could not be read: as its
 * reader says; or, where `error` is of no more than bytes that ran out or do
 * not unpack, what the file itself shows.  Undefined for any other error.
 */
export async function faultOf(error: unknown, file: Blob & { name: string }): Promise<Problem | undefined> {
  const where = file.name;
  if (file.size === 0) return { code: "file-empty", where };
  const said = problemOf(error);
  if (said !== undefined) return said;
  const start = await file.slice(0, 256).text().catch(() => "");
  if (/^\ufeff?\s*<(!doctype html|html)\b/i.test(start)) return { code: "web-page", where };
  const { name, message } = (error ?? {}) as Partial<Error>;
  return /^(Range|Type|InvalidCharacter)Error$/.test(name ?? "") && DAMAGE.test(message ?? "") ? { code: "file-cut", where } : undefined;
}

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
