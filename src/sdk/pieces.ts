/**
 * Reading the files of an image (its chunks and shards) over http so that a
 * piece that could not be read is never taken for an empty one:
 *
 * - a lost connection, or a server in trouble (429, 500, 502, 503, 504), is
 *   tried again a few times, waiting longer each time, then an error
 *   ({@link UnreadError});
 * - 404 is a piece that is not there: the image's fill value;
 * - 403 is unclear: a bucket that may not be listed answers it for a piece
 *   that was never stored too.  It is a {@link RefusedError}, for the reader
 *   to count.
 *
 * {@link readFile} reads a file so; {@link readingPieces} makes a `fetch` do
 * so, for Neuroglancer's chunk worker, whose own takes a lost connection
 * for a file that is not there.  A worker tells its page which pieces it could
 * not read ({@link passOnPieces}), for the page to say so by image
 * (src/ui/unread.ts).
 */
import { answerWorker, isOwnFile, readingOwn } from "../core/own_files.js";
import { BadData, type Problem } from "./data_problems.js";
import { madeFromFile, problemIn } from "./file_problems.js";

/** How many times a failed read is tried again, and the wait before the first of them (doubled each time). */
export const TRIES = { again: 3, waitMs: 300 };

/** What a server answers when it may do better a moment later. */
const PASSING = new Set([429, 500, 502, 503, 504]);

/** Those of them Neuroglancer waits out itself, for minutes: a busy server needs patience, not an error. */
const BUSY = new Set([429, 503, 504]);

/** A file that says what a store holds, not a piece of it: 403 for one means it is not there, as for a bucket's v2 store asked for v3's. */
const DESCRIPTION = /(^|\/)([^/]*\.json|\.z(array|attrs|group|metadata)|info|provenance)$/;

/** An answer that may be better a moment later. */
class PassingError extends Error {
  readonly status: number;
  constructor(response: Response) {
    super(`${response.status} ${response.statusText}`.trim());
    this.status = response.status;
  }
}

/** A file that could not be read, however often it was asked for. */
export class UnreadError extends Error {
  /** Asked for again already: a reader that tries lost connections again itself (Zarr Vectors) need not. */
  readonly tried = true;
  constructor(
    url: string,
    /** What the server answered; 0 for a lost connection, as Neuroglancer's errors have it. */
    readonly status: number,
    cause: unknown,
  ) {
    super(`${bare(url)}: ${status === 0 ? "the connection was lost" : (cause as Error).message} (asked ${TRIES.again + 1} times)`, { cause });
  }
}

/** A file the server refused to hand over. */
export class RefusedError extends Error {
  readonly status = 403;
  constructor(url: string) {
    super(`${bare(url)}: the server refused access (403)`);
  }
}

