/** Long work: listed while it runs, and stopped from Activity or from the panel that started it. */
import { describe, expect, it } from "vitest";
import { JobService } from "../src/platform/jobs.js";
import type { PlatformContext } from "../src/sdk/types.js";
import { asJob } from "../src/sdk/work.js";

/** Work that goes on until it is stopped. */
const endless = (signal: AbortSignal) => new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))));

describe("a panel's work as a job", () => {
  const setUp = () => {
    const service = new JobService();
    const jobs: PlatformContext["jobs"] = { run: (title, work, options) => service.run(title, work, "test", options) };
    return { service, ctx: { jobs } };
  };

  it("is listed with its progress, and gives its result", async () => {
    const { service, ctx } = setUp();
    let done!: (v: number) => void;
    const answer = asJob(ctx, "Measuring", new AbortController(), async (progress) => (progress(1, 4, "Reading"), new Promise<number>((r) => (done = r))));
    expect(service.list()[0]).toMatchObject({ title: "Measuring", state: "running", progress: 0.25, message: "Reading" });
    done(7);
    expect(await answer).toBe(7);
    expect(service.list()[0].state).toBe("done");
  });

  it("stops the same from Activity and from the panel, and is not a failure", async () => {
    for (const stop of ["activity", "panel"]) {
      const { service, ctx } = setUp();
      const control = new AbortController();
      const answer = asJob(ctx, "Measuring", control, () => endless(control.signal));
      if (stop === "activity") service.list()[0].cancel();
      else control.abort();
      await expect(answer).rejects.toThrow("Aborted");
      expect(control.signal.aborted, stop).toBe(true);
      expect(service.list()[0].state, stop).toBe("cancelled");
      expect(service.running()).toBe(0);
    }
  });
});
