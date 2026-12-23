/**
 * Choosing by colours and by picture: a row or tile pressed sends the render service exactly what the Preset and Style boxes did before the
 * tiles (look_requests.json, recorded from them), as one undo step; cuts and lights by tile; the light ball.
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FakeDom, fakeDocument } from "@ngplatform/sdk/testing";
import { ballAngles } from "../light_ball.js";
import { PRESETS } from "../local/local.js";
import { cropsOf, plugin, readSaved } from "../plugin.js";
import { fakeContext, frame3d, IMAGE, XYZ } from "./fake_context.js";

type Json = Record<string, unknown>;
const recorded = JSON.parse(readFileSync(new URL("./look_requests.json", import.meta.url), "utf8")) as { base: Json; looks: Record<string, Json>; lights: Record<string, Json>; withDensity: Json };

describe("looks chosen by their colours, cuts and lights by their pictures", () => {
  let dom: FakeDom;
  const active: ReturnType<typeof fakeContext>[] = [];
  beforeEach(() => {
    dom = fakeDocument();
  });
  afterEach(() => {
    for (const f of active.splice(0)) for (const off of f.ctx.subscriptions.splice(0)) off();
    dom.restore();
  });

  /** The panel on a computer that has this browser's looks, a session open and a first view sent. */
  async function started(state: Json = {}) {
    const f = fakeContext({ layers: [IMAGE], axes: { brain: XYZ }, state: { on: true, layer: "brain", ...state } });
    active.push(f);
    const service = f.services.get("workstation")!;
    service.presets = PRESETS as unknown as Json[];
    await plugin.activate(f.ctx);
    const host = dom.host();
    f.panels.get("anatomicalRendering.panel")!(host);
    await vi.waitFor(() => expect(service.asked("POST", /^render\/sessions$/)).toHaveLength(1));
    await vi.waitFor(() => expect(host.querySelectorAll("button[data-group]").length).toBeGreaterThan(3));
    const views = () => service.asked("PUT", /\/view$/).map((r) => r.body as Json);
    /** The view the service is sent for a frame drawn now. */
    const sent = async (change: () => void): Promise<Json> => {
      const n = views().length;
      change();
      await vi.waitFor(() => {
        f.drawers.at(-1)!.draw(frame3d());
        expect(views().length).toBeGreaterThan(n);
      });
      return views().at(-1)!;
    };
    const tile = (id: string) => {
      const find = () => [...host.querySelectorAll<HTMLElement>("button[data-tile]")].find((b) => b.getAttribute("data-tile") === id);
      for (const g of host.querySelectorAll<HTMLElement>("button[data-group]")) {
        if (find()) break;
        g.click();
      }
      const b = find();
      if (b === undefined) throw new Error(`no tile ${id}`);
      return b;
    };
    return { f, host, service, sent, tile };
  }
  const changed = (view: Json, base: Json) => Object.fromEntries(Object.entries(view).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(base[k])));

  it("a look pressed sends exactly what choosing it in the Preset box sent, for every look", async () => {
    const { sent, tile } = await started();
    const names = Object.keys(recorded.looks);
    expect([...names].sort()).toEqual(PRESETS.map((p) => p.name).sort());
    const first = await sent(() => tile("HiP-CT brain").click());
    expect(changed(first, recorded.base)).toEqual(recorded.looks["HiP-CT brain"]);
    for (const name of [...names.filter((n) => n !== "HiP-CT brain"), "HiP-CT brain"]) {
      const view = await sent(() => tile(name).click());
      expect(changed(view, recorded.base), name).toEqual(recorded.looks[name]);
      expect(tile(name).getAttribute("aria-pressed")).toBe("true");
    }
  });

  it("a light pressed sends exactly what choosing it in the Style box sent", async () => {
    const { sent, tile } = await started();
    for (const id of Object.keys(recorded.lights)) expect(changed(await sent(() => tile(id).click()), recorded.base), id).toEqual(recorded.lights[id]);
  });

  it("a density and window set by hand stay with a look pressed, as they did", async () => {
    const { sent, tile } = await started({ looks: { brain: { density: 77 } }, windows: { "zarr://https://example.org/brain.ome.zarr/": [10, 90] } });
    expect(await sent(() => tile("General: glass").click())).toMatchObject(recorded.withDensity);
  });

  it("Look's own beside Density goes back to the look's density", async () => {
    const { f, host } = await started({ looks: { brain: { density: 77, preset: "General: glass" } } });
    dom.find(host, "button", "Look's own").click();
    expect(readSaved(f.state()).looks.brain).toEqual({ preset: "General: glass" });
  });

  it("a press is one step to undo, and what was there before comes back", async () => {
    const { f, tile } = await started({ looks: { brain: { on: true, preset: "General: glass" } } });
    const set = vi.spyOn(f.ctx.state, "set");
    const before = structuredClone(f.state()) as Json;
    tile("Translucent tissue").click();
    expect(set).toHaveBeenCalledTimes(1);
    expect(readSaved(f.state()).looks.brain.preset).toBe("Translucent tissue");
    f.ctx.state.set(before);
    expect(tile("General: glass").getAttribute("aria-pressed")).toBe("true");
    tile("y").click();
    expect(set).toHaveBeenCalledTimes(3);
  });

  it("cuts by tile: along an axis as its Crops row did, back to whole, none left behind", async () => {
    const { f, sent, tile } = await started();
    const view = await sent(() => tile("x").click());
    expect((view.clips as unknown[]).length).toBe(1);
    expect(tile("x").getAttribute("aria-pressed")).toBe("true");
    expect(tile("whole").getAttribute("aria-pressed")).toBe("false");
    expect(cropsOf(readSaved(f.state()), "brain").cuts.filter((c) => c.on)).toEqual([{ axis: "x", on: true, keep: -1, offset: 0 }]);
    const box = await sent(() => tile("box").click());
    expect((box.boxes as unknown[]).length).toBe(1);
    const whole = await sent(() => tile("whole").click());
    expect([whole.clips, whole.boxes]).toEqual([[], []]);
    expect(tile("whole").getAttribute("aria-pressed")).toBe("true");
  });

  it("the ball: its middle is straight ahead, its rim the side, beyond it the rim", () => {
    expect(ballAngles(0, 0)).toEqual({ azimuth: 0, elevation: 0 });
    expect(ballAngles(1, 0)).toEqual({ azimuth: 90, elevation: 0 });
    expect(ballAngles(0, 5)).toEqual({ azimuth: 0, elevation: 90 });
    expect(ballAngles(-0.5, 0.5)).toEqual({ azimuth: -35, elevation: 30 });
  });
});
