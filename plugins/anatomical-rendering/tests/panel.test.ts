/**
 * The Anatomical rendering panel, drawn into the SDK's stand-in document against a
 * context with a stand-in render service: its empty state, its cards and
 * controls (all made with the SDK's parts), updated in place, the image's
 * axes checked first, and the jobs (stills, movies, splats) kept across a
 * reload with their progress and cancel.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FakeDom, fakeDocument } from "@ngplatform/sdk/testing";
import { moveKeyframe, plugin, readSaved } from "../plugin.js";
import { fakeContext, frame3d, IMAGE, XYZ } from "./fake_context.js";

const PANEL = "anatomicalRendering.panel";

/** Every context activated in a test: switched off after it. */
const active: ReturnType<typeof fakeContext>[] = [];

async function activate(f: ReturnType<typeof fakeContext>) {
  active.push(f);
  await plugin.activate(f.ctx);
}

async function open(dom: FakeDom, f: ReturnType<typeof fakeContext>) {
  await activate(f);
  const host = dom.host();
  const dispose = f.panels.get(PANEL)!(host);
  // Connected to the stand-in computer: its GPU shows in Remote.
  await vi.waitFor(() => expect(dom.text(host)).toContain("Test GPU"));
  return { host, dispose: dispose as () => void };
}

/** The cards (the parts folded inside them are not cards). */
const cards = (host: HTMLElement) => [...host.querySelectorAll("details")].filter((d) => d.querySelector(".card-title") !== null);
/** The card titled `title`, or the part folded in one. */
const cardOf = (dom: FakeDom, host: HTMLElement, title: string) => [...host.querySelectorAll("details")].find((d) => dom.text(d.querySelector(".card-title") ?? d.querySelector("summary")!) === title)!;

