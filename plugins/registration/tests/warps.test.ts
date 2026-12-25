/**
 * Warp files of four programs, made here from one bending known everywhere,
 * so each is checked against it: read, there and back, served to the views,
 * and applied to layers and shapes.  (They were also compared with the
 * programs' own answers on a head: see the guide.)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayerTransform } from "@ngplatform/sdk";
import { layerSourceUrl } from "@ngplatform/sdk/sources";
import { type FakeDom, fakeDocument } from "@ngplatform/sdk/testing";
import { PointMover, readWarpBlob, warpBlob } from "@ngplatform/sdk/warps";
import { asStored } from "../../volume-view/volume_reader.js";
import { WarpStore } from "../../../src/virtual/images/warps.js";
import { apply4, invert4, type Mat4 } from "../fit.js";
import { bentSpec, fileToRas, movedShapes, toRasMm, transformJson, wayOf } from "../warp_layers.js";
import { described, Warps } from "../warp_panel.js";
import { NeedsImage, readWarp } from "../warps.js";

type V = [number, number, number];
const SIZE: V = [20, 24, 18];
/** The image that stays: 3 mm voxels, its first axis to the left. */
const FIXED = Float64Array.from([-3, 0, 0, 30, 0, 3, 0, -35, 0, 0, 3, -25, 0, 0, 0, 1]);
/** The image that moves: 2 mm, turned about z. */
const MOVING = Float64Array.from([0, 2, 0, -40, -2, 0, 0, 45, 0, 0, 2, -40, 0, 0, 0, 1]);
const MOVING_SIZE: V = [45, 40, 40];
/** Where a place of the image that stays comes from: a turn, a shift and a smooth bending. */
const LINEAR = Float64Array.from([0.98, -0.1, 0, 2, 0.1, 0.99, 0.05, -3, 0, -0.05, 1.05, 1, 0, 0, 0, 1]);
const bend = (p: ArrayLike<number>): V => [p[0] + 2 * Math.sin(p[1] / 12), p[1] + 1.5 * Math.cos(p[2] / 10), p[2] + Math.sin(p[0] / 15)];
const truth = (p: ArrayLike<number>): V => apply4(LINEAR, bend(p));

const voxels = (size: V, each: (v: V, i: number) => void) => {
  let n = 0;
  for (let k = 0; k < size[2]; ++k) for (let j = 0; j < size[1]; ++j) for (let i = 0; i < size[0]; ++i) each([i, j, k], n++);
};

/** A NIfTI of vectors: `dim5` as ANTs, SPM and surfa keep them (x, y, z, 1, 3), else (x, y, z, 3) as FSL does. */
function nifti(values: (v: V) => ArrayLike<number>, options: { intent?: number; dim5?: boolean; spacing?: number; affine?: Mat4 } = {}): Blob {
  const n = SIZE[0] * SIZE[1] * SIZE[2];
  const buffer = new ArrayBuffer(352 + 12 * n);
  const view = new DataView(buffer);
  const affine = options.affine ?? FIXED;
  view.setInt32(0, 348, true);
  (options.dim5 === false ? [4, ...SIZE, 3, 1, 1, 1] : [5, ...SIZE, 1, 3, 1, 1]).forEach((d, i) => view.setInt16(40 + 2 * i, d, true));
  view.setInt16(68, options.intent ?? 1007, true);
  view.setInt16(70, 16, true);
  view.setInt16(72, 32, true);
  [affine === FIXED ? 1 : 1, 3, 3, 3, 1, 1, 1, 1].forEach((d, i) => view.setFloat32(76 + 4 * i, d, true));
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  view.setUint8(123, 2);
  view.setInt16(254, 1, true);
  for (let i = 0; i < 12; ++i) view.setFloat32(280 + 4 * i, affine[i], true);
  [0x6e, 0x2b, 0x31, 0].forEach((c, i) => view.setUint8(344 + i, c));
  const data = new Float32Array(buffer, 352);
  voxels(SIZE, (v, at) => {
    const p = values(v);
    for (let c = 0; c < 3; ++c) data[at + c * n] = p[c];
  });
  return new Blob([buffer]);
}

