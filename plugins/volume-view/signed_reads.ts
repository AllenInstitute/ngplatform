/**
 * Private images read in the tools' workers.  One whose sign-in goes with each read as a header (an ngauth or a
 * middleauth one) is read at its plain address; the token is in the page, which a worker cannot reach, so each worker
 * is given a port for the addresses that need one (./chunk_host.ts) and its reads under them, and no others, carry the
 * header asked for there.  (Google and AWS sign-ins need none of this: the app's own routes add them.)
 */
import type { SourceSignInNeed } from "@ngplatform/sdk/sources";

// ------------------------------------------------------------- the page

/** The sign-ins needed, by the start of the addresses they are for. */
const needs = new Map<string, SourceSignInNeed>();
let tell: ((prefix: string, need: SourceSignInNeed) => void) | undefined;

/** Notes that the images a sign-in is for are being read. */
export function needSignIn(need: SourceSignInNeed): void {
  const prefix = need.kind === "ngauth" ? `https://storage.googleapis.com/${need.bucket}/` : need.kind === "middleauth" ? `${need.app}/` : undefined;
  if (prefix === undefined || needs.has(prefix)) return;
  needs.set(prefix, need);
  tell?.(prefix, need);
}

/** The sign-ins needed so far; `then` is told of each new one. */
export function signInNeeds(then: typeof tell): ReadonlyMap<string, SourceSignInNeed> {
  tell = then;
  return needs;
}

// ------------------------------------------------------------- a worker

/** The message a worker is given a port by, for the addresses that start with its `prefix`: any message on it asks for the header, and the answer is its value (undefined: not signed in). */
export const SIGN_IN_PORT = "ngp-image-sign-in";

/** A header's value kept for a prefix, or being asked for. */
interface Kept {
  port: MessagePort;
  value?: Promise<string | undefined>;
}
const signed = new Map<string, Kept>();

/** The header for a prefix; asked for when there is none yet, or when a read with `refused` was turned away. */
async function headerOf(kept: Kept, refused?: string): Promise<string | undefined> {
  const asked = kept.value;
  const now = await asked;
  if (now !== undefined && now !== refused) return now;
  // (Unless another read asked meanwhile.)
  if (kept.value === asked) {
    kept.value = new Promise((resolve) => {
      kept.port.onmessage = (event: MessageEvent) => resolve(event.data as string | undefined);
      kept.port.postMessage(true);
    });
  }
  return kept.value;
}

/** `fetch` with the sign-in's header on the reads under a signed prefix. */
function signedFetch(plain: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    // A bucket's object as Cloud Storage's JSON API names it (`gcsReadable`).
    const object = url.replace(/^https:\/\/storage\.googleapis\.com\/storage\/v1\/b\/([^/]+)\/o\//, "https://storage.googleapis.com/$1/");
    const kept = [...signed].find(([prefix]) => object.startsWith(prefix))?.[1];
    if (kept === undefined) return plain(input, init);
    const read = (value: string | undefined) => {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (value !== undefined) headers.set("Authorization", value);
      return plain(input, { ...init, headers });
    };
    const value = await headerOf(kept);
    const response = await read(value);
    if (response.status !== 401 || value === undefined) return response;
    // The token has run out: once more with a new one.
    void response.body?.cancel();
    return read(await headerOf(kept, value));
  };
}

/** Reads under `prefix` carry the header `port` gives, from now on. */
export function useSignInPort(prefix: string, port: MessagePort): void {
  if (signed.size === 0) globalThis.fetch = signedFetch(globalThis.fetch.bind(globalThis));
  signed.set(prefix, { port });
}

if (typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== "undefined" && typeof addEventListener === "function") {
  addEventListener("message", (event: Event) => {
    const msg = (event as MessageEvent).data;
    if (msg?.type !== SIGN_IN_PORT) return;
    event.stopImmediatePropagation();
    useSignInPort(msg.prefix, msg.port);
  });
}
