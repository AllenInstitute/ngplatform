/** Tidy up's Fill holes, Keep largest, Remove small and Separate, in the editor. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FakeDom, fakeDocument } from "@ngplatform/sdk/testing";
import type { Placement } from "../../annotations/geometry.js";
import type { Voxels } from "../../annotations/voxels.js";
import { CowVolume } from "../cow_volume.js";
import { Editor } from "../editor.js";
import { type LabelType, LabelVolume, type Vec3 } from "../label_volume.js";
import { Stroke } from "../history.js";
import { nextSegments } from "../segments.js";
import { Session } from "../session.js";
import { fakeContext, memoryStorage } from "./editor_context.js";

const PLACE = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const SIZE: Vec3 = [200, 80, 8];
let dom: FakeDom;
beforeEach(() => void (dom = fakeDocument()));
afterEach(() => {
  dom.restore();
  vi.unstubAllGlobals();
});

type Boxes = [Vec3, Vec3, number][];
/** A hollow box through three chunks (its hole through two), a small box, and a lone voxel at a corner of the small one. */
const DRAWN: Boxes = [
  [[30, 10, 1], [150, 20, 7], 3],
  [[100, 12, 3], [140, 18, 5], 0],
  [[10, 60, 2], [14, 70, 4], 3],
  [[14, 70, 4], [15, 71, 5], 3],
];
const BIG = 120 * 10 * 6 - 40 * 6 * 2;

function fill(v: LabelVolume, boxes: Boxes): void {
  for (const [lo, hi, value] of boxes) for (let z = lo[2]; z < hi[2]; ++z) for (let y = lo[1]; y < hi[1]; ++y) for (let x = lo[0]; x < hi[0]; ++x) v.chunk(v.key(x >> 6, y >> 6, z >> 6), true)![LabelVolume.offset(x, y, z)] = value;
}

async function editing(volume: LabelVolume, at?: Vec3) {
  vi.stubGlobal("navigator", { storage: memoryStorage().storage });
  const f = fakeContext();
  const toast = vi.fn();
  (f.ctx.ui as unknown as { toast: unknown }).toast = toast;
  const editor = new Editor(f.ctx, {} as Voxels);
  const session = await Session.open(f.ctx, {} as Voxels, volume, "Labels");
  (editor as unknown as { adopt(s: Session, edit?: boolean): void }).adopt(session, false);
  if (at !== undefined) {
    session.placement = () => ({ dims: [0, 1, 2], voxelToGlobal: PLACE, globalToVoxel: PLACE, voxelToMm: PLACE }) as unknown as Placement;
    (f.ctx.viewer as unknown as { getState: unknown }).getState = () => ({ position: at.map((v) => v + 0.25), layers: [] });
  }
  editor.value = 3;
  const run = async (what: Parameters<Editor["tidyPieces"]>[0]) => {
    editor.tidyPieces(what);
    await (editor as unknown as { queue: Promise<void> }).queue;
    return toast.mock.calls.at(-1)?.[0] as string;
  };
  return { editor, session, run };
}
const drawn = (type: LabelType = "uint8") => {
  const v = new LabelVolume(SIZE, type, PLACE, "t");
  fill(v, DRAWN);
  return v;
};
const counts = (v: LabelVolume) => Object.fromEntries(v.counts());

