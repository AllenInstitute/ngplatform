/**
 * Long work, the same way in every plugin: it is listed in Activity while
 * it runs, and can be stopped there or by the Stop of the panel that
 * started it (`statusLine().progress(text, stop)`).
 */
import type { PlatformContext } from "./types.js";

/**
 * Runs `work` as a job named `title`.  `control` is the panel's own: Stop in
 * the panel aborts it, and so does Stop in Activity, so the panel need only
 * look at `control.signal`.  `work` is given what to call as it goes on.
 *
 *     const control = new AbortController();
 *     status.progress("Reading…", () => control.abort());
 *     try {
 *       await asJob(ctx, `Measuring ${layer}`, control, (progress) => measure(layer, progress, control.signal));
 *       status.clear();
 *     } catch (e) {
 *       if (control.signal.aborted) status.clear();
 *       else status.error(`Could not measure ${layer}: ${e.message}`, { label: "Retry", run });
 *     }
 */
export function asJob<T>(
  ctx: { jobs: PlatformContext["jobs"] },
  title: string,
  control: AbortController,
  work: (progress: (done: number, total: number, message?: string) => void) => Promise<T>,
): Promise<T> {
  return ctx.jobs.run(
    title,
    (job) => {
      if (job.signal.aborted) control.abort();
      else job.signal.addEventListener("abort", () => control.abort(), { once: true });
      return work((done, total, message) => job.progress(total > 0 ? done / total : undefined, message));
    },
    { signal: control.signal },
  );
}