const lps = (p: ArrayLike<number>): V => [-p[0], -p[1], p[2]];
const minus = (a: ArrayLike<number>, b: ArrayLike<number>): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
/** FSL's millimetres: along the voxels, the first axis turned round where the image's determinant is positive. */
const DET = (m: Mat4) => m[0] * (m[5] * m[10] - m[6] * m[9]) - m[1] * (m[4] * m[10] - m[6] * m[8]) + m[2] * (m[4] * m[9] - m[5] * m[8]);
const fsl = (voxel: ArrayLike<number>, size: V, mm: number, m: Mat4): V => [(DET(m) > 0 ? size[0] - 1 - voxel[0] : voxel[0]) * mm, voxel[1] * mm, voxel[2] * mm];
const movingFsl = (p: ArrayLike<number>) => fsl(apply4(invert4(MOVING), p), MOVING_SIZE, 2, MOVING);
const images = { moving: { size: MOVING_SIZE, voxelToRas: MOVING } };

const FILES: Record<string, { name: string; file: Blob; program: string }> = {
  "ANTs displacements": { name: "sub_1Warp.nii.gz", program: "ANTs", file: nifti((v) => minus(lps(truth(apply4(FIXED, v))), lps(apply4(FIXED, v)))) },
  "SPM places": { name: "y_sub.nii", program: "SPM", file: nifti((v) => truth(apply4(FIXED, v))) },
  "FSL places": { name: "warp.nii", program: "FSL", file: nifti((v) => movingFsl(truth(apply4(FIXED, v))), { intent: 2006, dim5: false }) },
  "FSL displacements": { name: "field.nii", program: "FSL", file: nifti((v) => minus(movingFsl(truth(apply4(FIXED, v))), fsl(v, SIZE, 3, FIXED)), { intent: 2006, dim5: false }) },
};

const inside: V[] = [];
voxels([4, 4, 4], ([i, j, k]) => inside.push(apply4(FIXED, [4.3 + 3.1 * i, 5.2 + 3.7 * j, 3.6 + 2.9 * k])));
const apart = (a: ArrayLike<number>, b: ArrayLike<number>) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

describe("an image's voxels as its file has them", () => {
  it("are along the file's axes, not x, y and z", () => {
    // A sagittal scan: the file counts y first, then z, then x.
    const m = Float64Array.from([-1.3, 0, 0, 90, 0, -1, 0, 172, 0, 0, -1.1, 121, 0, 0, 0, 1]);
    const stored = asStored({ axes: ["x", "z", "y"], size: [128, 250, 240], voxelToRas: m });
    expect(stored.size).toEqual([250, 240, 128]);
    expect(Array.from(stored.voxelToRas)).toEqual([0, 0, -1.3, 90, -1, 0, 0, 172, 0, -1.1, 0, 121, 0, 0, 0, 1]);
    expect(asStored({ axes: ["z", "y", "x"], size: [128, 250, 240], voxelToRas: m })).toEqual({ size: [128, 250, 240], voxelToRas: m });
  });
});

