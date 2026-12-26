/**
 * The app's own addresses (<app>/local/, virtual/, gcs-google/, s3-aws/),
 * which its service worker answers (src/sw.ts), read from the app's workers.
 *
 * A worker started while the service worker is being installed may never be
 * put in its charge.  Its requests then reach the web server, which knows no
 * such file: 404, which a reader takes for a piece that is empty, and the
 * image is drawn blank.  So the service worker marks its answers
 * ({@link markAnswer}), and a worker that is given one without the mark asks
 * its page to make the request ({@link readingOwn}, {@link answerWorker}).
 */

/** The header of every answer of the service worker's for these addresses. */
export const MARK = "x-ngplatform-answer";

/** The message a worker's request comes in, with a port for the answer. */
export const OWN_FILE_MESSAGE = "ngplatform:own-file";

/** How long a page waits to be put in the service worker's charge. */
export const CHARGE_MS = 10_000;

interface Answer {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: ArrayBuffer | null;
}

export function markAnswer(response: Response): Response {
  // (An error has no headers to set.)
  if (response.status === 0) return response;
  try {
    response.headers.set(MARK, "1");
    return response;
  } catch {
    // An answer passed on from a server is read-only.
    const headers = new Headers(response.headers);
    headers.set(MARK, "1");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
}

/** Whether `url` is one the service worker answers, for a page or worker at `here`. */
export function isOwnFile(url: string, here: string | undefined): boolean {
  if (here === undefined || !/^https?:/i.test(url)) return false;
  const { origin, pathname } = new URL(url);
  return origin === here && /\/(local|virtual|gcs-google|s3-aws)\//.test(pathname);
}

/** `fetcher`, in a worker, for the app's own addresses: by way of the page (`post`) when the service worker did not answer. */
export async function readingOwn(fetcher: typeof fetch, post: (message: unknown, transfer: Transferable[]) => void, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = typeof input === "string" || input instanceof URL ? undefined : input;
  const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
  const reads = method === "GET" || method === "HEAD";
  const signal = init?.signal ?? request?.signal;
  const response = await fetcher(input, init);
  if (!reads || response.headers.has(MARK)) return response;
  void response.body?.cancel().catch(() => {});
  const { port1, port2 } = new MessageChannel();
  try {
    const answer = await new Promise<Answer | { error: string }>((resolve, reject) => {
      const stop = () => {
        port1.postMessage("stop");
        reject(signal!.reason);
      };
      if (signal?.aborted) return stop();
      signal?.addEventListener("abort", stop, { once: true });
      port1.onmessage = (event: MessageEvent) => {
        signal?.removeEventListener("abort", stop);
        resolve(event.data as Answer);
      };
      post({ type: OWN_FILE_MESSAGE, url: request?.url ?? String(input), method, headers: [...new Headers(init?.headers ?? request?.headers)] }, [port2]);
    });
    // (Not a TypeError: Neuroglancer takes one for a file that is not there.)
    if ("error" in answer) throw new Error(answer.error);
    const { status, statusText, headers, body } = answer;
    const made = new Response(status === 204 || status === 304 ? null : body, { status, statusText, headers });
    // Neuroglancer looks at the address an answer came from, which one made here lacks.
    Object.defineProperty(made, "url", { value: response.url });
    return made;
  } finally {
    port1.close();
  }
}

/** On the page: makes the request a worker's message asks for, once the service worker is in charge of the page. Whether it was one. */
export function answerWorker(event: MessageEvent, fetcher: typeof fetch = (...args) => fetch(...args), workers: Pick<ServiceWorkerContainer, "controller" | "addEventListener"> | undefined = navigator.serviceWorker): boolean {
  const asked = event.data as { type?: unknown; url: string; method: string; headers: [string, string][] } | null;
  if (asked?.type !== OWN_FILE_MESSAGE) return false;
  const port = event.ports[0];
  const stop = new AbortController();
  port.onmessage = () => stop.abort();
  const answer = async () => {
    if (workers !== undefined && workers.controller === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, CHARGE_MS);
        workers.addEventListener("controllerchange", () => (clearTimeout(timer), resolve()), { once: true });
      });
    }
    if (!workers?.controller) throw new Error("this browser has not started the part of the app that reads files (its service worker): reload the page");
    const response = await fetcher(asked.url, { method: asked.method, headers: asked.headers, signal: stop.signal });
    const body = asked.method === "HEAD" ? null : await response.arrayBuffer();
    const made: Answer = { status: response.status, statusText: response.statusText, headers: [...response.headers], body };
    port.postMessage(made, body === null ? [] : [body]);
  };
  void answer()
    .catch((e: unknown) => port.postMessage({ error: `${asked.url}: ${(e as Error)?.message ?? String(e)}` }))
    .finally(() => port.close());
  return true;
}
