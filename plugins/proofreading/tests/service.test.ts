/**
 * The plugin's calls against the real service, with the example it makes:
 *
 *     zvtools proofread example /tmp/trial && zvtools proofread serve /tmp/trial
 *     PROOFREAD_SERVICE=http://localhost:8767 npx vitest run plugins/proofreading
 *
 * It edits the example.  Left out when PROOFREAD_SERVICE is not set.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FakeDom, fakeDocument } from "@ngplatform/sdk/testing";
import type { Vec3 } from "../client.js";
import { start } from "../plugin.js";
import { fakeContext, storage } from "./fixtures.js";

const service = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env.PROOFREAD_SERVICE;

describe.skipIf(service === undefined)("with the real service", () => {
  let dom: FakeDom;
  let end = () => {};
  beforeEach(() => {
    dom = fakeDocument();
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => {});
  });
  afterEach(() => {
    end();
    vi.unstubAllGlobals();
    dom.restore();
  });

  async function open(kind: string) {
    const f = fakeContext();
    const parts = start(f.ctx, storage());
    end = () => parts.dispose();
    expect(await parts.session.connect({ url: service! }), parts.session.problem).toBe(true);
    const project = parts.session.about!.projects.find((p) => p.kind === kind)!;
    expect(await parts.session.open(project.name), parts.session.problem).toBe(true);
    return { f, ...parts, api: parts.session.api! };
  }

  /** What the page holds is what the service has. */
  async function same(p: Awaited<ReturnType<typeof open>>) {
    const held = p.skeletons.skeleton!;
    const real = await p.api.skeleton(held.id);
    expect([...held.nodes.keys()].sort((a, b) => a - b)).toEqual([...real.nodes].sort((a, b) => a - b));
    real.nodes.forEach((id, i) => {
      const n = held.nodes.get(id)!;
      expect(n.parent, `parent of ${id}`).toBe(real.parents[i]);
      expect(Math.hypot(...n.xyz.map((v, k) => v - real.positions[3 * i + k]))).toBeLessThan(0.5);
      expect(n.radius).toBeCloseTo(real.radii[i], 2);
      expect(n.tags.sort()).toEqual(Object.entries(real.tags).filter(([, at]) => at.includes(id)).map(([t]) => t).sort());
    });
  }

  it("keeps a path found, a synapse from it, and a skeleton from a file, and undoes them", async () => {
    const p = await open("skeletons");
    const { skeletons: e, session, api } = p;
    const { ids } = await api.skeletons();
    const other = await api.skeleton(ids[1]);
    await e.open(ids[0]);
    const before = e.skeleton!.nodes.size;
    const from = e.node!;
    // A path as the tracer gives one, kept as a chain of nodes.
    const at = (k: number) => from.xyz.map((v) => v + 40 * k) as Vec3;
    e.trail = { from: from.id, places: [at(3)], found: { line: [from.xyz, at(3)], nodes: [1, 2, 3].map((k) => ({ xyz: at(k), radius: k === 2 ? undefined : 10 * k })), length: 1, faint: false } };
    await e.keep();
    expect(e.skeleton!.nodes.size).toBe(before + 3);
    expect(e.skeleton!.pathToRoot(e.active!).slice(0, 4).at(-1)).toBe(from.id);
    expect(e.skeleton!.pathToRoot(e.active!).slice(0, 3).map((n) => Math.round(e.skeleton!.nodes.get(n)!.radius))).toEqual([30, 10, 10]);
    await same(p);
    const end = e.active!;
    await session.edit(
      (a) => a.edit("add synapse", [{ do: "synapse", xyz: at(4) }, { do: "link", synapse: "last", node: end, relation: "pre" }]),
      (r) => void (e.synapse = r.synapse),
    );
    const synapse = e.synapse!;
    await e.link(synapse, other.nodes[0], "post");
    expect(e.skeleton!.synapses).toMatchObject([{ synapse, node: end, relation: "pre" }]);
    expect((await api.synapse(synapse)).links).toMatchObject([{ node: end, relation: "pre", skeleton: ids[0] }, { node: other.nodes[0], relation: "post", skeleton: ids[1] }]);
    // The node goes, and the link with it.
    await e.remove();
    expect(e.skeleton!.synapses).toEqual([]);
    await session.undo();
    expect(e.skeleton!.synapses).toHaveLength(1);
    const text = await api.swc(ids[0]);
    expect(text.split("\n").filter((l) => l !== "" && !l.startsWith("#"))).toHaveLength(before + 3);
    await e.addFiles([new File([text], "a copy.swc")], 1);
    expect(e.skeleton!.nodes.size).toBe(before + 3);
    expect(e.skeleton!.id).not.toBe(ids[0]);
    await vi.waitFor(() => expect(e.name).toBe("a copy"));
    for (let i = 0; i < 4; ++i) await session.undo();
    expect((await api.skeletons()).ids).toEqual(ids);
    expect((await api.skeleton(ids[0])).nodes).toHaveLength(before);
    expect(session.problem).toBeUndefined();
  });

  it("traces, cuts, joins and undoes", async () => {
    const p = await open("skeletons");
    const { skeletons: e, session, api, f } = p;
    const { ids } = await api.skeletons();
    await e.open(ids[0]);
    const before = e.skeleton!.nodes.size;
    const tip = e.skeleton!.openEnds().find((n) => n !== e.skeleton!.root) ?? [...e.skeleton!.nodes.keys()].at(-1)!;
    e.select(tip);
    const [x, y, z] = e.node!.xyz;
    // One after another without waiting, as someone tracing quickly does.
    void e.add([x + 100, y, z]);
    void e.add([x + 200, y, z]);
    await e.add([x + 300, y, z]);
    expect(f.toasts()).toEqual([]);
    expect(e.skeleton!.nodes.size).toBe(before + 3);
    expect(e.skeleton!.pathToRoot(e.active!)[3]).toBe(tip);
    await same(p);
    await e.insert([x + 250, y, z]);
    await e.setRadius(77);
    await e.setConfidence(3);
    await e.tag("spine", true);
    await e.toggleEnd();
    await same(p);
    expect(await api.nearest([x + 251, y, z] as Vec3)).toEqual({ id: e.active, skeleton: e.skeleton!.id });
    const middle = e.active!;
    await e.remove();
    expect(e.skeleton!.nodes.has(middle)).toBe(false);
    await same(p);
    // Cut what was added off, and join it on again.
    const parent = e.active!;
    const child = e.skeleton!.children(parent)[0];
    e.select(child);
    await e.split();
    expect(e.active).toBe(parent);
    await same(p);
    await e.join(child);
    expect(e.skeleton!.nodes.has(child)).toBe(true);
    await same(p);
    await e.reroot();
    expect(e.skeleton!.root).toBe(e.active);
    await same(p);
    await session.undo();
    expect(e.skeleton!.root).not.toBe(child);
    await session.redo();
    expect(e.skeleton!.root).toBe(child);
    await same(p);
    await e.reviewed();
    await e.rename("traced");
    expect((await api.object(e.skeleton!.id)).name).toBe("traced");
    expect(f.toasts().filter((t) => t.startsWith("Not done"))).toEqual([]);
    await session.refresh();
    expect(session.history[0].kind).toBe("redo");
    // A new skeleton, begun and removed.
    e.clear();
    await e.add([x, y, z + 400]);
    expect(e.skeleton!.nodes.size).toBe(1);
    await e.remove();
    expect(e.skeleton).toBeUndefined();
  });

  it("merges, splits, finds paths and follows undo", async () => {
    const p = await open("segments");
    const { segments: e, session, api, f } = p;
    const tasks = await api.tasks();
    expect(tasks.length).toBeGreaterThan(0);
    const layer = f.ng.layers.at(-1)!;
    const click = async (nm: Vec3) => {
      await e.click(session.space()!.toGlobal(nm, f.ng.position), "2d");
    };
    // Places on two different segments.
    const places = await Promise.all(tasks.filter((t) => t.point !== null).map((t) => api.at(t.point!).catch(() => undefined)));
    const one = places.find((q) => q !== undefined)!;
    const two = places.find((q) => q !== undefined && q.object !== one.object)!;
    expect(two.object).not.toBe(one.object);
    e.mode = "merge";
    await click(one.xyz);
    await click(two.xyz);
    expect(e.ends.map((q) => q.node)).toEqual([one.node, two.node]);
    await e.merge();
    expect(f.toasts()).toEqual([]);
    const merged = (layer.segments as string[])[0];
    expect(layer.segments).toHaveLength(1);
    expect((await api.at(one.xyz)).object).toBe(merged);
    expect((await api.at(two.xyz)).object).toBe(merged);
    // The way between them goes over the new link.
    e.mode = "path";
    await click(one.xyz);
    await click(two.xyz);
    await vi.waitFor(() => expect(e.path).toBeDefined());
    expect(e.path!.length).toBeGreaterThan(0);
    e.mode = "split";
    await click(one.xyz);
    e.side = "blue";
    await click(two.xyz);
    await e.look();
    expect(e.preview!.links).toBeGreaterThan(0);
    expect(e.preview!.parts.map((q) => q.side)).toEqual(expect.arrayContaining(["sources", "sinks"]));
    await e.split();
    expect(f.toasts()).toEqual([]);
    expect(layer.segments).toHaveLength(2);
    expect((await api.at(one.xyz)).object).not.toBe((await api.at(two.xyz)).object);
    await session.undo();
    expect(layer.segments).toHaveLength(1);
    await session.undo();
    expect(layer.segments).toHaveLength(2);
  });
});