describe("warp files", () => {
  for (const [what, { name, file, program }] of Object.entries(FILES)) {
    it(`reads ${what}`, async () => {
      const read = await readWarp([{ name, file }], images);
      expect(read.program).toBe(program);
      expect(read.summary.folded).toBe(0);
      const mover = new PointMover(await readWarpBlob(warpBlob(read.field)));
      // At the samples exactly, between them as near as lines between samples 3 mm apart come.
      for (const v of [[3, 4, 5], [10, 12, 9], [15, 20, 14]] as V[]) expect(apart(mover.toMoving(apply4(FIXED, v)), truth(apply4(FIXED, v)))).toBeLessThan(1e-3);
      for (const p of inside) {
        expect(apart(mover.toMoving(p), truth(p))).toBeLessThan(0.06);
        expect(apart(mover.toFixed(mover.toMoving(p)), p)).toBeLessThan(2e-3);
      }
      expect(mover.unsettled).toBe(0);
    });
  }

  it("asks for the image FSL's millimetres are along", async () => {
    const { name, file } = FILES["FSL places"];
    await expect(readWarp([{ name, file }])).rejects.toBeInstanceOf(NeedsImage);
  });

  it("says what is wrong with other choices", async () => {
    const warp = { name: "sub_1Warp.nii.gz", file: FILES["ANTs displacements"].file };
    await expect(readWarp([{ name: "sub_0GenericAffine.mat", file: new Blob([]) }])).rejects.toThrow("no warp among the files");
    await expect(readWarp([warp, { ...warp, name: "sub_1InverseWarp.nii.gz" }])).rejects.toThrow("one warp at a time");
    await expect(readWarp([{ ...warp, name: "sub_1InverseWarp.nii.gz" }])).rejects.toThrow("The other way round");
  });

  it("moves many points as it moves one", async () => {
    const { field } = await readWarp([FILES["SPM places"]]);
    const mover = new PointMover(field);
    // Points kept in µm along y, x, z, moved within RAS mm.
    const toRas = Float64Array.from([0, 1e-3, 0, 0, 1e-3, 0, 0, 0, 0, 0, 1e-3, 0, 0, 0, 0, 1]);
    const own = Float64Array.from(inside.flatMap((p) => apply4(invert4(toRas), p)));
    mover.moveAll(own, "toFixed", toRas, invert4(toRas));
    inside.forEach((p, i) => expect(apart(apply4(toRas, own.subarray(3 * i, 3 * i + 3)), mover.toFixed(p))).toBeLessThan(1e-6));
  });
});

describe("a warp served to the views", () => {
  it("is an OME-Zarr transformation whose field holds the bending, z first", async () => {
    const { field } = await readWarp([FILES["SPM places"]]);
    const store = await WarpStore.open(warpBlob(field), "warp");
    const json = async (key: string) => JSON.parse(new TextDecoder().decode((await store.get(key))!));
    const { scene } = (await json("zarr.json")).attributes.ome;
    const [t] = scene.coordinateTransformations;
    expect([t.type, t.input.name, t.output.name]).toEqual(["inverseOf", "moving", "fixed"]);
    const [before, displacements, after] = t.transformation.transformations;
    expect(displacements.path).toBe("field");
    const array = await json("field/0/zarr.json");
    expect(array.shape).toEqual([3, SIZE[2], SIZE[1], SIZE[0]]);
    const chunk = new Float32Array((await store.get("field/0/c/0/0/0/0") ?? (await store.get("field/0/c/0/0/0")))!.slice().buffer);
    // By hand, from what is served alone: affine, displacement of the nearest sample, affine.
    const [, cz, cy, cx] = array.chunk_grid.configuration.chunk_shape;
    const by = (rows: number[][], p: number[]) => rows.map((r) => r[0] * p[0] + r[1] * p[1] + r[2] * p[2] + r[3]);
    const v: V = [10, 12, 9];
    const ras = apply4(FIXED, v);
    const q = by(before.affine, [ras[2], ras[1], ras[0]]);
    const at = q.map((mm, k) => Math.round(mm / field.spacing[2 - k]));
    const moved = q.map((mm, c) => mm + chunk[at[2] + cx * (at[1] + cy * (at[0] + cz * c))]);
    const went = by(after.affine, moved);
    expect(apart([went[2], went[1], went[0]], truth(ras))).toBeLessThan(1e-3);
    // Coarser levels say how far they are from the finest.
    const { levels } = (await json("field/zarr.json")).attributes.warpsz;
    expect(levels.length).toBeGreaterThan(1);
    expect(levels[0].interpolation_error).toEqual({ max: 0, p99: 0 });
    expect(levels[1].interpolation_error.max).toBeGreaterThan(0);
    expect(levels[1].interpolation_error.max).toBeLessThan(1);
    expect(await store.get("field/9/zarr.json")).toBeUndefined();
  });
});

/** A layer whose axes are z, y, x in µm shown along x, y, z in mm, shifted by 5 mm along x. */
const TURNED: LayerTransform = {
  rank: 3,
  input: { names: ["z", "y", "x"], scales: [2e-6, 1e-6, 1e-6], units: ["m", "m", "m"] },
  output: { names: ["x", "y", "z"], scales: [1e-3, 1e-3, 1e-3], units: ["m", "m", "m"] },
  matrix: Float64Array.from([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 5, 0, 0, 1]),
  defaultMatrix: Float64Array.from([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1]),
};