describe("a segment's pieces, tidied", () => {
  it("made segments of their own, named after it, and one again by one undo", async () => {
    const v = drawn();
    const { session, run } = await editing(v);
    session.labels.set(3, { name: "cell", colour: "#ff0000" });
    expect(await run("separate")).toContain("Segment 3 is 3 segments now");
    expect(counts(v)).toEqual({ 3: BIG, 4: 80, 5: 1 });
    expect([session.labels.get(4)?.name, session.labels.get(5)?.name]).toEqual(["cell 2", "cell 3"]);
    session.history.undo();
    expect(counts(v)).toEqual({ 3: BIG + 81 });
    expect(session.labels.has(4)).toBe(false);
    session.history.redo();
    expect(counts(v)).toEqual({ 3: BIG, 4: 80, 5: 1 });
    expect(session.labels.get(4)?.name).toBe("cell 2");
    expect(await run("separate")).toBe("Segment 3 is in one piece.");
  });

  it("taken away but the largest, or the small ones", async () => {
    const v = drawn();
    const { editor, session, run } = await editing(v);
    editor.smallPiece = 2;
    expect(await run("small")).toBe("Removed 1 piece of segment 3: 1 voxel. 2 pieces left.");
    expect(await run("small")).toBe("Segment 3 has no piece under 2 voxels.");
    await run("largest");
    expect(counts(v)).toEqual({ 3: BIG });
    session.history.undo();
    session.history.undo();
    expect(counts(v)).toEqual({ 3: BIG + 81 });
  });

  it("its holes filled, over what Paint over allows", async () => {
    const v = drawn();
    fill(v, [[[110, 13, 3], [112, 14, 4], 9]]);
    const { editor, session, run } = await editing(v);
    editor.overwrite = "empty";
    expect(await run("holes")).toBe("Filled 1 hole of segment 3: 478 voxels (empty ones only).");
    expect(v.get(110, 13, 3)).toBe(9);
    session.history.undo();
    editor.overwrite = "all";
    await run("holes");
    expect(counts(v)).toEqual({ 3: 7200 + 81 });
    expect(await run("holes")).toBe("Segment 3 closes in no hole.");
  });

  it("in the section in view alone", async () => {
    const v = drawn();
    const { editor, run } = await editing(v, [0, 0, 3]);
    editor.morphScope = "section";
    (editor as unknown as { axis: number }).axis = 2;
    expect(await run("largest")).toContain("in section z = 3: 40 voxels");
    expect(counts(v)).toEqual({ 3: BIG + 41 });
    expect(await run("holes")).toContain("240 voxels");
  });

  it("and touching objects cut apart, across a chunk's border", async () => {
    // Two balls that overlap (their middles 64 apart from 0: in the first chunk and the second), and one alone.
    const v = new LabelVolume([200, 80, 40], "uint8", PLACE, "t");
    const ball = (cx: number, r: number) => {
      const out: Boxes = [];
      for (let z = 0; z < 40; ++z) for (let y = 0; y < 80; ++y) for (let x = cx - r; x <= cx + r; ++x) if ((x - cx) ** 2 + (y - 40) ** 2 + (z - 20) ** 2 <= r * r) out.push([[x, y, z], [x + 1, y + 1, z + 1], 3]);
      return out;
    };
    for (const b of [ball(50, 12), ball(70, 12), ball(150, 9)]) fill(v, b);
    const { editor, session, run } = await editing(v);
    editor.morphAmount = 2;
    expect(await run("split")).toContain("Segment 3 is 3 segments now");
    const label = (x: number) => v.get(x, 40, 20);
    expect(new Set([label(50), label(70), label(150)]).size).toBe(3);
    // Cut half-way between, all the way across.
    const [a, b] = [label(50), label(70)];
    for (let x = 40; x <= 80; ++x) if (x !== 60) expect(label(x), String(x)).toBe(x < 60 ? a : b);
    session.history.undo();
    editor.morphAmount = 11;
    expect(await run("split")).toContain("Segment 3 is 2 segments now");
  });

  it("followed from the middle of the views in a segmentation edited in place", async () => {
    const original = drawn("uint32");
    const read = vi.fn(async (_level: number, lo: Vec3, size: Vec3) => {
      const out = new Float64Array(size[0] * size[1] * size[2]);
      let i = 0;
      for (let z = 0; z < size[2]; ++z) for (let y = 0; y < size[1]; ++y) for (let x = 0; x < size[0]; ++x, ++i) out[i] = original.inside(lo[0] + x, lo[1] + y, lo[2] + z) ? original.get(lo[0] + x, lo[1] + y, lo[2] + z) : NaN;
      return out;
    });
    const cow = new CowVolume([{ size: SIZE, voxelToRas: PLACE }], "uint32", { store: "s", layer: "o" }, read, "edited");
    const { run } = await editing(cow, [40, 15, 4]);
    // The big piece from its first chunk on, and the small ones, which share that row of chunks below it or not.
    expect(await run("holes")).toContain("Filled 1 hole of segment 3: 480 voxels");
    // Only the chunks with a hole are its own now.
    expect(cow.keys().length).toBe(2);
    expect(await run("holes")).toBe("Segment 3 closes in no hole.");
    const away = await editing(new CowVolume([{ size: SIZE, voxelToRas: PLACE }], "uint32", { store: "s", layer: "o" }, read, "edited"), [199, 79, 7]);
    expect(await away.run("largest")).toContain("go to it first");
  });
});

describe("a locked segment", () => {
  it("neither loses nor gains a voxel, whatever the tool, until it is unlocked", async () => {
    const v = drawn();
    fill(v, [[[105, 14, 3], [107, 16, 4], 9]]);
    const { editor, session, run } = await editing(v);
    const s3 = counts(v)[3];
    editor.lock(9);
    editor.overwrite = "all";
    expect(await run("holes")).toContain("476 voxels");
    expect(counts(v)).toEqual({ 3: s3 + 476, 9: 4 });
    editor.lock(3);
    expect(editor.rows().map((r) => [r.value, r.locked])).toEqual([[3, true], [9, true]]);
    expect(await run("separate")).toContain("Segment 3 is locked");
    editor.merge(9, 3);
    editor.morph("grow");
    await editor.deleteSegment(3);
    const stroke = new Stroke(v);
    expect([stroke.set(0, 0, 0, 3), stroke.set(31, 11, 2, 0), stroke.set(0, 0, 0, 4), stroke.refused]).toEqual([false, false, true, 2]);
    expect(counts(v)).toMatchObject({ 3: s3 + 476, 9: 4 });
    session.history.undo();
    editor.lock(3);
    editor.lock(9);
    expect(await run("largest")).toContain("Removed 2 pieces");
  });
});

describe("free ids", () => {
  it("are above those used, then the smallest unused", () => {
    expect(nextSegments([1, 5], 255, 3)).toEqual([6, 7, 8]);
    expect(nextSegments([1, 3, 254], 255, 4)).toEqual([255, 2, 4, 5]);
    expect(nextSegments([1, 2, 3, 4], 5, 2)).toBeUndefined();
  });
});
