/**
 * Editing a bundle's streamlines through its card: clicks in the views, the
 * list of steps, what is drawn, saved and mapped, undo, and what cannot be
 * done with an edited bundle.  The streamlines are the stand-in reader's:
 * id k runs from x = -10 to 10 at y = k.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FakeDom, fakeDocument } from "@ngplatform/sdk/testing";
import { TrackGroups } from "../plugin.js";
import { INFO, sphereGroup, world } from "./fake_context.js";

const settle = () => vi.advanceTimersByTimeAsync(0);

/** The streamlines in a .trk file: each one's points, in mm (the grid here starts at -50, half a voxel in). */
async function read(file: Blob): Promise<number[][]> {
  const view = new DataView(await file.arrayBuffer());
  const out: number[][] = [];
  for (let at = 1000; at < view.byteLength; ) {
    const n = view.getInt32(at, true);
    at += 4;
    out.push(Array.from({ length: 3 * n }, (_, i) => +(view.getFloat32(at + 4 * i, true) - 50.5).toFixed(3)));
    at += 12 * n;
  }
  expect(view.getInt32(988, true)).toBe(out.length);
  return out;
}

describe("editing streamlines", () => {
  let dom: FakeDom;
  let saved: Blob[];
  beforeEach(() => {
    vi.useFakeTimers();
    dom = fakeDocument();
    saved = [];
    vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
    vi.spyOn(URL, "createObjectURL").mockImplementation((b) => (saved.push(b as Blob), "blob:x"));
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  });
  afterEach(() => {
    dom.restore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function opened(group: object = {}, info = INFO) {
    const w = world({ groups: [{ ...sphereGroup(), ...group }], editing: "g1" }, { info });
    const groups = new TrackGroups(w.ctx, w.engines);
    await settle();
    const host = dom.host();
    groups.render(host);
    w.readers[0].evaluations[0].answer([1n, 2n, 3n]);
    await settle();
    const press = (label: string) => dom.find(host, "button", label).click();
    const click = async (at: number[]) => {
      w.views.click(at);
      await vi.advanceTimersByTimeAsync(500);
      await settle();
    };
    const steps = () => [...(host.querySelector(".tf-edits")?.querySelectorAll("li") ?? [])].map((li) => dom.text(li as HTMLElement));
    const drawn = () => read(w.opened[w.opened.length - 1]);
    return { w, groups, host, press, click, steps, drawn, reader: w.readers[0] };
  }

  it("removes the ones clicked, cuts one where it is clicked, and draws and saves the same", async () => {
    const { w, groups, press, click, steps, drawn } = await opened();
    press("Remove one");
    await click([4, 2.2, 0]);
    expect(steps()).toEqual(["1 streamline removed by hand"]);
    // Still waiting: another; one click far from all takes nothing.
    await click([4, 30, 0]);
    await click([4, 0.9, 0]);
    expect(steps()).toEqual(["2 streamlines removed by hand"]);
    press("Cut one");
    await click([5, 3, 0]);
    expect(steps()).toEqual(["2 streamlines removed by hand", "One cut in two"]);
    const lines = [[-10, 3, 0, 5, 3, 0], [5, 3, 0, 10, 3, 0]];
    expect(await drawn()).toEqual(lines);
    // The bundle is drawn from the file just made.
    expect(JSON.stringify((w.ng.layers as { source: unknown }[])[1].source)).toContain("/local/derived-");
    // Cut again: the second half alone goes.
    press("Remove one");
    await click([8, 3, 0]);
    expect(await drawn()).toEqual([lines[0]]);

    await groups.saveTrk();
    await settle();
    expect(await read(saved[0])).toEqual(await drawn());
    expect(w.toasts).toEqual([]);
    groups.dispose();
  });

  it("undoes any step, first or last, and all of them", async () => {
    const { w, groups, host, press, click, steps, drawn } = await opened();
    press("Cut one");
    await click([0, 1, 0]);
    press("Remove one");
    await click([4, 1, 0]);
    await click([4, 2, 0]);
    expect((await drawn()).length).toBe(2);
    const before = structuredClone(w.writes.at(-2));
    // The app's own undo hands back the state before.
    w.setState(before);
    await vi.advanceTimersByTimeAsync(200);
    w.readers[0].evaluations.at(-1)!.answer([1n, 2n, 3n]);
    await vi.advanceTimersByTimeAsync(500);
    expect((await drawn()).length).toBe(3);
    // The cut undone from the list: the half removed is not there now, and nothing else is lost.
    (host.querySelector(".tf-edits")!.querySelector("button") as HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(500);
    expect(steps()).toEqual(["1 streamline removed by hand not there now"]);
    expect((await drawn()).length).toBe(3);
    press("Undo all of them");
    await vi.advanceTimersByTimeAsync(500);
    w.readers[0].reads.at(-1)!.answer();
    await settle();
    expect(w.writes.at(-1)!.groups[0].edits).toBeUndefined();
    expect((await drawn()).length).toBe(3);
    groups.dispose();
  });

  it("trims to a region of the bundle, by a copy of it, and keeps lengths", async () => {
    const { w, groups, press, drawn, steps } = await opened();
    press("Trim");
    await vi.advanceTimersByTimeAsync(500);
    // The sphere of 5 mm round 0: at y = 3, from -4 to 4.
    expect((await drawn())[2]).toEqual([-4, 3, 0, 4, 3, 0]);
    expect(steps()).toEqual(["Trimmed: what is inside a sphere kept 3 changed"]);
    // Moving the sphere later does not move the trim.
    groups["updateRoi"](w.writes.at(-1)!.groups[0], "g1r", { center: [0, 0, 1] });
    expect((w.writes.at(-1)!.groups[0].edits![0] as { region: { center: number[] } }).region.center).toEqual([0, 0, 0]);
    groups.dispose();
  });

  it("draws an edited bundle from its own file also where the store has one level, and goes back to the store", async () => {
    const { w, groups, press, click } = await opened({}, { ...INFO, levels: [INFO.levels[0]] });
    const source = () => JSON.stringify((w.ng.layers as { source: unknown }[])[1].source);
    await vi.advanceTimersByTimeAsync(500);
    expect(source()).not.toContain("derived-");
    press("Remove one");
    await click([4, 2, 0]);
    expect(source()).toContain("derived-");
    press("Undo all of them");
    await vi.advanceTimersByTimeAsync(500);
    expect(source()).not.toContain("derived-");
    expect(w.closed).toHaveLength(1);
    groups.dispose();
  });

  it("does the steps a scene came with, and shows nothing when none is left", async () => {
    const { w, groups, reader, host } = await opened({ edits: [{ op: "length", min: 5 }, { op: "nonsense" }, { op: "remove", lines: ["1", "2", "3"] }] });
    await vi.advanceTimersByTimeAsync(500);
    expect(reader.editings.at(-1)!.map((e) => e.op)).toEqual(["length", "remove"]);
    expect(Array.from(w.visible.get("Group 1")!)).toEqual([]);
    expect(dom.text(host.querySelector(".tf-groups")! as HTMLElement)).toContain("0 after edits");
    groups.dispose();
  });

  it("says what cannot be done with an edited bundle, and why one is too large", async () => {
    const { w, groups } = await opened({ edits: [{ op: "remove", lines: ["1"] }] });
    await groups.saveGroupsToStore();
    expect(w.toasts.at(-1)!.message).toContain("Save .trk keeps the edits");
    groups.dispose();
    const big = await opened({ edits: [{ op: "remove", lines: ["1"] }] }, { ...INFO, levels: [{ ...INFO.levels[0], vertexCount: 60e6 }] });
    await vi.advanceTimersByTimeAsync(500);
    expect(dom.text(big.host)).toContain("Too many to hold here: about 30 million points");
    expect(big.reader.editings).toEqual([]);
    await big.groups.saveTrk();
    expect(big.w.toasts.at(-1)!.message).toContain("its edits cannot be done here");
    big.groups.dispose();
  });

  it("maps the edited streamlines, and hands them on to other plugins", async () => {
    const { w, groups } = await opened({ edits: [{ op: "remove", lines: ["1", "3"] }] });
    await vi.advanceTimersByTimeAsync(500);
    await groups.densityMap(undefined, undefined, 1);
    const map = new Float32Array((await w.opened.at(-1)!.arrayBuffer()).slice(352));
    expect(map.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(20);
    expect(map.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(22);
    const lines = await groups.service().curves("g1", 1e6);
    expect(Array.from(lines.positions)).toEqual([-10, 2, 0, 10, 2, 0]);
    groups.dispose();
  });

  it("takes the regions out of the way while clicks choose streamlines", async () => {
    const { w, press } = await opened();
    const shown = () => w.views.shapes.size;
    expect(shown()).toBe(1);
    press("Remove one");
    expect(shown()).toBe(0);
    // Their layer too, which draws a sphere as a solid in the 3-D view.
    expect([...w.hidden]).toEqual(["tracts regions"]);
    press("Remove one");
    expect(shown()).toBe(1);
    expect(w.hidden.size).toBe(0);
  });
});