describe("layers bent", () => {
  it("knows how each kind of layer is bent", () => {
    expect(wayOf("image", { source: "zarr3://https://a/b.zarr" })).toBe("viewed");
    expect(wayOf("segmentation", { source: { url: "precomputed://https://a/b" } })).toBe("viewed");
    expect(wayOf("segmentation", { source: "http://a/tracts.trk/|zarr-vectors:" })).toBe("copy");
    expect(wayOf("annotation", { source: "local://annotations" })).toBe("drawn");
    expect(wayOf("annotation", { source: "precomputed://https://a/points" })).toBe("viewed");
  });

  it("puts a layer's own coordinates in RAS mm by the names of its axes", () => {
    const place = toRasMm(TURNED)!;
    expect(place.axes).toEqual([2, 1, 0]);
    // (x, y, z) in the layer's steps: 1000 µm along x is 1 mm, 500 steps of 2 µm along z too.
    expect(apply4(place.matrix, [1000, 2000, 500]).map((v) => Number(v.toFixed(9)))).toEqual([6, 2, 1]);
    expect(toRasMm({ ...TURNED, input: { ...TURNED.input, units: ["", "", ""] } })).toBeUndefined();
  });

  it("takes a file's own places to where the layer shows them", () => {
    // A store in µm that counts from (1000, 0, -500) µm of its file, the layer moved by 5 mm along x since.
    const own = { names: ["x", "y", "z"], scales: [1e-6, 1e-6, 1e-6], units: ["m", "m", "m"] };
    const at = (x: number, z: number) => Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, z, 1]);
    const t = { rank: 3, input: own, output: TURNED.output, matrix: at(6, -0.5), defaultMatrix: at(1, -0.5) };
    expect(apply4(fileToRas(t)!, [2000, 3000, 4000]).map((v) => Number(v.toFixed(9)))).toEqual([7, 3, 4]);
  });

  it("bends a layer from where it is, and tools no longer read it", () => {
    const spec = { type: "image", name: "a", shader: "s", source: ["zarr3://https://a/b.zarr", "local://equivalences"] };
    const bent = bentSpec(spec, TURNED, { url: "http://w/", inverse: true });
    expect(bent.shader).toBe("s");
    expect(bent.source[0]).toEqual({ url: "zarr3://https://a/b.zarr", transform: transformJson(TURNED), transformSource: { url: "http://w/", inverse: true }, prependTransform: true });
    expect(bent.source[1]).toEqual({ url: "local://equivalences" });
    expect(transformJson(TURNED).matrix[0]).toEqual([0, 0, 1, 5]);
    expect(layerSourceUrl(spec)).toBe("zarr3://https://a/b.zarr");
    expect(layerSourceUrl(bent)).toBeUndefined();
    expect(wayOf("image", bent)).toBeUndefined();
  });

  it("moves drawn shapes, a box to the box round its corners", async () => {
    // 1 mm along x, and stretched twofold along z.
    const move = (points: Float64Array) => Promise.resolve(points.map((v, i) => (i % 3 === 0 ? v + 1 : i % 3 === 2 ? 2 * v : v)));
    const [point, box, line] = await movedShapes(
      [
        { type: "point", id: "a", point: [500, 2000, 1000], description: "here" },
        { type: "axis_aligned_bounding_box", id: "b", pointA: [500, 0, 0], pointB: [0, 1000, 1000] },
        { type: "line", id: "c", pointA: [0, 0, 0], pointB: [500, 0, 0] },
      ],
      TURNED,
      move,
    );
    const near = (a: number[], b: number[]) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 6));
    expect(point.description).toBe("here");
    near(point.point, [1000, 2000, 2000]);
    near(box.pointA, [0, 0, 1000]);
    near(box.pointB, [1000, 1000, 2000]);
    near(line.pointB, [1000, 0, 1000]);
  });

  it("says what a warp is, and warns where it folds", async () => {
    const { program, what, field, summary } = await readWarp([FILES["SPM places"]]);
    const read = { program, what, summary, size: field.size, spacing: field.spacing, warp: warpBlob(field) };
    expect(described(read)).toHaveLength(1);
    expect(described(read)[0]).toMatch(/20 × 24 × 18 samples, 3 mm apart/);
    expect(described({ ...read, summary: { ...summary, folded: 2 } })[1]).toContain("folds in 2 places");
  });
});

