/**
 * The page's side of the image chunk worker (./image_chunk_worker.ts): started
 * with the first tool's worker that reads images, and given a port to
 * each, so all of them share its one cache of decoded chunks.
 *
 *     new WorkerRpc(() => withSharedChunks(new Worker(new URL("./worker.ts", import.meta.url), { type: "module" })), …)
 */
import type { SourceSignInNeed } from "@ngplatform/sdk/sources";
import { signInHeaders } from "../luxar/sign_in.js";
import { passOnPieces, READ_AGAIN } from "@ngplatform/sdk/pieces";
import { CHUNK_PORT } from "./shared_chunks.js";
import { SIGN_IN_PORT, signInNeeds } from "./signed_reads.js";

let host: Worker | undefined;
/** The tools' workers given a port, told when the chunk worker stops. */
const tools = new Set<WeakRef<Worker>>();

/** Lets a worker ask for a sign-in's header, for its reads under `prefix`. */
function giveSignIn(worker: Worker, prefix: string, need: SourceSignInNeed): void {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = async () => port1.postMessage((await signInHeaders(need))[0]?.value);
  worker.postMessage({ type: SIGN_IN_PORT, prefix, port: port2 }, [port2]);
}

/** The sign-ins needed so far; one needed later is given to the workers running then. */
const needs = signInNeeds((prefix, need) => {
  for (const worker of [host, ...[...tools].map((ref) => ref.deref())]) if (worker !== undefined) giveSignIn(worker, prefix, need);
});

/** Starts the chunk worker (`start`, for tests) when it is not running. */
function started(start: () => Worker): Worker {
  if (host !== undefined) return host;
  const worker = start();
  worker.onerror = (event: ErrorEvent) => {
    event.preventDefault();
    stopped(worker);
  };
  worker.onmessageerror = () => stopped(worker);
  passOnPieces(worker);
  host = worker;
  for (const [prefix, need] of needs) giveSignIn(worker, prefix, need);
  return worker;
}

// "Try again", on the message about an image's pieces.
if (typeof window !== "undefined") window.addEventListener(READ_AGAIN, () => host?.postMessage({ type: "again" }));

/** The chunk worker failed: each tool's worker reads its own chunks again (until a new one starts). */
function stopped(worker: Worker): void {
  if (host !== worker) return;
  host = undefined;
  for (const ref of tools) ref.deref()?.postMessage({ type: CHUNK_PORT, port: undefined });
  tools.clear();
}

/**
 * Gives `worker` (a tool's worker that reads images with the volume view's
 * reader) a port to the image chunk worker, starting that if needed; the
 * port is its first message.  Returns `worker`.
 */
export function withSharedChunks(worker: Worker, start = () => new Worker(new URL("./image_chunk_worker.ts", import.meta.url), { type: "module", name: "image chunks" })): Worker {
  // While it reads its own chunks (no chunk worker), what it cannot read is told to the page too.
  passOnPieces(worker);
  try {
    const { port1, port2 } = new MessageChannel();
    started(start).postMessage({ type: "connect", port: port1 }, [port1]);
    worker.postMessage({ type: CHUNK_PORT, port: port2 }, [port2]);
    for (const [prefix, need] of needs) giveSignIn(worker, prefix, need);
    for (const ref of tools) if (ref.deref() === undefined) tools.delete(ref);
    tools.add(new WeakRef(worker));
  } catch {
    // No chunk worker (it could not start): this worker keeps its own cache.
  }
  return worker;
}

/** Stops the chunk worker (for tests). */
export function stopSharedChunks(): void {
  host?.terminate();
  host = undefined;
  tools.clear();
}
