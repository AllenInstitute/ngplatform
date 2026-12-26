/**
 * An async-computation worker (decoding off the chunk worker): Neuroglancer's
 * own contents plus the decoders of the data type plugins that are on.
 * A plugin's `afterNeuroglancer` runs last, for handlers that take the place
 * of Neuroglancer's own.
 *
 * Neuroglancer's request handler reports the worker ready (a message of
 * null) as soon as it is loaded, which a plugin's decoders do by importing
 * it: before Neuroglancer's own operations are there.  A request that came
 * then would fail, and its piece of the image be called damaged.  So the
 * report is held back until everything has loaded.
 */
import { ASYNC_WORKER_MODULES, workerPlugins } from "./plugins.js";

const post = self.postMessage;
let ready = false;
self.postMessage = ((message: unknown, ...rest: [any]) => {
  if (message === null) ready = true;
  else post.call(self, message, ...rest);
}) as typeof self.postMessage;

for (const id of workerPlugins(self.name)) await ASYNC_WORKER_MODULES[id]?.();

await import("neuroglancer/worker/async_computation");

// A plugin's handlers in place of Neuroglancer's for the same requests (zarr-vectors' zstd): registered again after
// Neuroglancer's, before any request can come.
for (const id of workerPlugins(self.name)) ((await ASYNC_WORKER_MODULES[id]?.()) as { afterNeuroglancer?: () => void } | undefined)?.afterNeuroglancer?.();

self.postMessage = post;
if (ready) self.postMessage(null);
