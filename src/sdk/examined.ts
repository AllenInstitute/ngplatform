/**
 * Stores examined over http (./examine.ts), once each in a page or worker,
 * and read as they are found to be: for every plugin that reads an image's
 * own files.
 */
import { withoutChoices } from "./choices.js";
import { BadData, type Problem, PROBLEM_CODES, told } from "./data_problems.js";
import { examine, type Examined, type Files, lookAt, type StoreKind } from "./examine.js";
import { madeFromFile, problemIn } from "./file_problems.js";
import { withoutChecksum } from "./piece_bytes.js";
import { noteDamaged, readFile, unlessAborted } from "./pieces.js";
import { gcsReadable } from "./sources.js";

/** A store's files over http(s), or this app's own addresses. `fetcher`: the page's own `fetch`, where it is not to be asked what it is itself waiting for. */
export function storeFiles(base: string, fetcher: typeof fetch = fetch): Files {
  return async (path, { head, signal }) => {
    const url = gcsReadable(base + path);
    const init: RequestInit = head === undefined ? { signal } : { signal, headers: { Range: `bytes=0-${head - 1}` }, cache: "no-store" };
    const read = await readFile(url, init, async () => {
      const response = await fetcher(url, init);
      // (A good answer may say that part of the file is damaged: the rest is read.)
      const problem = response.ok ? undefined : problemIn(base, response);
      if (problem !== undefined) throw new BadData(problem);
      return { response, body: async () => new Uint8Array(await response.arrayBuffer()) };
    });
    if (read === undefined) return undefined;
    const { response, bytes } = read;
    if (head === undefined || response.status !== 206) return { bytes: head === undefined ? bytes : bytes.slice(0, head), size: bytes.length };
    // (Few servers let a page see Content-Range; all let it see a length.)
    const range = /\/(\d+)$/.exec(response.headers.get("Content-Range") ?? "")?.[1];
    const size = Number(range ?? (await fetcher(url, { method: "HEAD", signal }).then((r) => r.headers.get("Content-Length") ?? NaN, () => NaN)));
    if (!Number.isFinite(size)) throw new Error(`${url}: its size cannot be told`);
    return { bytes, size };
  };
}

/** Stores examined a moment ago, for the tools that open the same one together. Not for longer: a store may be written again, and opening it again reads it afresh. */
const kept = new Map<string, Promise<Examined>>();
const KEEP_MS = 5000;

/** Stores this app makes itself as they are read, from its own work or a file on this computer: their descriptions are its own. */
const made = (address: string) => /\/virtual\/ngp\//.test(address) || madeFromFile(address) !== undefined;

/** A store of the app's own, with what it says was wrong with the file it is made from. */
async function examineMade(files: Files, kind: StoreKind): Promise<Examined> {
  const seen: Examined = await examine(files, kind, { asDescribed: true });
  const { group } = seen;
  const said: unknown = (group?.attributes ?? group)?.ngplatform?.problems;
  if (Array.isArray(said)) seen.problems.push(...(said as Problem[]).filter((p) => PROBLEM_CODES.includes(p?.code)));
  return { ...seen, made: true };
}

const withSlash = (address: string) => (address.endsWith("/") ? address : `${address}/`);

/** A store examined, or as it was found before. `address`: with the choices made for it after it (`withChoices`). */
export function examined(address: string, kind: StoreKind, signal?: AbortSignal, fetcher?: typeof fetch): Promise<Examined> {
  const { store, choices } = withoutChoices(address);
  const base = withSlash(store);
  const key = `${kind}|${base}|${JSON.stringify(choices ?? {})}`;
  let work = kept.get(key);
  if (work === undefined) {
    work = made(base) ? examineMade(storeFiles(base, fetcher), kind) : examine(storeFiles(base, fetcher), kind, choices);
    kept.set(key, work);
    // (One that could not be read, the connection lost, is tried again at once.)
    const forget = () => kept.get(key) === work && kept.delete(key);
    work.then((seen) => (seen.group === undefined ? forget() : setTimeout(forget, KEEP_MS)), forget);
  }
  return unlessAborted(work, signal);
}

/** Forgets what was found of a store: it is examined again when it is next opened. */
export function forgetExamined(address: string): void {
  const base = withSlash(withoutChoices(address).store);
  for (const key of [...kept.keys()]) if (key.split("|")[1] === base) kept.delete(key);
}

/** An image to be read: its description as the readers are to have it. An error that says what is wrong when it cannot be read. */
export async function openExamined(address: string, kind: StoreKind, signal?: AbortSignal): Promise<Examined> {
  const seen = await examined(address, kind, signal);
  const stopped = seen.problems.find((p) => told(p).level === "stopped");
  if (stopped !== undefined || seen.group === undefined) throw new BadData(stopped ?? { code: seen.vectors ? "no-image" : "unknown" });
  return seen;
}

type Read = (path: string, options: any) => Promise<Uint8Array | undefined>;

/** A store's reads, with the descriptions put right in place of its own. */
export function readingAs<T extends Read>({ files }: Examined, read: T): T {
  if (files.size === 0) return read;
  return ((path, options) => {
    const plain = path.replace(/^\.\//, "");
    if (!files.has(plain)) return read(path, options);
    const value = files.get(plain);
    return Promise.resolve(value === null ? undefined : new TextEncoder().encode(JSON.stringify(value)));
  }) as T;
}

/**
 * What an array's reader asks of a chunk (ZarrArrayReader): its checksum,
 * and what is wrong with one that does not decode to the size it should,
 * which is told of (./pieces.ts) and thrown as {@link BadData}.  `keyOf`: a
 * chunk's name in the store, where the reader has another for it.
 */
export const chunkFaults = (base: string, keyOf: (key: string) => string = (key) => key) => ({
  sum(key: string, stored: Uint8Array): void {
    if (withoutChecksum(stored) === undefined) this.tell(key, { code: "piece-checksum", where: keyOf(key) });
  },
  async explain(key: string, stored: Uint8Array, packings: string[], width: number, elements: number, cause?: unknown): Promise<never> {
    const where = keyOf(key);
    const seen = await lookAt(stored, stored.length, { packings, width }, elements, where);
    return this.tell(key, seen.state === "bad" || seen.state === "other" ? seen.problem : { code: "piece-broken", where }, cause);
  },
  tell(key: string, problem: Problem, cause?: unknown): never {
    noteDamaged(withSlash(base) + keyOf(key), problem);
    throw new BadData(problem, cause);
  },
});

/** Whether an error is of one damaged file: the rest of the image can be read. */
export function isDamaged(error: unknown): boolean {
  return error instanceof BadData && told(error.problem).level === "missing";
}