describe("the Anatomical panel", () => {
  let dom: FakeDom;
  beforeEach(() => {
    dom = fakeDocument();
  });
  afterEach(() => {
    for (const f of active.splice(0)) for (const off of f.ctx.subscriptions.splice(0)) off();
    dom.restore();
  });

  it("offers to open data while the scene has no image it can render, and shows only where it renders", async () => {
    const f = fakeContext();
    await activate(f);
    const host = dom.host();
    f.panels.get(PANEL)!(host);
    const empty = host.querySelector<HTMLElement>(".empty-state")!;
    expect(dom.text(empty)).toBe("No OME-Zarr or N5 image in this scene. Open data…");
    empty.querySelector("button")!.click();
    expect(f.invoked).toEqual(["dataset.add"]);
    expect(host.querySelector<HTMLInputElement>("input.switch")!.disabled).toBe(true);
    const shown = cards(host).filter((d) => !d.hidden).map((d) => dom.text(d.querySelector(".card-title")!));
    expect(shown).toEqual(["Where it renders"]);
  });

  it("is cards of SDK parts: every on/off control a toggle or a checkbox, what a person chooses first, where it renders last", async () => {
    const f = fakeContext({ layers: [IMAGE], axes: { brain: XYZ } });
    const { host } = await open(dom, f);
    const titles = cards(host).map((d) => dom.text(d.querySelector(".card-title")!));
    // Last, where it renders: this browser renders unless a computer is chosen there.
    expect(titles).toEqual(["Look", "Cut", "Light", "Picture", "Regions", "Objects", "Detail", "Where it renders"]);
    const boxes = host.querySelectorAll<HTMLInputElement>("input[type=checkbox]");
    expect(boxes.length).toBeGreaterThan(5);
    for (const b of boxes) {
      let e: HTMLElement | null = b;
      while (e && !(e.tagName === "LABEL" && e.className.split(" ").includes("choice"))) e = e.parentNode as HTMLElement | null;
      expect(e, "an on/off control made with toggle() or checkbox()").not.toBeNull();
    }
    // Nothing styled inline, and the splats no longer marked as in progress (a real fit has run end to end).
    expect(host.querySelectorAll("[style]")).toHaveLength(0);
    expect(cardOf(dom, host, "3-D copy for the web (splat)").querySelector(".chip")).toBeNull();
    // The status line says nothing while all is well and Render is off (no "off", no GPU: Remote shows it).
    expect(host.querySelector<HTMLElement>(".status-line")!.hidden).toBe(true);
  });

  it("updates in place: a change of state keeps the elements and shows the new value", async () => {
    const f = fakeContext({ layers: [IMAGE], axes: { brain: XYZ } });
    const { host } = await open(dom, f);
    const cards = host.querySelectorAll("details");
    const inputs = host.querySelectorAll("input");
    const exposure = host.querySelector<HTMLInputElement>("input.num-input[aria-label=Exposure]")!;
    f.ctx.state.set({ ...readSaved(f.state()), exposure: 2.5 });
    expect(exposure.value).toBe("2.5");
    // Typing in it: an undo arriving meanwhile waits until the box is left.
    exposure.focus();
    exposure.value = "3";
    f.ctx.state.set({ ...readSaved(f.state()), exposure: 1 });
    expect(exposure.value).toBe("3");
    exposure.blur();
    expect(exposure.value).toBe("1");
    expect(host.querySelectorAll("details")).toEqual(cards);
    expect(host.querySelectorAll("input")).toEqual(inputs);
  });

  it("writes no state from viewing alone", async () => {
    const f = fakeContext({ layers: [IMAGE], axes: { brain: XYZ } });
    const set = vi.spyOn(f.ctx.state, "set");
    await open(dom, f);
    f.setLayers([IMAGE]);
    expect(set).not.toHaveBeenCalled();
  });

  it("hides what this browser's renderer cannot do: region colours, the jar, finer detail", async () => {
    const f = fakeContext({ layers: [IMAGE], axes: { brain: XYZ }, state: { where: "browser" } });
    await activate(f);
    const host = dom.host();
    f.panels.get(PANEL)!(host);
    expect(cardOf(dom, host, "Regions").hidden).toBe(true);
    expect(dom.text(host)).not.toContain("Hide the jar");
    expect(dom.text(host)).not.toContain("Finer detail");
    expect(dom.text(cardOf(dom, host, "Where it renders"))).not.toContain("Computer");
  });

  it("checks the image's axes first: a 2-D image is not rendered, and says why", async () => {
    const flat = { names: ["y", "x"], units: ["m", "m"] };
    const f = fakeContext({ layers: [IMAGE], axes: { brain: flat } });
    const { host } = await open(dom, f);
    expect(dom.text(cardOf(dom, host, "Look"))).toContain("This image has 2 spatial axes: rendering needs x, y and z.");
    dom.check(host.querySelector<HTMLInputElement>("input.switch")!, true);
    expect(f.toasts.at(-1)).toMatch(/rendering needs x, y and z/);
    expect(readSaved(f.state()).on).toBe(false);
    expect(f.services.get("workstation")!.asked("POST", /^render\/sessions$/)).toHaveLength(0);
  });

  it("offers a choice of channel and time point on a computer, each a new session and one undo step; this browser refuses them", async () => {
    const tc = { names: ["t", "c'", "z", "y", "x"], units: ["s", "", "m", "m", "m"], bounds: { lower: [0, 0, 0, 0, 0], upper: [12, 3, 10, 10, 10] } };
    const f = fakeContext({ layers: [IMAGE], axes: { brain: tc }, state: { on: true, layer: "brain" } });
    const service = f.services.get("workstation")!;
    service.volume = { channels: 3, times: 12, axes: ["t", "c", "z", "y", "x"] };
    const set = vi.spyOn(f.ctx.state, "set");
    const { host } = await open(dom, f);
    await vi.waitFor(() => expect(service.asked("POST", /^render\/sessions$/)).toHaveLength(1));
    const rendering = cardOf(dom, host, "Look");
    // The controls in place of a note that only the first is rendered.
    expect(dom.text(rendering)).not.toContain("is rendered");
    const channel = rendering.querySelector<HTMLSelectElement>("select[aria-label=Channel]")!;
    expect([...channel.querySelectorAll("option")].map((o) => o.textContent)).toEqual(["0", "1", "2"]);
    const time = rendering.querySelector<HTMLInputElement>("input[type=range][aria-label=\"Time point\"]")!;
    expect([time.getAttribute("min"), time.getAttribute("max")]).toEqual(["0", "11"]);
    // The first session asked for the first of each (nothing said: the computer's default).
    expect((service.asked("POST", /^render\/sessions$/)[0].body as { volume: Record<string, unknown> }).volume.channel).toBeUndefined();

    channel.value = "2";
    dom.fire(channel, "change");
    expect(set).toHaveBeenCalledTimes(1);
    expect(readSaved(f.state()).volumeAt).toEqual({ "https://example.org/brain.ome.zarr": { channel: 2, time: 0 } });
    await vi.waitFor(() => expect(service.asked("POST", /^render\/sessions$/)).toHaveLength(2));
    expect((service.asked("POST", /^render\/sessions$/)[1].body as { volume: Record<string, unknown> }).volume).toMatchObject({ channel: 2 });
    expect(service.asked("DELETE", /^render\/sessions\/workstation-s1$/)).toHaveLength(1);

    time.value = "5";
    dom.fire(time, "change");
    expect(set).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(service.asked("POST", /^render\/sessions$/)).toHaveLength(3));
    expect((service.asked("POST", /^render\/sessions$/)[2].body as { volume: Record<string, unknown> }).volume).toMatchObject({ channel: 2, time: 5 });

    // Undo puts the state back: the session follows, and the controls show it.
    f.ctx.state.set({ ...readSaved(f.state()), volumeAt: {} });
    await vi.waitFor(() => expect(service.asked("POST", /^render\/sessions$/)).toHaveLength(4));
    expect(channel.value).toBe("0");

    f.ctx.state.set({ ...readSaved(f.state()), where: "browser" });
    expect(dom.text(rendering)).toContain("this browser renders an image with one of each");
    expect(rendering.querySelector("select[aria-label=Channel]")).toBeNull();
  });

  it("shows the computer's GPU budget in use and its queue in Remote, quietly, and a splat warning", async () => {
    const f = fakeContext({ layers: [IMAGE], axes: { brain: XYZ } });
    const service = f.services.get("workstation")!;
    service.info = {
      budget: { total_mb: 38912, used_mb: 12595, free_mb: 26317, held: [] },
      queue: { running: { kind: "movie", id: "m1" }, waiting: [{ kind: "still", id: "s2" }], max_waiting: 8 },
      splats: { python: "/x/python", ready: true, gsplat: "1.5.0", pinned: "1.4.0", warning: "gsplat 1.5.0: the fit is written for 1.4.0 (pip install gsplat==1.4.0)" },
    };
    const { host } = await open(dom, f);
    expect(dom.text(cardOf(dom, host, "Where it renders"))).toContain("Test GPU · GPU: 12.3 of 38 GB in use · 1 job running, 1 waiting");
    expect(dom.text(cardOf(dom, host, "3-D copy for the web (splat)"))).toContain("gsplat 1.5.0: the fit is written for 1.4.0");
  });

  it("lists a job waiting its turn with its place", async () => {
    const f = fakeContext({ layers: [IMAGE], axes: { brain: XYZ }, state: { on: true, layer: "brain" } });
    const service = f.services.get("workstation")!;
    service.jobStart = { status: "queued", progress: 0, message: "waiting for 2 jobs ahead", queue_position: 2, jobs_ahead: 2 };
    const { host } = await open(dom, f);
    await vi.waitFor(() => expect(service.asked("POST", /^render\/sessions$/)).toHaveLength(1));
    f.drawers.at(-1)!.draw(frame3d());
    dom.find(host, "button", "Take a picture").click();
    await vi.waitFor(() => expect(dom.text(cardOf(dom, host, "Picture"))).toContain("waiting, 2 jobs ahead"));
  });

  it("renders each image by its own switch: the one selected in Layers, with its own preset", async () => {
    const VOI = { ...IMAGE, name: "voi", sources: ["zarr://https://example.org/voi.ome.zarr"] };
    const f = fakeContext({ layers: [IMAGE, VOI], axes: { brain: XYZ, voi: XYZ } });
    f.services.get("workstation")!.presets = ["HiP-CT brain", "Translucent tissue"].map((name) => ({ name, modality: "", description: "", density: 40 }));
    const { host } = await open(dom, f);
    const words = () => host.querySelector("label.choice")!.querySelector("span")!.textContent;
    const flip = () => {
      const sw = host.querySelector<HTMLInputElement>("input.switch")!;
      dom.check(sw, !sw.checked);
    };
    // Each image in the list, with whether it is rendered, and the one whose settings show pressed.
    const list = () => [...host.querySelector(".ar-layers")!.querySelectorAll("li")].map((l) => [l.querySelector("input")!.checked, l.querySelector("button")!.textContent, l.querySelector("button")!.getAttribute("aria-pressed")]);
    f.select("voi");
    await vi.waitFor(() => expect(list()).toEqual([[false, "brain", "false"], [false, "voi", "true"]]));
    expect(words()).toBe("Render off");
    // Switched on: rendered beside the first image (on by default, as a scene of before had it), which stays first.
    flip();
    let saved = readSaved(f.state());
    expect(saved.looks).toEqual({ brain: { on: true }, voi: { on: true } });
    expect(saved.on).toBe(true);
    expect(words()).toBe("Render on");
    expect(list()).toEqual([[true, "brain", "false"], [true, "voi", "true"]]);
    // Its preset is its own: the other image keeps the default.
    host.querySelector<HTMLElement>('button[data-tile="Translucent tissue"]')!.click();
    expect(readSaved(f.state()).looks.voi.preset).toBe("Translucent tissue");
    expect(readSaved(f.state()).looks.brain.preset).toBeUndefined();
    expect(readSaved(f.state()).preset).not.toBe("Translucent tissue");
    // The first one selected and switched off: the other stays rendered, and is now the one the crops are of.
    f.select("brain");
    await vi.waitFor(() => expect(list()[0][2]).toBe("true"));
    expect(words()).toBe("Render on");
    flip();
    saved = readSaved(f.state());
    expect(saved.looks).toEqual({ brain: { on: false }, voi: { on: true, preset: "Translucent tissue" } });
    expect(saved.layer).toBe("voi");
    expect(saved.on).toBe(true);
    expect(words()).toBe("Render off");
  });

  it("switches a Zarr Vectors layer's rendering on and off by its own switch, as an image's", async () => {
    const CELLS = { name: "cells", type: "segmentation", sources: ["gs://b/cells.zv/|zarr-vectors:"], visible: true } as typeof IMAGE;
    // Alone (no image): on by default, the switch turns it off and on again.
    const alone = fakeContext({ layers: [CELLS], axes: { cells: XYZ }, state: { on: true } });
    await activate(alone);
    const one = { host: dom.host(), dispose: () => {} };
    one.dispose = alone.panels.get(PANEL)!(one.host) as () => void;
    await vi.waitFor(() => expect(dom.text(one.host)).toContain("Render on"));
    const words = (h: HTMLElement) => h.querySelector("label.choice")!.querySelector("span")!.textContent;
    const flip = (h: HTMLElement) => {
      const sw = h.querySelector<HTMLInputElement>("input.switch")!;
      dom.check(sw, !sw.checked);
    };
    expect(words(one.host)).toBe("Render on");
    flip(one.host);
    expect(readSaved(alone.state()).looks.cells).toEqual({ on: false });
    expect(readSaved(alone.state()).on).toBe(false);
    expect(words(one.host)).toBe("Render off");
    flip(one.host);
    expect(readSaved(alone.state()).looks.cells).toEqual({ on: true });
    expect(words(one.host)).toBe("Render on");
    one.dispose();
    // Beside an image: off until switched on, then rendered with it.
    const f = fakeContext({ layers: [IMAGE, CELLS], axes: { brain: XYZ, cells: XYZ }, state: { on: true, layer: "brain" } });
    const { host } = await open(dom, f);
    f.select("cells");
    await vi.waitFor(() => expect(host.querySelectorAll(".ar-layer-name")[1].getAttribute("aria-pressed")).toBe("true"));
    expect(words(host)).toBe("Render off");
    flip(host);
    expect(readSaved(f.state()).looks).toEqual({ brain: { on: true }, cells: { on: true } });
    expect(words(host)).toBe("Render on");
  });

  it("renders the layer shown when none is switched (not a hidden image), drawn with a layer Neuroglancer draws", async () => {
    const EM = { ...IMAGE, name: "em", visible: false };
    const CELLS = { name: "cells", type: "segmentation", sources: ["gs://b/cells.zv/|zarr-vectors:"], visible: true } as typeof IMAGE;
    const f = fakeContext({ layers: [EM, CELLS], axes: { em: XYZ, cells: XYZ }, state: { on: true, where: "browser" } });
    await activate(f);
    await vi.waitFor(() => expect(f.drawnOn.at(-1)).toBe("cells"));
    // The hidden image switched on too: still drawn with the layer shown.
    const g = fakeContext({ layers: [EM, CELLS], axes: { em: XYZ, cells: XYZ }, state: { on: true, where: "browser", layer: "em", looks: { em: { on: true }, cells: { on: true } } } });
    await activate(g);
    await vi.waitFor(() => expect(g.drawnOn.at(-1)).toBe("cells"));
  });

  it("has no view buttons (the orientation cube turns the view), and says Render on or Render off", async () => {
    const f = fakeContext({ layers: [IMAGE], axes: { brain: XYZ } });
    const { host } = await open(dom, f);
    const labels = [...host.querySelectorAll("button[aria-label]")].map((b) => b.getAttribute("aria-label")!).filter((l) => l.startsWith("Look from"));
    expect(labels).toEqual([]);
    expect([...host.querySelectorAll("button")].some((b) => b.textContent === "Centre")).toBe(false);
    const words = () => host.querySelector("label.choice")!.querySelector("span")!.textContent;
    expect(words()).toBe("Render off");
    f.ctx.state.set({ ...(f.state() as object), on: true });
    await vi.waitFor(() => expect(words()).toBe("Render on"));
  });

  it("keeps the jobs across a reload, follows one still running, and cancels it", async () => {
    const settings = new Map<string, unknown>();
    const f = fakeContext({ layers: [IMAGE], axes: { brain: XYZ }, state: { on: true, layer: "brain" }, settings });
    const { host, dispose } = await open(dom, f);
    const service = f.services.get("workstation")!;
    await vi.waitFor(() => expect(service.asked("POST", /^render\/sessions$/)).toHaveLength(1));
    // A still asked for: the job is listed with its progress.
    f.drawers.at(-1)!.draw(frame3d());
    dom.find(host, "button", "Take a picture").click();
    await vi.waitFor(() => expect(dom.text(cardOf(dom, host, "Picture"))).toContain("25%, frame 1"));
    expect((settings.get("jobs") as { id: string }[])[0].id).toBe("stills-1");
    dispose();
    for (const off of f.ctx.subscriptions.splice(0)) off();

    // A reload: the list comes back from this browser's settings, and the still is followed again.
    const g = fakeContext({ layers: [IMAGE], axes: { brain: XYZ }, settings });
    g.services.get("workstation")!.jobs.set("stills-1", { id: "stills-1", status: "running", progress: 0.5, message: "", error: null });
    const again = await open(dom, g);
    await vi.waitFor(() => expect(dom.text(cardOf(dom, again.host, "Picture"))).toContain("50%"));
    dom.find(cardOf(dom, again.host, "Picture"), "button", "Stop").click();
    await vi.waitFor(() => expect(dom.text(cardOf(dom, again.host, "Picture"))).toContain("cancelled"));
    expect(g.services.get("workstation")!.asked("DELETE", /^render\/stills\/stills-1$/)).toHaveLength(1);
  });

  it("goes back to a keyframe's camera, and moves keyframes earlier and later", async () => {
    const view = { inv_view_projection: [], width: 1, height: 1, preset: "p" };
    const camera = { position: [1, 2, 3], orientation: [0, 0, 0, 1], scale: 9 };
    const f = fakeContext({ layers: [IMAGE], axes: { brain: XYZ }, state: { keyframes: [{ time: 0, view, camera }, { time: 2, view }] } });
    const { host } = await open(dom, f);
    const movie = cardOf(dom, host, "Movie");
    dom.find(movie, "button", "Go to").click();
    expect(f.ng).toMatchObject({ position: [1, 2, 3], projectionScale: 9 });
    movie.querySelector<HTMLButtonElement>("button[aria-label=\"Move keyframe 1 later\"]")!.click();
    const k = readSaved(f.state()).keyframes;
    expect(k.map((x) => [x.time, x.camera?.scale])).toEqual([[0, undefined], [2, 9]]);
  });
});

describe("keyframes in order", () => {
  it("swap places and keep the places' times", () => {
    const k = (time: number, name: string) => ({ time, view: { preset: name } as never });
    const list = [k(0, "a"), k(2, "b"), k(5, "c")];
    expect(moveKeyframe(list, 2, -1).map((x) => [x.time, (x.view as { preset: string }).preset])).toEqual([[0, "a"], [2, "c"], [5, "b"]]);
    expect(moveKeyframe(list, 0, -1)).toEqual(list);
  });
});