/** An address without its query (which may hold a signature). */
const bare = (url: string): string => url.replace(/[?#].*$/s, "");

const isDescription = (url: string): boolean => {
  const path = bare(url);
  // Cloud Storage's JSON API has the object's path as one encoded part.
  return DESCRIPTION.test(path.replace(/%2f/gi, "/"));
};

/** `work`'s outcome, or `signal`'s abort at once (the work goes on, for whoever else asked for it). */
export function unlessAborted<T>(work: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** Servers, by origin: whether they hide from pages that a file is not there (undefined: not reached). */
const hides = new Map<string, Promise<boolean | undefined>>();

/**
 * Whether the browser kept `url`'s answer from this page, rather than losing
 * the connection.  Many servers (nginx and Apache as they are often set up)
 * send the header that lets a page read an answer with their files, but not
 * with a 404, and a page then sees the same error for a missing piece as for
 * a lost connection.  Asked only once a read has failed; of most servers, once.
 */
async function hidden(url: string, fetcher: typeof fetch): Promise<boolean> {
  const { origin } = new URL(url);
  if (origin === (globalThis as { location?: { origin?: string } }).location?.origin) return false;
  const reached = (at: string) => fetcher(at, { method: "HEAD", mode: "no-cors", cache: "no-store" }).then(() => true, () => false);
  let answer = hides.get(origin);
  if (answer === undefined) {
    // A file that is surely not there: if this page may read the 404, a failed read is a lost connection.
    const missing = new URL("ngplatform-not-there", bare(url)).href;
    answer = fetcher(missing, { cache: "no-store" }).then(
      () => false,
      async () => ((await reached(missing)) ? true : undefined),
    );
    hides.set(origin, answer);
    // Not reached: asked again when next a read fails.
    void answer.then((known) => known === undefined && hides.delete(origin));
  }
  return (await answer) === true && reached(url);
}

/**
 * `once`, tried again when the server is in trouble or (unless `lostToo` is
 * false) the connection is lost; then an {@link UnreadError}.  `signal` stops
 * the waiting too.
 */
async function trying<T>(url: string, signal: AbortSignal | null | undefined, once: () => Promise<T>, fetcher: typeof fetch, lostToo = true): Promise<T> {
  for (let attempt = 0; ; ++attempt) {
    signal?.throwIfAborted();
    try {
      return await once();
    } catch (error) {
      signal?.throwIfAborted();
      const lost = error instanceof TypeError;
      if (lost ? !lostToo : !(error instanceof PassingError)) throw error;
      if (lost && (await unlessAborted(hidden(url, fetcher), signal))) throw new RefusedError(url);
      if (attempt >= TRIES.again) throw new UnreadError(url, lost ? 0 : (error as PassingError).status, error);
      const wait = TRIES.waitMs * 2 ** attempt * (1 + Math.random() / 2);
      await unlessAborted(new Promise((resolve) => setTimeout(resolve, wait)), signal);
    }
  }
}

/** What was last told of each file read in part. */
const toldOf = new Map<string, string>();

/** Tells the page of what a good answer says is wrong with the file it was read from, when that is new. */
function tellOfFile(url: string, response: Response): void {
  const problem = response.ok ? problemIn(url, response) : undefined;
  const text = JSON.stringify(problem);
  const file = problem && madeFromFile(url);
  if (file === undefined || toldOf.get(file) === text) return;
  toldOf.set(file, text);
  noteProblem(file, problem!);
}

/** A request made by `fetcher`; in a worker, one for the app's own files by way of the page when it has to be (src/core/own_files.ts). */
function fromApp(fetcher: typeof fetch, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const here = (globalThis as { location?: { origin?: string } }).location?.origin;
  const url = typeof input === "string" || input instanceof URL ? String(input) : input.url;
  if (!inWorker || !isOwnFile(url, here)) return fetcher(input, init);
  return readingOwn(fetcher, (message, transfer) => (globalThis as unknown as { postMessage(m: unknown, t: Transferable[]): void }).postMessage(message, transfer), input, init);
}

/** A request's answer, its body still to be read. */
export interface Asked {
  response: Response;
  body(): Promise<Uint8Array>;
}

const rangeOf = (headers: HeadersInit | undefined): string | null => new Headers(headers).get("range");

/**
 * A file read whole, with its answer; undefined when it is not there (404, or
 * 403 for a file that describes a store).  Throws a {@link RefusedError} for a piece
 * the server refuses, and an {@link UnreadError} when it could not be read.
 * `ask` makes the request, `init`'s by default.
 */
export async function readFile(url: string, init: RequestInit = {}, ask?: () => Promise<Asked>): Promise<{ response: Response; bytes: Uint8Array } | undefined> {
  const request = ask ?? (() => fromApp(fetch, url, init).then((response) => ({ response, body: async () => new Uint8Array(await response.arrayBuffer()) })));
  const key = pieceKey(url, rangeOf(init.headers));
  const description = isDescription(url);
  try {
    const read = await trying(
      url,
      init.signal,
      async () => {
        const { response, body } = await request();
        if (PASSING.has(response.status)) throw new PassingError(response);
        if (response.status === 404 || (response.status === 403 && description)) return undefined;
        if (response.status === 403) throw new RefusedError(url);
        if (response.status === 422) {
          const problem = problemIn(url, response);
          if (problem !== undefined) throw new BadData(problem);
          const file = madeFromFile(url);
          if (file !== undefined) throw new Error(`${decodeURIComponent(file.split("/").pop()!)}: its content cannot be used`);
        }
        if (!response.ok) throw new Error(`${bare(url)}: ${response.status} ${response.statusText}`);
        tellOfFile(url, response);
        return { response, bytes: await body() };
      },
      fetch,
    );
    if (!description) note("read", key);
    return read;
  } catch (error) {
    if (error instanceof RefusedError && description) return undefined;
    if (!description) noteFailure(error, key);
    throw error;
  }
}

/**
 * A `fetch` that reads as this module does, for a worker whose own reader
 * takes a lost connection for a missing file: such a request is
 * tried again, then fails with an error that is not a network one
 * ({@link UnreadError}).  A busy server (429, 503, 504) is left to that
 * reader, which waits longer.  Requests for this app's own virtual files, which
 * wait on the page that makes them, and those that change something, are
 * made as they are.
 */
export function readingPieces(fetcher: typeof fetch): typeof fetch {
  const own = (globalThis as { location?: { origin?: string } }).location?.origin;
  /** Pieces a busy server has not given yet, and how often each was asked for. */
  const busy = new Map<string, number>();
  return async (input, init) => {
    const request = typeof input === "string" || input instanceof URL ? undefined : input;
    const url = request?.url ?? String(input);
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    if ((method !== "GET" && method !== "HEAD") || !/^https?:/i.test(url)) return fetcher(input, init);
    const { origin, pathname } = new URL(url);
    if (origin === own && /\/(local|virtual)\//.test(pathname)) {
      const response = await fromApp(fetcher, input, init);
      tellOfFile(url, response);
      return response;
    }
    if (origin === own && /\/assets\//.test(pathname)) return fetcher(input, init);
    const signal = init?.signal ?? request?.signal;
    const key = pieceKey(url, rangeOf(init?.headers ?? request?.headers));
    const counted = !isDescription(url);
    const once = async (): Promise<Response> => {
      const response = await fromApp(fetcher, input, init);
      if (PASSING.has(response.status) && !BUSY.has(response.status)) throw new PassingError(response);
      return response;
    };
    const failed = (error: unknown): never => {
      if (counted) noteFailure(error, key);
      throw error;
    };
    let response: Response;
    try {
      // A server may let pages GET but not HEAD, which looks like a lost connection: Neuroglancer then asks with a GET.
      response = await trying(url, signal, once, fetcher, method !== "HEAD");
    } catch (error) {
      // An answer kept from the page: as the 403 it most resembles.
      if (error instanceof RefusedError) response = new Response(null, { status: 403, statusText: "Forbidden" });
      else return failed(error);
    }
    if (!counted) return response;
    if (BUSY.has(response.status)) {
      // Asked for again by Neuroglancer; the page is told once it has taken a few tries.
      const times = (busy.get(key) ?? 0) + 1;
      busy.set(key, times);
      if (times === TRIES.again + 1) note("failed", key);
      return response;
    }
    busy.delete(key);
    if (response.status === 403) note("refused", key);
    else if (response.ok || response.status === 404) note("read", key);
    // The connection may still be lost on the way: then the file is asked for again.
    const whole = response.arrayBuffer.bind(response);
    response.arrayBuffer = () =>
      whole().catch((error: unknown) => {
        if (!(error instanceof TypeError)) throw error;
        return trying(url, signal, async () => (await once()).arrayBuffer(), fetcher).catch(failed);
      });
    return response;
  };
}

// ------------------------------------------------------------ marking what is worked out

/**
 * Given to a read of an image (VolumeReader), which adds to it the pieces the
 * server refused (403): the read has the fill value there, so what is worked
 * out from it may be wrong, and is to be marked so ({@link incomplete}).
 */
export interface Unread {
  count: number;
}

/** What to say beside a number, or in its row of a table, worked out with `unread` pieces refused (true: some, not counted one by one); "" with none. */
export const incomplete = (unread: number | boolean = 0): string =>
  unread ? `Incomplete: ${unread === true ? "some pieces" : `${unread.toLocaleString("en-GB")} piece${unread === 1 ? "" : "s"}`} of the image could not be read (refused by the server, or damaged), and ${unread === 1 ? "is" : "are"} counted as empty.` : "";

/** The error for an image of which no piece asked for could be read: `refused` by the server, or `damaged`. */
export const noneRead = (where: string, refused: number, damaged: number): string =>
  damaged === 0
    ? `${where}: the server refused access to every piece asked for (403)`
    : `${where}: none of the pieces asked for could be read: ${refused === 0 ? "their files are damaged" : "the server refused some (403), and the files of the others are damaged"}`;

// ------------------------------------------------------------ telling the page

/** What a worker tells its page, by the pieces' keys (their address, and the bytes asked for). */
export interface PieceNotes {
  /** Could not be read. */
  failed: string[];
  /** Refused (403). */
  refused: string[];
  /** Read (or found not to be there) after failing or being refused before. */
  read: string[];
  /** Read, and damaged: what is wrong with each. */
  damaged: [string, Problem][];
  /** What is wrong with a store as a whole, by its address. */
  problems: [string, Problem][];
  /** Folders something was read from, each told once: a server that refuses some of an image but not the rest. */
  folders: string[];
}

/** The message a worker's notes come in, and the event they are passed on as, on `window` (`detail`: {@link PieceNotes}). */
export const PIECES_MESSAGE = "ngplatform:pieces";

/** The event on `window` by which the page asks for refused pieces to be asked for again. */
export const READ_AGAIN = "ngplatform:read-again";

/** How long notes are gathered before they are sent (ms). */
const GATHER_MS = 250;

const pieceKey = (url: string, range: string | null): string => (range === null ? bare(url) : `${bare(url)}#${range}`);

/** A piece's folder without the parts that number its chunk: a few for an image, however many chunks it has. */
const folderOf = (key: string): string =>
  bare(key)
    .replace(/%2f/gi, "/")
    .replace(/[^/]*$/, "")
    .replace(/(\/c)?(\/\d+)*\/$/, "/");

const inWorker = typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== "undefined";
let send: ((notes: PieceNotes) => void) | undefined = inWorker ? (notes) => (globalThis as unknown as { postMessage(m: unknown): void }).postMessage({ type: PIECES_MESSAGE, notes }) : undefined;

/** Where notes go: from a worker to its page unless told otherwise; on the page nowhere (a tool there reports its own errors). */
export function sendPieceNotes(to: ((notes: PieceNotes) => void) | undefined): void {
  send = to;
}

const none = (): PieceNotes => ({ failed: [], refused: [], read: [], damaged: [], problems: [], folders: [] });
let notes = none();
let timer: ReturnType<typeof setTimeout> | undefined;
/** Pieces told of as unread, to tell when one is read after all. */
const unread = new Set<string>();
const folders = new Set<string>();

/** Tells the page of a file that was read and is damaged; once for each. */
export function noteDamaged(url: string, problem: Problem): void {
  const key = bare(url);
  if (send === undefined || damaged.has(key)) return;
  damaged.add(key);
  notes.damaged.push([key, problem]);
  tellSoon();
}

const damaged = new Set<string>();

/** On the page: tells it what a render computer found wrong with an image it reads (the files among them by their place in the store). */
export function tellFound(store: string, problems: readonly Problem[]): void {
  if (problems.length === 0) return;
  const found: PieceNotes = none();
  for (const p of problems) {
    if (p.where !== undefined && p.code.startsWith("piece-")) found.damaged.push([`${store.replace(/[|#].*$/s, "").replace(/\/+$/, "")}/${p.where}`, p]);
    else found.problems.push([store, p]);
  }
  window.dispatchEvent(new CustomEvent(PIECES_MESSAGE, { detail: found }));
}

/** Tells the page of something wrong with a store as a whole. */
export function noteProblem(store: string, problem: Problem): void {
  if (send === undefined) return;
  notes.problems.push([store, problem]);
  tellSoon();
}

function tellSoon(): void {
  timer ??= setTimeout(() => {
    timer = undefined;
    const now = notes;
    notes = none();
    send?.(now);
  }, GATHER_MS);
}

function note(what: "failed" | "refused" | "read", key: string): void {
  if (send === undefined) return;
  if (what === "read") {
    const folder = folderOf(key);
    if (!folders.has(folder)) {
      folders.add(folder);
      notes.folders.push(folder);
    } else if (!unread.has(key)) return;
    if (unread.delete(key)) notes.read.push(key);
  } else {
    unread.add(key);
    notes[what].push(key);
  }
  // Nothing to say while every piece is read.
  if (unread.size === 0 && notes.read.length === 0) return;
  tellSoon();
}

function noteFailure(error: unknown, key: string): void {
  if (error instanceof UnreadError) note("failed", key);
  else if (error instanceof RefusedError) note("refused", key);
}

/** On the page: passes a worker's notes on as events on `window` (and to no other listener of the worker's), and makes its requests for the app's own files when it cannot. Returns the worker. */
export function passOnPieces(worker: Worker): Worker {
  // (A test's stand-in may have no listeners.)
  worker.addEventListener?.("message", (event: MessageEvent) => {
    if (answerWorker(event)) return event.stopImmediatePropagation();
    if ((event.data as { type?: unknown } | null)?.type !== PIECES_MESSAGE) return;
    event.stopImmediatePropagation();
    window.dispatchEvent(new CustomEvent(PIECES_MESSAGE, { detail: (event.data as { notes: PieceNotes }).notes }));
  });
  return worker;
}
