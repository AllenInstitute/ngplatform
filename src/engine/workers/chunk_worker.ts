/**
 * The chunk worker: Neuroglancer's own worker contents plus the worker
 * modules of the data type plugins that are on (named in this worker's
 * `name`).  Neuroglancer's contents load last, since they report the worker
 * ready; the main thread waits for that before sending anything.
 */
import { setAsyncComputationWorkerFactory } from "neuroglancer/unstable/worker_factories.js";
import { readingPieces } from "../../sdk/pieces.js";
import { CHUNK_WORKER_MODULES, revalidateFetches, workerPlugins, workerRevalidates } from "./plugins.js";
// The platform's own schemes: gs+google:// (Google Cloud Storage with the Google sign-in of Settings › Sign-in)
// and s3+aws:// (S3 folders the AWS sign-in is invited to).
import "../google_gcs.js";
import "../aws_s3.js";
// Large sets of segments, filled at once here as in the page.
import "../large_sets.js";

if (workerRevalidates(self.name)) revalidateFetches(self);
// Neuroglancer takes a lost connection for a piece that is not there, and draws it empty: here it is asked for again,
// then fails, and the page is told.  Here rather than in the service worker, which does not yet answer on a first visit.
self.fetch = readingPieces(self.fetch.bind(self));

for (const id of workerPlugins(self.name)) await CHUNK_WORKER_MODULES[id]?.();

// The chunk worker starts the async-computation workers itself.
const name = self.name;
setAsyncComputationWorkerFactory(() => new Worker(new URL("./async_worker.ts", import.meta.url), { type: "module", name }));

// What was read and cannot be drawn is told of too.
(await import("./damaged.js")).tellOfDamaged(self.fetch);

await import("neuroglancer/worker/chunk");