describe("the panel's part for warp files", () => {
  let dom: FakeDom;
  beforeEach(() => void (dom = fakeDocument()));
  afterEach(() => dom.restore());

  const setUp = (answer: (message: any) => unknown) => {
    const layers = [
      { name: "head", type: "image", source: "zarr3://https://a/head.zarr", dataset: "d1" },
      { name: "tracts", type: "segmentation", source: "https://a/tracts.zv/|zarr-vectors:", dataset: "d2" },
    ];
    const asked: any[] = [];
    const added: any[] = [];
    const ctx = {
      subscriptions: [],
      log: { info: vi.fn() },
      viewer: {
        layers: () => layers.map((l) => ({ name: l.name, type: l.type, visible: true, dataset: l.dataset })),
        layerSpec: (name: string) => layers.find((l) => l.name === name),
        layerTransform: () => TURNED,
        hasUnit: () => true,
      },
      workspace: {
        local: { open: vi.fn(async () => [{ source: "http://app/local/w.vwarp/", name: "w", kind: "image" }]), sourceFiles: async () => undefined },
        addLayer: vi.fn((dataset: string, spec: any) => (added.push([dataset, spec]), spec.name)),
      },
    };
    const worker = { ask: vi.fn(async (message: any) => (asked.push(message), answer(message))), dispose: vi.fn() };
    const warps = new Warps(ctx as never, () => worker as never);
    const { element, sync } = warps.render();
    document.body.append(element);
    return { warps, element, sync, asked, added };
  };
  const READ = { program: "FSL", what: "FSL field of places", summary: { half: 1, most: 4, folded: 0, without: 0 }, size: SIZE, spacing: [3, 3, 3], warp: new Blob(["w"]) };

  it("asks for the image a file needs, then bends the layers chosen", async () => {
    const f = setUp((m) => (m.type !== "read" ? { bytes: new Uint8Array(1), extension: ".trx", lost: ["fa"] } : m.stores.moving === undefined ? { needs: "moving" } : READ));
    const bend = Array.from(f.element.querySelectorAll("button")).find((b) => b.textContent === "Add warped layers")!;
    await f.warps.choose([{ name: "warp.nii", file: new Blob([]) }]);
    expect(f.element.textContent).toContain("choose it below");
    const moved = f.element.querySelector<HTMLSelectElement>('select[aria-label="Image that was moved"]')!;
    // (Tracts are no image.)
    expect(moved.textContent).toBe("Choose…head");
    moved.value = "head";
    moved.dispatchEvent({ type: "change" } as Event);
    await vi.waitFor(() => expect(f.element.textContent).toContain("bends by up to 4 mm"));
    expect(f.asked[1].stores.moving).toBe("https://a/head.zarr/");
    bend.click();
    await vi.waitFor(() => expect(f.added).toHaveLength(2));
    expect(f.added[0]).toEqual(["d1", expect.objectContaining({ name: "head (warped)", source: expect.objectContaining({ transformSource: "http://app/local/w.vwarp/", prependTransform: true }) })]);
    expect(f.added[1]).toEqual(["d2", expect.objectContaining({ name: "tracts (warped)", source: "http://app/local/w.vwarp/" })]);
  });

  it("bends only what is viewed through an address", async () => {
    const f = setUp(() => READ);
    const address = f.element.querySelector<HTMLInputElement>('input[aria-label="Address of a transformation"]')!;
    address.value = "https://a/scene.zarr";
    address.dispatchEvent({ type: "change" } as Event);
    const boxes = Array.from(f.element.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
    // The other way round, the image, the tracts.
    expect(boxes.map((b) => b.disabled === true)).toEqual([false, false, true]);
    await f.warps.bend();
    expect(f.added.map(([, s]) => [s.name, s.source.transformSource])).toEqual([["head (warped)", "https://a/scene.zarr"]]);
  });
});
