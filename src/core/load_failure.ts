/**
 * Why data at an address did not load, in words a person can act on.
 * Neuroglancer says "no format detected" alike for a web page, a wrong
 * address, a server that is down and one that lets no other site read it;
 * asking the address once more tells them apart.
 */
import { fetchableUrl } from "./state_io.js";

/** Messages that say only that nothing was read; any other names the fault itself (a missing axis, say). */
const NOT_READ = /no format detected|failed to fetch|networkerror|load failed|fetching .* failed|HTTP error|connection was lost|asked \d+ times|server refused access/i;

/** A failure in a few words, for a layer's row: without the address, which is beside it, and nothing said twice. */
export function shortFailure(message: string): string {
  if (NOT_READ.test(message)) return "No data could be read at this address";
  // (An error and the one that caused it, joined: often the same words.)
  const said = message.replace(/^[a-z][a-z0-9+.-]*:\/\/\S+: (?=\S)/i, "").replace(/^(.+?): \1$/s, "$1");
  return said.charAt(0).toUpperCase() + said.slice(1);
}

/** Whether a line of Neuroglancer's is of the failure `message`, which it may write with its cause after it. */
export const isOfFailure = (line: string, message: string | undefined): boolean => message !== undefined && (line === message || line.startsWith(`${message}: `));

/** The web address a source is read at; undefined for one read with a sign-in, from this computer, or in no way a page can ask. */
export function probeUrl(source: string): string | undefined {
  const address = source.split("|")[0].replace(/^(zarr-vectors|zarr|zarr2|zarr3|precomputed|nifti|n5|deepzoom|obj|vtk):\/\//i, "");
  const url = fetchableUrl(address);
  return /^https?:\/\//i.test(url) ? url : undefined;
}

/**
 * Asks `source`'s address once and says why it did not load; undefined
 * when `message` says it better, or the address cannot be asked.
 */
export async function whyNotLoaded(source: string, message: string, ask: typeof fetch = fetch, timeout = 10_000): Promise<string | undefined> {
  const url = NOT_READ.test(message) ? probeUrl(source) : undefined;
  if (url === undefined) return undefined;
  const get = (mode: RequestMode) => ask(url, { mode, credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(timeout) });
  let response: Response;
  try {
    response = await get("cors");
  } catch {
    // A page is not told why: ask again without reading the answer, which works when the server is there.
    return get("no-cors").then(
      () => "The server is there, but does not let other sites read this address. It may be a web page, not a dataset; if it is the data, its owner must allow other sites (CORS).",
      () => "The server did not answer. Check the address and your connection.",
    );
  }
  // A file on this computer, or an image computed from one, read in this page: the reader says what is the matter with it.
  if (!response.ok && /\/(local|virtual)\//.test(url)) {
    const said = (await response.text().catch(() => "")).replace(/^(.+?): (?=\1\b)/, "");
    if (said !== "" && !/^\s*</.test(said)) return said;
  } else void response.body?.cancel();
  if (response.status === 401 || response.status === 403) return "The server refused access. The data may be private, or the address may be wrong.";
  if (response.status >= 500 || response.status === 429) return `The server has a problem (error ${response.status}). Try again later.`;
  // A folder in a bucket answers 404 itself even when it holds data; none of the files a dataset starts with were there either.
  if (!response.ok) return "No dataset was found at this address. Check it for a missing or extra part.";
  if (/text\/html/i.test(response.headers.get("content-type") ?? "")) return "This address opens a web page, not a dataset. Use the address of the data itself.";
  return "The server answered, but what is there is in no format that can be opened.";
}
