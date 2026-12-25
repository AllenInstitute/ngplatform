/** The Connections panel: what it is made from follows the layer selected, and making a matrix is a job that Stop ends. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlatformContext } from "@ngplatform/sdk";
import { type FakeDom, fakeDocument, fakeJobs, fakeSelection } from "@ngplatform/sdk/testing";
import type { Connecting } from "../connecting.js";
import type { Model } from "../model.js";
import { renderPanel } from "../panel.js";

vi.mock("../matrix_view.js", () => ({ MatrixView: class { element = document.createElement("div"); show() {} mark() {} dispose() {} } }));

let dom: FakeDom;
beforeEach(() => {
  dom = fakeDocument();
  vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => (dom.restore(), vi.unstubAllGlobals()));

function open(fromTracks: Connecting["fromTracks"] = vi.fn()) {
  const selection = fakeSelection();
  const jobs = fakeJobs();
  const ctx = { workspace: selection.workspace, jobs: jobs.jobs, viewer: { onLayersChanged: () => () => {} }, commands: { invoke: vi.fn() } } as unknown as PlatformContext;
  const connecting = { regionLayers: () => ["areas", "lobes"], trackLayers: () => ["left", "right"], seriesLayers: () => [], images: () => ["t1"], fromTracks } as unknown as Connecting;
  const model = { chosen: [], version: 0, onChanged: () => () => {}, show: vi.fn(), look: {} } as unknown as Model;
  const host = document.createElement("div");
  const close = renderPanel(ctx, connecting, model, host);
  return { host, close, selection, jobs, model };
}
const chosen = (host: HTMLElement, name: string) => (host.querySelector(`select[aria-label="${name}"]`) as HTMLSelectElement).value;
const press = (host: HTMLElement, text: string) => ([...host.querySelectorAll("button")].find((b) => dom.text(b as HTMLElement) === text) as HTMLButtonElement).click();

describe("the Connections panel", () => {
  it("takes the regions and the streamlines selected in Layers", () => {
    const { host, selection, close } = open();
    expect([chosen(host, "The layer of regions"), chosen(host, "The streamlines")]).toEqual(["areas", "left"]);
    selection.select("lobes");
    selection.select("right");
    selection.select("t1");
    expect([chosen(host, "The layer of regions"), chosen(host, "The streamlines")]).toEqual(["lobes", "right"]);
    close();
  });

  it("makes a matrix as a job, which Stop in Activity ends without an error", async () => {
    let signal: AbortSignal | undefined;
    const { host, jobs, model, close } = open((_ask, _progress, s) => {
      signal = s;
      return new Promise((_, no) => s.addEventListener("abort", () => no(new Error("stopped"))));
    });
    press(host, "Make the matrix");
    await vi.waitFor(() => expect(signal).toBeDefined());
    expect(jobs.run.map((j) => j.title)).toEqual(["Connections from left"]);
    jobs.run[0].stop();
    await vi.waitFor(() => expect(signal!.aborted).toBe(true));
    await new Promise((r) => setTimeout(r));
    expect(dom.text(host)).not.toContain("No connections made");
    expect(model.show).not.toHaveBeenCalled();
    close();
  });

  it("says why there is no matrix, and offers another try", async () => {
    const make = vi.fn(async () => Promise.reject(new Error("no streamline ends in a region")));
    const { host, close } = open(make);
    press(host, "Make the matrix");
    await vi.waitFor(() => expect(dom.text(host)).toContain("No connections made: no streamline ends in a region"));
    press(host, "Try again");
    await vi.waitFor(() => expect(make).toHaveBeenCalledTimes(2));
    close();
  });
});
