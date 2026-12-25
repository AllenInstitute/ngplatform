/** The plugin with a service that lives in the test: connecting, editing in the views, the panel. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FakeDom, fakeDocument } from "@ngplatform/sdk/testing";
import { signInWindow } from "../client.js";
import { EDITING, SKELETONS } from "../manifest.js";
import { renderPanel } from "../panel.js";
import { start } from "../plugin.js";
import type { Vec3 } from "../client.js";
import type { Tracer } from "../tracer.js";
import { fakeContext, fakeService, fakeWindows, settle, skeletonData, storage, URL_ } from "./fixtures.js";

let dom: FakeDom;
let ends: (() => void)[] = [];
beforeEach(() => {
  dom = fakeDocument();
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
});
afterEach(() => {
  ends.forEach((f) => f());
  ends = [];
  vi.unstubAllGlobals();
  dom.restore();
});

async function open(kind: "skeletons" | "segments", o: Parameters<typeof fakeService>[1] & { state?: unknown; token?: string; blocked?: boolean; tracer?: Partial<Tracer> } = {}, given?: string) {
  const f = fakeContext(o.state);
  const service = fakeService(kind, o);
  const windows = fakeWindows(o.blocked);
  const parts = start(f.ctx, storage(), service.fetch, windows, o.tracer && (async () => ({ images: () => ["image"], warm: () => {}, dispose: () => {}, ...o.tracer }) as Tracer));
  const host = dom.host();
  const off = renderPanel(host, parts);
  ends.push(off, () => parts.dispose());
  if (o.state === undefined && (await parts.session.connect({ url: URL_ }, given))) await parts.session.open("trial");
  await settle();
  const press = async (label: string) => {
    dom.find<HTMLButtonElement>(host, "button", label)!.click();
    await settle();
  };
  return { f, service, host, press, windows, ...parts };
}

/** Voxels to where the test's one section shows them. */
const click = async (f: ReturnType<typeof fakeContext>, at: number[], view: "2d" | "3d" = "2d") => {
  f.views.click([...at, 3], view);
  await settle();
};

describe("connecting", () => {
  it("opens the project, shows its layers and keeps it in the link without a token", async () => {
    const { f, session, host } = await open("skeletons", { token: "secret" }, "secret");
    expect(session.info?.name).toBe("trial");
    expect(f.ng.layers.map((l) => l.source)).toEqual([`${URL_}/image/trial/|zarr3:`, `${URL_}/store/trial/|zarr-vectors:`]);
    expect(f.state()).toEqual({ place: { url: URL_ }, project: "trial" });
    expect(JSON.stringify(f.state())).not.toContain("secret");
    expect([f.context.get(EDITING), f.context.get(SKELETONS)]).toEqual([true, true]);
    expect(host.textContent).toContain("Edits are me's.");
    // Shown once, however often they are asked for.
    session.showLayers();
    expect(f.ng.layers).toHaveLength(2);
  });

  it("asks for a token when the service wants one", async () => {
    const { session, host } = await open("skeletons", { token: "secret" });
    expect(session.wantsToken).toBe(true);
    expect(session.problem).toBeUndefined();
    expect(host.querySelector('input[type="password"]')).toBeTruthy();
  });

  it("takes up the project of a link, adding no layers", async () => {
    const { f, session } = await open("skeletons", { state: { place: { url: URL_ }, project: "trial" } });
    expect(session.info?.name).toBe("trial");
    expect(f.ng.layers).toEqual([]);
  });

  it("takes up a project the app reads from its link later, once", async () => {
    const { f, service, session } = await open("skeletons", { state: null });
    expect(session.place).toBeUndefined();
    f.ctx.state.set({ place: { url: URL_ }, project: "trial" });
    await settle();
    expect(session.info?.name).toBe("trial");
    expect(service.asked.filter((a) => a.path === "v1")).toHaveLength(1);
  });

  it("says when the layers cannot be signed in", async () => {
    const said = /without a token/;
    expect((await open("skeletons", { token: "secret" }, "secret")).host.textContent).toMatch(said);
    expect((await open("skeletons", { token: "secret", public: true }, "secret")).host.textContent).not.toMatch(said);
    expect((await open("skeletons")).host.textContent).not.toMatch(said);
  });

  it("signs in at the service's own page, with an account it takes", async () => {
    const { session, host, press, windows, service, f } = await open("skeletons", { token: "secret", account: "AWS" });
    expect(session.signInWith).toBe("AWS");
    expect(host.textContent).toContain("Or a token you were given");
    await press("Sign in with AWS");
    expect(windows.opened.map((w) => w.url)).toEqual([`${URL_}/login/api/v1/authorize`]);
    // Only what the service's own window says counts.
    windows.say({ token: "evil" }, { origin: "https://evil.example" });
    windows.say({ token: "evil" }, { source: {} });
    windows.say({ token: 3 });
    windows.say(null);
    await settle();
    expect(session.about).toBeUndefined();
    windows.say({ token: "secret", app_urls: [URL_] });
    await settle();
    expect(session.info?.name).toBe("trial");
    expect([windows.opened[0].closed, windows.listeners.size]).toEqual([true, 0]);
    expect(host.textContent).not.toContain("Sign in with AWS");
    expect(JSON.stringify(f.state())).not.toContain("secret");
    // The app's AWS sign-in has no part in it: the service sees its own token, and nothing before.
    expect(service.asked.filter((a) => a.path === "auth_info")).toHaveLength(1);
  });

  it("goes on with the project of a link, and with the open one when a sign-in ends", async () => {
    const o = { token: "secret", account: "AWS", state: { place: { url: URL_ }, project: "trial" } };
    const { session, host, press, windows, f, skeletons } = await open("skeletons", o);
    await press("Sign in with AWS");
    windows.say({ token: "secret" });
    await settle();
    expect(session.info?.name).toBe("trial");
    const layers = f.ng.layers.length;
    o.token = "new";
    await skeletons.add([1, 2, 3]);
    await settle();
    expect(f.toasts().at(-1)).toMatch(/^Not done/);
    expect(host.textContent).toContain("Your sign-in has ended");
    await press("Sign in with AWS");
    windows.say({ token: "new" });
    await settle();
    expect([session.mayEdit, session.wantsToken, session.problem, f.ng.layers.length]).toEqual([true, false, undefined, layers]);
  });

  it("looks on without a sign-in that has ended, where anybody may look", async () => {
    const o = { token: "secret", account: "AWS", public: true };
    const { session, host, press, windows } = await open("skeletons", o, "secret");
    expect(session.mayEdit).toBe(true);
    o.token = "new";
    expect(await session.connectAgain({ url: URL_ })).toBe(true);
    await settle();
    expect([session.info?.name, session.mayEdit, session.problem]).toEqual(["trial", false, undefined]);
    expect(host.textContent).toContain("You can look. Sign in to edit.");
    await press("Sign in with AWS");
    windows.say({ token: "new" });
    await settle();
    expect(session.mayEdit).toBe(true);
    // A token given just now that is wrong is said to be, and not passed over.
    expect(await session.connect({ url: URL_ }, "typo")).toBe(false);
    expect(session.problem).toContain("Sign in");
  });

  it("has one sign-in at a time: another takes the window over", async () => {
    const windows = fakeWindows();
    const first = signInWindow(`${URL_}/a`, windows);
    const second = signInWindow(`${URL_}/b`, windows);
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(windows.listeners.size).toBe(1);
    windows.say({ token: "of b" });
    expect(await second).toBe("of b");
    expect(windows.listeners.size).toBe(0);
    // Nothing is said about the one that was left.
    const { f, session, press } = await open("skeletons", { token: "secret", account: "AWS" });
    await press("Sign in with AWS");
    void session.signIn();
    await settle();
    expect(f.toasts()).toEqual([]);
  });

  it("says when the window is blocked or closed", async () => {
    const blocked = await open("skeletons", { token: "secret", account: "AWS", blocked: true });
    await blocked.press("Sign in with AWS");
    expect(blocked.f.toasts()[0]).toMatch(/blocked/);
    vi.useFakeTimers();
    try {
      const windows = fakeWindows();
      const token = signInWindow(URL_, windows);
      const said = expect(token).rejects.toThrow(/closed before/);
      windows.opened[0].close();
      await vi.advanceTimersByTimeAsync(1000);
      await said;
      // The token may come just before the window closes.
      const quick = signInWindow(URL_, windows);
      windows.opened[1].close();
      await vi.advanceTimersByTimeAsync(400);
      windows.say({ token: "t" });
      expect(await quick).toBe("t");
      expect(windows.listeners.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("changes nothing for who may only look", async () => {
    const { f, service, session, skeletons } = await open("skeletons", { role: "view" });
    expect(session.mayEdit).toBe(false);
    expect(f.context.get(EDITING)).toBe(false);
    await skeletons.add([1, 2, 3]);
    expect(service.bodies("v1/trial/edit")).toEqual([]);
    expect(f.toasts()[0]).toMatch(/not change it/);
  });
});

describe("skeletons", () => {
  it("does nothing on a click until a mode is chosen, and nothing once the project is closed", async () => {
    const { f, service, skeletons, session, press } = await open("skeletons");
    await click(f, [100, 100, 10]);
    expect(skeletons.skeleton).toBeUndefined();
    await press("Add");
    expect(skeletons.mode).toBe("add");
    session.close();
    session.changed();
    expect(skeletons.mode).toBe("off");
    await click(f, [100, 100, 10]);
    expect(service.bodies("v1/trial/edit")).toEqual([]);
  });

  it("selects what is under the mouse, and adds nodes one to another", async () => {
    const { f, service, skeletons, press, host } = await open("skeletons");
    await press("Select");
    f.point([200, 100, 10, 3], { trial: { value: "1" } });
    await click(f, [200, 100, 10]);
    expect(skeletons.active).toBe(2);
    expect(host.textContent).toContain("4 nodes");
    // The node three is drawn there: clicked by where it shows.
    await click(f, [303, 102, 10]);
    expect(skeletons.active).toBe(3);
    await press("Add");
    // Two clicks at once: the second is joined to what the first makes.
    f.views.click([400, 100, 10, 3], "2d");
    f.views.click([500, 100, 10, 3], "2d");
    await settle();
    expect(service.bodies("v1/trial/edit").map((b) => (b.steps as unknown[])[0])).toMatchObject([
      { do: "create", parent: 3, radius: 50 },
      { do: "create", parent: 100, radius: 50 },
    ]);
    const xyz = (service.bodies("v1/trial/edit")[0].steps as { xyz: number[] }[])[0].xyz;
    expect(xyz.map(Math.round)).toEqual([3200, 800, 400]);
    expect(skeletons.active).toBe(101);
    expect(skeletons.skeleton!.nodes.size).toBe(6);
    expect(skeletons.drawing()!.links).toHaveLength(5);
  });

  it("does not put a node where a click in the 3-D view happened to land", async () => {
    const { f, service, skeletons, press } = await open("skeletons");
    await skeletons.open("1", 3);
    await press("Add");
    await click(f, [700, 700, 10], "3d");
    expect(service.bodies("v1/trial/edit")).toEqual([]);
    expect(f.toasts().at(-1)).toMatch(/in a section/);
  });

  it("moves the selected node when it is dragged, once it is let go", async () => {
    const { f, service, skeletons, press } = await open("skeletons");
    await skeletons.open("1", 3);
    expect(f.views.shapes.size).toBe(0);
    await press("Select");
    f.views.drag("node", { at: [310, 110, 10, 3] }, false);
    await settle();
    expect(service.bodies("v1/trial/edit")).toEqual([]);
    f.views.drag("node", { at: [320, 120, 10, 3] }, true);
    await settle();
    expect(service.bodies("v1/trial/edit")).toMatchObject([{ kind: "move node", steps: [{ do: "move", id: 3 }] }]);
    expect(skeletons.node!.xyz.map(Math.round)).toEqual([2560, 960, 400]);
  });

  it("drops what counted on an edit that failed", async () => {
    const { f, service, skeletons, session, press } = await open("skeletons");
    await skeletons.open("1", 3);
    await press("Add");
    service.answers.edit = new Error("chunk is full");
    f.views.click([400, 100, 10, 3], "2d");
    f.views.click([500, 100, 10, 3], "2d");
    await settle();
    expect(service.bodies("v1/trial/edit")).toHaveLength(1);
    expect(f.toasts()).toEqual(["Not done: chunk is full"]);
    expect(session.pending).toBe(0);
    delete service.answers.edit;
    await click(f, [400, 100, 10]);
    expect(service.bodies("v1/trial/edit")).toHaveLength(2);
    expect(session.pending).toBe(0);
  });

  it("shows what others did to the skeleton being edited", async () => {
    const { service, skeletons, session, f, host } = await open("skeletons");
    await skeletons.open("1", 3);
    service.held["1"].positions[6] = 9999;
    service.held["1"].last_op = service.entry("ann", "move node", { objects: ["1"] });
    await session.poll();
    await settle();
    expect(skeletons.node!.xyz[0]).toBe(9999);
    expect(skeletons.active).toBe(3);
    expect(f.raw.viewer.reloadData).toHaveBeenCalledWith(`${URL_}/store/trial/`);
    expect(host.textContent).toContain("ann, now");
  });

  it("works by keys at the mouse, whatever the mode", async () => {
    const { f, service, skeletons } = await open("skeletons");
    await skeletons.open("1", 3);
    f.commands.get("proofreading.addHere")!();
    expect(f.toasts().at(-1)).toMatch(/over a view/);
    f.point([600, 100, 10, 3]);
    f.commands.get("proofreading.addHere")!();
    f.commands.get("proofreading.toggleEnd")!();
    await settle();
    expect(service.bodies("v1/trial/edit").map((b) => b.kind)).toEqual(["add node", "tag"]);
    expect(skeletons.node!.tags).toEqual(["ends"]);
    expect(skeletons.mode).toBe("off");
  });

  it("finds the way to a click in the image, again by way of another, and keeps it as one edit", async () => {
    const asked: Vec3[][] = [];
    const trace = async (places: Vec3[]) => {
      asked.push(places);
      // Straight from place to place, with a node at each.
      return { line: places, nodes: places.slice(1).map((xyz, i) => ({ xyz, radius: i === 0 ? 40 : undefined })), length: 1234, faint: false };
    };
    const { f, service, skeletons, host, press } = await open("skeletons", { tracer: { trace } });
    await skeletons.open("1", 3);
    skeletons.mode = "trace";
    // Voxels are 8 x 8 x 40 nm; node 3 is at 300, 100, 10.
    await click(f, [500, 100, 10]);
    expect(asked).toEqual([[[2400, 800, 400], [4000, 800, 400]]]);
    expect(service.bodies("v1/trial/edit")).toEqual([]);
    expect(host.textContent).toContain("1.23 µm, 1 nodes");
    // It should have gone through here.
    await click(f, [400, 160, 10]);
    expect(asked[1]).toEqual([[2400, 800, 400], [3200, 1280, 400], [4000, 800, 400]]);
    expect(skeletons.drawing()!.trail).toHaveLength(3);
    await press("Keep");
    expect(service.bodies("v1/trial/edit")).toEqual([
      { kind: "trace", steps: [{ do: "create", xyz: [3200, 1280, 400], parent: 3, radius: 40 }, { do: "create", xyz: [4000, 800, 400], parent: "last", radius: 40 }] },
    ]);
    expect(skeletons.trail).toBeUndefined();
    expect(skeletons.node).toMatchObject({ xyz: [4000, 800, 400], parent: 100 });
    // Another click goes on from there; leaving the mode lets it go.
    await click(f, [600, 100, 10]);
    expect(asked[2]![0]).toEqual([4000, 800, 400]);
    skeletons.mode = "select";
    expect(skeletons.trail).toBeUndefined();
  });

  it("says why there is no path, and keeps none", async () => {
    const { f, service, skeletons, host } = await open("skeletons", { tracer: { trace: () => Promise.reject(new Error("That place is outside the image.")) } });
    await skeletons.open("1", 3);
    skeletons.mode = "trace";
    await click(f, [500, 100, 10]);
    expect(host.textContent).toContain("That place is outside the image.");
    await skeletons.keep();
    expect(service.bodies("v1/trial/edit")).toEqual([]);
    expect(f.toasts().at(-1)).toContain("There is no path to keep");
  });

  it("reads widths across each branch, leaving nodes where the image shows no edge", async () => {
    const asked: { along: Vec3 }[][] = [];
    const { service, skeletons, press, f } = await open("skeletons", { tracer: { widths: async (places) => (asked.push(places), places.map((_, i) => (i === 3 ? undefined : { radius: 10 + i, middle: [0, 0, 0] as Vec3 }))) } });
    await skeletons.open("1", 2);
    await press("Read all widths from the image");
    expect(asked[0].map((p) => p.along.map(Math.round))).toEqual([[-1, 0, 0], [-1, 0, 0], [-1, 0, 0], [0, -1, 0]].map((v) => v.map((x) => x + 0)).map((v) => v.map((x) => (x === 0 ? expect.closeTo(0) : x))));
    expect(service.bodies("v1/trial/edit")[0]).toEqual({ kind: "set radius", steps: [1, 2, 3].map((id, i) => ({ do: "set", id, radius: 10 + i })) });
    expect(skeletons.node?.radius).toBe(11);
    expect(f.toasts().at(-1)).toContain("1 of 4 nodes keep their radius");
  });

  it("puts a synapse from the selected node, and links what is clicked next to it", async () => {
    const { f, service, skeletons, host } = await open("skeletons");
    await skeletons.open("1", 3);
    skeletons.mode = "synapse";
    await click(f, [330, 110, 10]);
    expect(service.bodies("v1/trial/edit")).toEqual([
      { kind: "add synapse", steps: [{ do: "synapse", xyz: [2640, 880, 400] }, { do: "link", synapse: "last", node: 3, relation: "pre" }] },
    ]);
    expect(skeletons.synapse).toBe(100);
    // Its mark, joined to the node by a line of its own.
    const drawing = skeletons.drawing()!;
    expect(drawing.marks.filter((m) => m.look === "out")).toHaveLength(1);
    expect(drawing.thin).toHaveLength(1);
    // A node of another skeleton, as the service finds it.
    service.answers.nearest = { id: 90, skeleton: "9" };
    await click(f, [500, 500, 10]);
    expect(service.bodies("v1/trial/edit")[1]).toEqual({ kind: "link synapse", steps: [{ do: "link", synapse: 100, node: 90, relation: "post" }] });
    await settle();
    expect(host.textContent).toContain("This skeleton is before 1 and after 0");
    expect(host.textContent).toContain("after it: skeleton 9");
    // Another node: the next click begins another synapse.
    skeletons.select(2);
    expect(skeletons.synapse).toBeUndefined();
  });

  it("offers no tracing, synapses or files where the service is from before them, and says so", async () => {
    const offered = async (older: boolean) => {
      const { host, skeletons } = await open("skeletons", { older });
      await skeletons.open("1", 3);
      await settle();
      return [...["Trace", "Synapse", "Add SWC files…", "Save as SWC"].map((t) => [...host.querySelectorAll("button")].some((b) => b.textContent === t)), host.textContent!.includes("older than the app")];
    };
    expect(await offered(false)).toEqual([true, true, true, true, false]);
    expect(await offered(true)).toEqual([false, false, false, false, true]);
  });

  it("lists what is odd, goes there, and lists it no more once it is said to be right", async () => {
    const { service, skeletons, host } = await open("skeletons");
    service.held["1"] = skeletonData("1", [[1, 0, 0, 0, 0], ...[1, 2, 3, 4, 5].map((i): [number, number, number, number, number] => [i + 1, i, 100 * i, 0, 0]), [7, 6, 2000, 0, 0]]);
    await skeletons.open("1");
    await settle();
    expect(skeletons.warnings().map((w) => [w.kind, w.node])).toEqual([["jump", 7]]);
    expect(host.textContent).toContain("Jump: a link 15 times as long as most");
    await skeletons.check(7);
    await settle();
    expect(skeletons.active).toBe(7);
    expect(service.bodies("v1/trial/edit").at(-1)).toMatchObject({ steps: [{ do: "tag", id: 7, label: "checked", on: true }] });
    expect(skeletons.warnings()).toEqual([]);
  });

  it("has no control inside another's label", async () => {
    const { skeletons, host } = await open("skeletons");
    await skeletons.open("1", 3);
    await skeletons.tag("spine", true);
    await settle();
    // A click on a label presses its first control, and gives that its name.
    for (const label of host.querySelectorAll("label")) expect(label.querySelectorAll("button, input, select")[0]?.tagName, label.textContent ?? "").not.toBe("BUTTON");
  });

  it("goes to a task and on to the next", async () => {
    const { f, service, session, skeletons, press, host } = await open("skeletons");
    const task = { kind: "end", instructions: "Go on, or mark it.", node: 4, object: "1", status: "open" as const, assignee: null, note: "" };
    service.tasks.push({ ...task, id: 1, title: "Open end", point: [1600, 1600, 400] }, { ...task, id: 2, title: "Another", node: 91, object: "9", point: [4800, 4000, 400] });
    await session.refresh();
    await press("Next task");
    expect(skeletons.active).toBe(4);
    expect(f.ng.position.map(Math.round)).toEqual([200, 200, 10, 3]);
    expect(host.textContent).toContain("Go on, or mark it.");
    await press("Done");
    expect(service.tasks[0].status).toBe("done");
    expect(skeletons.active).toBe(91);
  });
});

describe("segments", () => {
  const picked = (node: number, object: string) => ({ node, object, xyz: [800, 800, 400], away_nm: 0 });

  it("merges the two that are clicked, and shows what they became", async () => {
    const { f, service, segments, press } = await open("segments");
    expect(f.ng.layers.at(-1)!.source).toBe(`graphene://${URL_}/segmentation/table/trial`);
    expect(f.context.get(SKELETONS)).toBe(false);
    f.ng.layers.at(-1)!.segments = ["11", "12", "13"];
    await press("Merge");
    service.answers.at = picked(1, "11");
    await click(f, [100, 100, 10]);
    expect(segments.mayMerge).toBe(false);
    service.answers.at = picked(2, "12");
    await click(f, [110, 100, 10]);
    expect(segments.mayMerge).toBe(true);
    service.answers.merge = { op: 1, old_roots: ["11", "12"], new_roots: ["20"] };
    await press("Merge the two");
    expect(service.bodies("v1/trial/merge")).toEqual([{ points: [{ node: 1, xyz: [800, 800, 400] }, { node: 2, xyz: [800, 800, 400] }] }]);
    expect(f.ng.layers.at(-1)!.segments).toEqual(["13", "20"]);
    expect(segments.ends).toEqual([]);
  });

  it("shows surfaces from their own store, which follow the edits as well", async () => {
    const { f, service, session, press } = await open("segments", { surfaces: "https://bucket.example/base/meshes.zv/" });
    f.ng.layers.at(-1)!.segments = ["11", "13"];
    await press("Show surfaces");
    const shown = f.ng.layers.at(-1)!;
    expect(shown.source).toBe(`https://bucket.example/base/meshes.zv/|zarr-vectors:#changes=${encodeURIComponent(`${URL_}/v1/trial/`)}`);
    expect(shown.segments).toEqual(["11", "13"]);
    const count = f.ng.layers.length;
    session.showSurfaces();
    expect(f.ng.layers.length).toBe(count);
    service.entry("ann", "split", { old_roots: ["11"], new_roots: ["30", "31"] });
    await session.poll();
    await settle();
    expect(f.ng.layers.slice(-2).map((l) => l.segments)).toEqual([["13", "30", "31"], ["13", "30", "31"]]);
    // A layer that shows none of them, and so everything, goes on doing that.
    f.ng.layers.at(-2)!.segments = [];
    service.entry("ann", "merge", { old_roots: ["30", "31"], new_roots: ["40"] });
    await session.poll();
    await settle();
    expect(f.ng.layers.slice(-2).map((l) => l.segments)).toEqual([[], ["13", "40"]]);
  });

  it("splits between two groups on one segment, after a look", async () => {
    const { f, service, segments, press, host } = await open("segments");
    await press("Split");
    service.answers.at = picked(1, "11");
    await click(f, [100, 100, 10]);
    segments.side = "blue";
    await click(f, [100, 100, 10]);
    expect(f.toasts().at(-1)).toMatch(/in a group already/);
    service.answers.at = picked(5, "12");
    await click(f, [100, 100, 10]);
    expect(f.toasts().at(-1)).toMatch(/on one segment/);
    service.answers.at = picked(2, "11");
    await click(f, [100, 100, 10]);
    expect(segments.maySplit).toBe(true);
    service.answers.split_preview = { links: 2, places: [], parts: [{ supervoxels: 7, side: "sources", points: [1, 2, 3] }, { supervoxels: 5, side: "sinks", points: [4, 5, 6] }] };
    await press("Preview");
    expect(host.textContent).toContain("2 links cut: 7 red, 5 blue");
    expect(segments.drawing()!.marks.map((m) => m.look)).toEqual(["redPart", "bluePart", "red", "blue"]);
    service.answers.split = { op: 1, old_roots: ["11"], new_roots: ["21", "22"] };
    await segments.split();
    await settle();
    expect(f.ng.layers.at(-1)!.segments).toEqual(["12", "21", "22"]);
  });

  it("divides a supervoxel that is marked on both sides, where the clicks were", async () => {
    const { f, service, segments, press, host } = await open("segments", { layered: true });
    await press("Split");
    service.answers.at = picked(1, "11");
    await click(f, [100, 100, 10]);
    await click(f, [101, 100, 10]);
    expect(f.toasts().at(-1)).toMatch(/in a group already/);
    segments.side = "blue";
    await click(f, [102, 100, 10]);
    expect([segments.divides, segments.maySplit]).toEqual([true, true]);
    expect(host.textContent).toContain("divided between them where it is narrowest");
    service.answers.split = { op: 2, old_roots: ["11"], new_roots: ["21", "22"], divided: [1] };
    await press("Split the segment");
    expect(service.bodies("v1/trial/split")).toEqual([{ sources: [{ node: 1, xyz: [800, 800, 400] }], sinks: [{ node: 1, xyz: [816, 800, 400] }], divide: true }]);
    expect(f.raw.viewer.reloadData).toHaveBeenCalledWith("/labels/trial/");
    expect(f.ng.layers.at(-1)!.segments).toEqual(["21", "22"]);
  });

  it("follows what others did to the segments shown", async () => {
    const { f, service, session, segments, press } = await open("segments");
    f.ng.layers.at(-1)!.segments = ["11", "13"];
    await press("Merge");
    service.answers.at = picked(1, "11");
    await click(f, [100, 100, 10]);
    service.entry("ann", "split", { old_roots: ["11"], new_roots: ["30", "31"] });
    service.entry("ann", "merge", { old_roots: ["31", "40"], new_roots: ["50"] });
    await session.poll();
    await settle();
    expect(f.ng.layers.at(-1)!.segments).toEqual(["13", "30", "50"]);
    expect(segments.ends).toEqual([]);
  });
});

describe("Ctrl+Z", () => {
  it("takes back whichever came last, the person's edit or the workspace's change, as one history", async () => {
    const { f, service, session } = await open("skeletons");
    const undo = async () => {
      f.commands.get("proofreading.undo")!();
      await settle();
    };
    const redo = async () => {
      f.commands.get("proofreading.redo")!();
      await settle();
    };
    const asked = () => service.asked.filter((a) => a.path === "v1/trial/undo" || a.path === "v1/trial/redo").length;
    await session.edit((api) => api.edit("add", [{ do: "create", xyz: [1, 2, 3], parent: 1 }]), () => {});
    const op = service.log[0].op;
    // A layer was hidden after the edit: that is taken back first.
    f.steps.undo = { label: "Hide", time: Date.now() + 1000 };
    await undo();
    expect(f.raw.commands.invoke).toHaveBeenLastCalledWith("edit.undo");
    expect(asked()).toBe(0);
    // Then the edit.
    f.steps.undo = { label: "Add layer", time: 1 };
    f.steps.redo = { label: "Hide", time: Date.now() + 1000 };
    service.answers.undo = { op: op + 1, undone: op, kind: "add" };
    await undo();
    expect(asked()).toBe(1);
    // Redo: the one made first comes back first.
    service.answers.redo = { op: op + 2, redone: op, kind: "add" };
    await redo();
    expect(asked()).toBe(2);
    await redo();
    expect(f.raw.commands.invoke).toHaveBeenLastCalledWith("edit.redo");
    f.steps.undo = f.steps.redo = undefined;
    await redo();
    expect(f.toasts().at(-1)).toBe("Nothing to redo.");
  });
});
