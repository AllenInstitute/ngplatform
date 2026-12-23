import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { endUnits, imageUnit, keysOf, linkMatrix, withFullAddresses, chainInto, collectionFromScene, isLabelImage, stepsMatrix, unappliedKinds, unitOf, displayRangeOf, editCollection, fieldWarp, firstLevel, freshId, graph, invert, isCollection, members, parentGroups, placeInto, readCollection, resolvePath, sceneSystems, transformJson, transformMatrix, transformSteps, zarrGroupUrl } from "../collection.js";

const example = JSON.parse(readFileSync(new URL("../examples/srb_gallery.json", import.meta.url), "utf8"));

describe("OME-Zarr collections (RFC-8 draft)", () => {
  it("reads the tree, its members and where the collection places them", () => {
    const root = readCollection(example, "https://example.org/data/srb_gallery.json");
    expect(root.name).toBe("srb_gallery");
    expect(root.systems[0]).toEqual({ id: "gallery", name: "Gallery", axes: ["z", "y", "x"], units: ["micrometer", "micrometer", "micrometer"] });
    const m = members(root);
    expect(m.map((x) => x.node.name)).toEqual(["SRB 2026a", "SRB 2026a, moved right", "SRB 2026a, mirrored left to right"]);
    expect(m[0].placement).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    // The scene system's axes are z, y, x: a translation [0, 0, 170000] is 170 000 along x.
    expect(m[1].placement).toEqual([1, 0, 0, 170000, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    // Scale, then translate: x mirrored and moved.
    expect(m[2].placement).toEqual([-1, 0, 0, 340000, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    expect(graph(root).transforms.map((t) => `${t.input}→${t.output} ${t.type}`)).toEqual(["srb-left→gallery identity", "srb-middle→gallery translation", "srb-right→gallery sequence"]);
  });

  it("resolves relative paths against the document, and composes affines on x, y, z", () => {
    expect(resolvePath("./image.ome.zarr", "https://example.org/data/c.json")).toBe("https://example.org/data/image.ome.zarr");
    expect(resolvePath("../gallery.json", "https://example.org/data/c.json")).toBe("https://example.org/gallery.json");
    const a = transformMatrix({ type: "affine", affine: [[2, 0, 0, 1], [0, 3, 0, 2], [0, 0, 4, 3]] }, ["z", "y", "x"]);
    // Rows and columns in z, y, x order, as x, y, z.
    expect(a).toEqual([4, 0, 0, 3, 0, 3, 0, 2, 0, 0, 2, 1, 0, 0, 0, 1]);
    expect(transformMatrix({ type: "displacements" })).toBeUndefined();
    expect(() => readCollection({ hello: 1 }, "https://x/")).toThrow(/not an OME collection/);
  });
});

describe("placing members in a chosen coordinate system", () => {
  const doc = {
    ome: {
      type: "collection",
      name: "two spaces",
      attributes: {
        scene: {
          coordinateSystems: [
            { id: "physical", axes: [{ name: "z", unit: "micrometer" }, { name: "y", unit: "micrometer" }, { name: "x", unit: "micrometer" }] },
            { id: "atlas", axes: [{ name: "z", unit: "micrometer" }, { name: "y", unit: "micrometer" }, { name: "x", unit: "micrometer" }] },
          ],
          coordinateTransformations: [
            { type: "translation", translation: [0, 0, 10], input: { id: "a" }, output: { id: "physical" } },
            { type: "scale", scale: [2, 2, 2], input: { id: "atlas" }, output: { id: "physical" } },
          ],
        },
      },
      nodes: [{ type: "multiscale", name: "A", id: "a", path: { type: "zarr", path: "a.ome.zarr" } }],
    },
  };

  it("composes the chain of transforms, walking one backwards as its inverse", () => {
    const root = readCollection(doc, "https://example.org/c/zarr.json");
    const a = root.nodes[0];
    expect(placeInto(root, a, "physical")).toEqual([1, 0, 0, 10, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    // a → physical (x + 10), then physical → atlas (the inverse of × 2): (x + 10) / 2.
    expect(placeInto(root, a, "atlas")).toEqual([0.5, 0, 0, 5, 0, 0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1]);
    expect(placeInto(root, a, "nowhere")).toBeUndefined();
    expect(sceneSystems(root).map((s) => s.id)).toEqual(["physical", "atlas"]);
    expect(invert([2, 0, 0, 1, 0, 4, 0, 2, 0, 0, 1, 3, 0, 0, 0, 1])).toEqual([0.5, 0, 0, -0.5, 0, 0.25, 0, -0.5, 0, 0, 1, -3, 0, 0, 0, 1]);
  });

  it("looks for a collection in the groups above an image", () => {
    expect(parentGroups("zarr://gs://bucket/study/collection.zarr/images/a.ome.zarr/|zarr2:")).toEqual([
      "https://storage.googleapis.com/bucket/study/collection.zarr/images",
      "https://storage.googleapis.com/bucket/study/collection.zarr",
      "https://storage.googleapis.com/bucket/study",
    ]);
    expect(parentGroups("https://host/a/b.zarr/")).toEqual(["https://host/a"]);
    expect(parentGroups("local://annotations")).toEqual([]);
    expect(isCollection({ zarr_format: 3, attributes: { ome: { type: "collection", nodes: [] } } })).toBe(true);
    expect(isCollection({ zarr_format: 3, attributes: { ome: { multiscales: [] } } })).toBe(false);
  });
});

describe("members warped by a displacement field (RFC-5 displacements)", () => {
  const axes = [{ name: "z", unit: "micrometer" }, { name: "y", unit: "micrometer" }, { name: "x", unit: "micrometer" }];
  const doc = {
    ome: {
      type: "collection",
      name: "warped",
      attributes: {
        scene: {
          coordinateSystems: [
            { id: "physical", axes },
            { id: "atlas", axes },
            { id: "other", axes },
          ],
          coordinateTransformations: [
            { type: "translation", translation: [0, 0, 10], input: { id: "a" }, output: { id: "physical" } },
            // As registration writes it: from the fixed space (atlas) to the moving image's.
            {
              type: "sequence",
              input: { id: "atlas" },
              output: { id: "a" },
              transformations: [{ type: "displacements", path: "coordinateTransformations/swirl" }, { type: "translation", translation: [0, 0, -10] }],
            },
            { type: "displacements", path: "coordinateTransformations/second", input: { id: "atlas" }, output: { id: "other" } },
          ],
        },
      },
      nodes: [{ type: "multiscale", name: "A", id: "a", path: { type: "zarr", path: "a.ome.zarr" } }],
    },
  };
  const root = readCollection(doc, "https://example.org/c.zarr/zarr.json");
  const a = root.nodes[0];

  it("reads a sequence holding a field as steps, its path resolved against the document", () => {
    const t = graph(root).transforms[1];
    expect(transformSteps(t.raw, ["z", "y", "x"], t.document)).toEqual([
      { kind: "field", url: "https://example.org/c.zarr/coordinateTransformations/swirl", inverse: false, components: ["z", "y", "x"] },
      { kind: "affine", m: [1, 0, 0, -10, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
    ]);
    expect(transformSteps({ type: "coordinates", path: "c" }, undefined, t.document)).toEqual([{ kind: "field", url: "https://example.org/c.zarr/c", inverse: false, absolute: true }]);
  });

  it("finds the chain through a field (one at most), which affine placement does not", () => {
    expect(placeInto(root, a, "atlas")).toBeUndefined();
    // a → atlas walks atlas → a backwards: the translation undone, then the field's inverse.
    const steps = chainInto(root, a, "atlas")!;
    expect(steps.map((s) => (s.kind === "field" ? `field${s.inverse ? " inverted" : ""}` : "affine"))).toEqual(["affine", "field inverted"]);
    expect(chainInto(root, a, "physical")).toEqual([{ kind: "affine", m: [1, 0, 0, 10, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }]);
    // Into "other": through two fields.
    const other = chainInto(root, a, "other")!;
    expect(other.filter((s) => s.kind === "field").length).toBe(2);
  });

  it("shows such a member placed by the chain's affines and resampled back through the chain", () => {
    const shown = fieldWarp(chainInto(root, a, "atlas")!, 1e-3)!;
    expect(shown.placement).toEqual([1, 0, 0, 10, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    // Back from the atlas to a: q → q + D(q) (the field as written), then x − 10 µm.
    expect(shown.warp).toEqual({
      kind: "field",
      url: "https://example.org/c.zarr/coordinateTransformations/swirl",
      before: [[1, 0, 0, 0.01, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]],
      after: [[1, 0, 0, -0.01, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]],
      invert: false,
      components: ["z", "y", "x"],
    });
    // A field walked as written (member to system) is undone by its inverse.
    expect((fieldWarp([{ kind: "field", url: "f", inverse: false }], 1)?.warp as { invert?: boolean }).invert).toBe(true);
    // Two fields: two parts, back from the system, each with the affines before it.
    const two = fieldWarp(
      [
        { kind: "field", url: "f1", inverse: false },
        { kind: "affine", m: [1, 0, 0, 2, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
        { kind: "field", url: "f2", inverse: true },
      ],
      1,
    )!.warp as { kind: string; parts: { url: string; invert: boolean; before: number[][]; after: number[][] }[] };
    expect(two.kind).toBe("fields");
    expect(two.parts.map((p) => [p.url, p.invert, p.before.length, p.after.length])).toEqual([
      ["f2", false, 1, 0],
      ["f1", true, 1, 0],
    ]);
    expect(two.parts[1].before[0][3]).toBe(-2);
    expect(fieldWarp(chainInto(root, a, "physical")!, 1)).toBeUndefined();
  });

  it("shows a warped copy (float32) with the image's own contrast", () => {
    const group = { attributes: { ome: { multiscales: [{ datasets: [{ path: "0" }] }] } } };
    expect(firstLevel(group)).toBe("0");
    expect(displayRangeOf(group, { data_type: "uint16" })).toEqual([0, 65535]);
    expect(displayRangeOf({ multiscales: [], omero: { channels: [{ window: { start: 10, end: 900 } }] } }, { dtype: "<u2" })).toEqual([10, 900]);
    expect(displayRangeOf(group, { dtype: "|u1" })).toEqual([0, 255]);
    expect(displayRangeOf(group, { data_type: "float32" })).toBeUndefined();
  });
});

describe("coordinate maps", () => {
  it("are applied as written, and not inverted", async () => {
    const { fieldWarp, transformSteps, inverseOf } = await import("../collection.js");
    const doc = "https://example.org/c/zarr.json";
    const coords = { type: "coordinates", path: "map.zarr" };
    const steps = transformSteps(coords, ["z", "y", "x"], doc)!;
    expect(steps).toEqual([{ kind: "field", url: "https://example.org/c/map.zarr", inverse: false, absolute: true, components: ["z", "y", "x"] }]);
    // Written system → member, walked member → system (backwards): shown through the map as written.
    const back = transformSteps(inverseOf(coords), ["z", "y", "x"], doc)!;
    const shown = fieldWarp(back, 1)!.warp as { absolute?: boolean; invert: boolean };
    expect([shown.absolute, shown.invert]).toEqual([true, false]);
    // Written member → system: showing would need its inverse, which is not computed.
    expect(fieldWarp(steps, 1)).toBeUndefined();
  });
});

describe("transforms walked backwards", () => {
  it("use a bijection's stated inverse, alone or inside a sequence", async () => {
    const { inverseOf, transformSteps } = await import("../collection.js");
    const doc = "https://example.org/c/zarr.json";
    const field = (p: string) => ({ type: "displacements", path: p });
    const shift = { type: "translation", translation: [0, 0, 5] };
    const seq = { type: "sequence", transformations: [shift, { type: "bijection", forward: field("fwd.zarr"), inverse: field("inv.zarr") }] };
    const forward = transformSteps(seq, ["z", "y", "x"], doc)!;
    expect(forward.map((s) => (s.kind === "field" ? `field ${s.url.split("/").pop()} ${s.inverse}` : "affine"))).toEqual(["affine", "field fwd.zarr false"]);
    const back = transformSteps(inverseOf(seq), ["z", "y", "x"], doc)!;
    // Backwards: the bijection's own inverse (not the forward field inverted), then the shift undone.
    expect(back.map((s) => (s.kind === "field" ? `field ${s.url.split("/").pop()} ${s.inverse}` : "affine"))).toEqual(["field inv.zarr false", "affine"]);
    expect(back[1].kind === "affine" && back[1].m[3]).toBe(-5);
    // A field with no stated inverse, backwards, is inverted.
    const plain = transformSteps(inverseOf(field("only.zarr")), ["z", "y", "x"], doc)!;
    expect(plain[0].kind === "field" && plain[0].inverse).toBe(true);
    expect(inverseOf(inverseOf(seq))).toEqual(seq);
  });
});

describe("building a collection", () => {
  it("reads the Zarr group a layer's source is", () => {
    expect(zarrGroupUrl("zarr://gs://bucket/a/b.ome.zarr/|zarr3:")).toBe("https://storage.googleapis.com/bucket/a/b.ome.zarr");
    expect(zarrGroupUrl({ url: "zarr://https://host/x.zarr/" })).toBe("https://host/x.zarr");
    expect(zarrGroupUrl("https://host/y.ome.zarr")).toBe("https://host/y.ome.zarr");
    expect(zarrGroupUrl("precomputed://gs://bucket/seg")).toBeUndefined();
    expect(zarrGroupUrl("local://annotations")).toBeUndefined();
    const taken = new Set<string>();
    expect([freshId("SRB 2026a", taken), freshId("SRB 2026a", taken), freshId("!!", taken)]).toEqual(["srb-2026a", "srb-2026a-2", "item"]);
  });

  it("writes a 4 × 4 as the simplest transform, in the system's axis order, and reads it back", () => {
    const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    expect(transformJson(I)).toEqual({ type: "identity" });
    expect(transformJson([1, 0, 0, 5, 0, 1, 0, 0, 0, 0, 1, -2, 0, 0, 0, 1])).toEqual({ type: "translation", translation: [-2, 0, 5] });
    expect(transformJson([2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 4, 0, 0, 0, 0, 1])).toEqual({ type: "scale", scale: [4, 3, 2] });
    const rotated = [0, -1, 0, 1, 1, 0, 0, 2, 0, 0, 1, 3, 0, 0, 0, 1];
    const t = transformJson(rotated);
    expect(t.type).toBe("affine");
    expect(transformMatrix(t, ["z", "y", "x"])).toEqual(rotated);
    const s = transformJson([-1, 0, 0, 7, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    expect(transformMatrix(s, ["z", "y", "x"])).toEqual([-1, 0, 0, 7, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  });

  it("makes a collection of a scene's images, placed as the scene shows them", () => {
    const doc = collectionFromScene("My scene", { name: "Scene", unit: "micrometer" }, [
      { name: "A", url: "https://host/a.zarr" },
      { name: "B", url: "https://host/b.zarr", placement: [1, 0, 0, 5, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
    ]);
    const root = readCollection(doc, "https://example.org/");
    expect(root.name).toBe("My scene");
    expect(sceneSystems(root).map((s) => s.id)).toEqual(["scene"]);
    const m = members(root);
    expect(m.map((x) => x.node.location?.url)).toEqual(["https://host/a.zarr", "https://host/b.zarr"]);
    // 5 mm along x is 5000 µm.
    expect(placeInto(root, m[1].node, "scene")).toEqual([1, 0, 0, 5000, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    expect(placeInto(root, m[0].node, "scene")).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  });

  it("edits members, systems and transforms, leaving the document given as it was", () => {
    const doc = collectionFromScene("c", { name: "Scene", unit: "micrometer" }, [{ name: "A", url: "https://host/a.zarr" }]);
    let next = editCollection(doc, { op: "addSystem", name: "Atlas", unit: "millimeter" });
    next = editCollection(next, { op: "addMember", name: "A", url: "https://host/a2.zarr" });
    next = editCollection(next, { op: "addTransform", transform: { type: "scale", scale: [1000, 1000, 1000], input: { id: "atlas" }, output: { id: "scene" } } });
    next = editCollection(next, { op: "rename", name: "renamed" });
    let root = readCollection(next, "https://example.org/");
    expect(root.name).toBe("renamed");
    expect(root.nodes.map((n) => n.id)).toEqual(["a", "a-2"]);
    expect(sceneSystems(root).map((s) => `${s.id} ${s.units[0]}`)).toEqual(["scene micrometer", "atlas millimeter"]);
    // A placed in the atlas through the scene: × 1/1000 takes micrometres to millimetres, so the image keeps its size.
    expect(placeInto(root, root.nodes[0], "atlas")?.[0]).toBeCloseTo(1);
    expect(readCollection(doc, "https://example.org/").nodes).toHaveLength(1);
    next = editCollection(next, { op: "removeMember", id: "a" });
    root = readCollection(next, "https://example.org/");
    expect(root.nodes.map((n) => n.id)).toEqual(["a-2"]);
    expect(root.transforms.map((t) => `${t.input}→${t.output}`)).toEqual(["atlas→scene"]);
    next = editCollection(next, { op: "removeSystem", id: "atlas" });
    expect(readCollection(next, "https://example.org/").transforms).toEqual([]);
    next = editCollection(next, { op: "addTransform", transform: { type: "identity", input: { id: "a-2" }, output: { id: "scene" } } });
    next = editCollection(next, { op: "setTransform", index: 0, transform: { type: "translation", translation: [0, 0, 1], input: { id: "a-2" }, output: { id: "scene" } } });
    expect(readCollection(next, "https://example.org/").transforms[0].type).toBe("translation");
    next = editCollection(next, { op: "removeTransform", index: 0 });
    expect(readCollection(next, "https://example.org/").transforms).toEqual([]);
  });

  it("edits the example where it keeps its transforms", () => {
    const next = editCollection(example, { op: "removeTransform", index: 1 });
    expect(readCollection(next, "https://example.org/").transforms.map((t) => t.input)).toEqual(["srb-left", "srb-right"]);
    expect(example.ome.attributes.scene.coordinateTransformations).toHaveLength(3);
  });
});

describe("each kind of transform (OME-NGFF 0.6), on axes z, y, x", () => {
  const zyx = ["z", "y", "x"];
  const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  it("identity, scale and translation", () => {
    expect(transformMatrix({ type: "identity" }, zyx)).toEqual(I);
    expect(transformMatrix({ type: "scale", scale: [4, 3, 2] }, zyx)).toEqual([2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 4, 0, 0, 0, 0, 1]);
    expect(transformMatrix({ type: "translation", translation: [7, 8, 9] }, zyx)).toEqual([1, 0, 0, 9, 0, 1, 0, 8, 0, 0, 1, 7, 0, 0, 0, 1]);
  });

  it("rotation, nested or flat, rows and columns in the system's order", () => {
    // A quarter turn in the x–y plane, written on z, y, x: y' = x, x' = −y.
    const nested = transformMatrix({ type: "rotation", rotation: [[1, 0, 0], [0, 0, 1], [0, -1, 0]] }, zyx);
    expect(nested).toEqual([0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    expect(transformMatrix({ type: "rotation", rotation: [1, 0, 0, 0, 0, 1, 0, -1, 0] }, zyx)).toEqual(nested);
    expect(transformMatrix({ type: "rotation", rotation: [1, 0] }, zyx)).toBeUndefined();
  });

  it("mapAxis, as 0.6's indices and as the draft's names", () => {
    // Output z, y, x take input x, y, z: z and x swapped.
    const swap = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1];
    expect(transformMatrix({ type: "mapAxis", mapAxis: [2, 1, 0] }, zyx)).toEqual(swap);
    expect(transformMatrix({ type: "mapAxis", mapAxis: { z: "x", y: "y", x: "z" } }, zyx)).toEqual(swap);
    // Not a permutation: x and y both take y (a projection, which still composes).
    expect(transformMatrix({ type: "mapAxis", mapAxis: [0, 1, 1] }, zyx)).toEqual([0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    expect(transformMatrix({ type: "mapAxis", mapAxis: { z: "c", y: "y", x: "x" } }, zyx)).toBeUndefined();
  });

  it("affine, sequence and bijection (its forward side)", () => {
    const affine = { type: "affine", affine: [[1, 0, 0, 1], [0, 1, 0, 2], [0, 0, 1, 3]] };
    expect(transformMatrix(affine, zyx)).toEqual([1, 0, 0, 3, 0, 1, 0, 2, 0, 0, 1, 1, 0, 0, 0, 1]);
    expect(transformMatrix({ type: "sequence", transformations: [{ type: "scale", scale: [1, 1, 2] }, { type: "translation", translation: [0, 0, 5] }] }, zyx)).toEqual([2, 0, 0, 5, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    expect(transformMatrix({ type: "bijection", forward: { type: "scale", scale: [2, 2, 2] }, inverse: { type: "scale", scale: [0.5, 0.5, 0.5] } }, zyx)).toEqual([2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1]);
  });

  it("places a member through a rotation and a mapAxis composed with the others", () => {
    const doc = {
      ome: {
        type: "collection",
        name: "turned",
        attributes: {
          scene: {
            coordinateSystems: [{ id: "world", axes: ["z", "y", "x"].map((name) => ({ name, unit: "micrometer" })) }],
            coordinateTransformations: [
              {
                type: "sequence",
                input: { id: "a" },
                output: { id: "world" },
                transformations: [
                  { type: "mapAxis", mapAxis: [2, 1, 0] },
                  { type: "rotation", rotation: [[1, 0, 0], [0, 0, 1], [0, -1, 0]] },
                  { type: "translation", translation: [0, 0, 10] },
                ],
              },
            ],
          },
        },
        nodes: [{ type: "multiscale", name: "A", id: "a", path: "a.zarr" }],
      },
    };
    const root = readCollection(doc, "https://example.org/c.json");
    // z and x swapped, then the quarter turn (x' = −y, y' = x), then 10 along x: x' = −y + 10, y' = z, z' = x.
    expect(placeInto(root, root.nodes[0], "world")).toEqual([0, -1, 0, 10, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 1]);
    expect(unappliedKinds(root, root.nodes[0])).toEqual([]);
  });

  it("names the kinds it cannot apply on a member's way, and composes affine chains found through bijections", () => {
    const doc = {
      ome: {
        type: "collection",
        name: "mixed",
        attributes: {
          scene: {
            coordinateSystems: [
              { id: "world", axes: ["z", "y", "x"] },
              { id: "other", axes: ["z", "y", "x"] },
            ],
            coordinateTransformations: [
              { type: "byDimension", input: { id: "a" }, output: { id: "world" }, transformations: [] },
              { type: "sequence", input: { id: "b" }, output: { id: "world" }, transformations: [{ type: "scale", scale: [1, 1, 1] }, { type: "byDimension" }] },
              { type: "bijection", input: { id: "c" }, output: { id: "other" }, forward: { type: "scale", scale: [2, 2, 2] }, inverse: { type: "scale", scale: [0.5, 0.5, 0.5] } },
            ],
          },
        },
        nodes: ["a", "b", "c", "d"].map((id) => ({ type: "multiscale", name: id.toUpperCase(), id, path: `${id}.zarr` })),
      },
    };
    const root = readCollection(doc, "https://example.org/c.json");
    const [a, b, c, d] = root.nodes;
    expect(placeInto(root, a, "world")).toBeUndefined();
    expect(unappliedKinds(root, a)).toEqual(["byDimension"]);
    expect(unappliedKinds(root, b)).toEqual(["byDimension"]);
    expect(unappliedKinds(root, d)).toEqual([]);
    // A chain of affines alone, as chainInto finds it, is one matrix.
    const steps = chainInto(root, c, "other")!;
    expect(stepsMatrix(steps)).toEqual([2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1]);
    expect(stepsMatrix([{ kind: "field", url: "f", inverse: false }])).toBeUndefined();
  });
});

describe("units and label images", () => {
  it("reads every unit OME-NGFF names, and says which it does not know (read as mm)", () => {
    expect(unitOf({ units: ["micrometer"] })).toEqual({ mm: 1e-3 });
    expect(unitOf({ units: ["", "centimeter"] })).toEqual({ mm: 10 });
    expect(unitOf({ units: ["parsec"] }).unknown).toBeUndefined();
    expect(unitOf({ units: ["pixel"] })).toEqual({ mm: 1, unknown: "pixel" });
    expect(unitOf({ units: [""] })).toEqual({ mm: 1 });
    expect(unitOf(undefined)).toEqual({ mm: 1 });
  });

  it("knows a label image by its metadata (0.4 and 0.5+) or its labels group", () => {
    expect(isLabelImage({ attributes: { ome: { "image-label": { version: "0.5" }, multiscales: [] } } })).toBe(true);
    expect(isLabelImage({ "image-label": {}, multiscales: [] })).toBe(true);
    expect(isLabelImage({ attributes: { ome: { multiscales: [] } } })).toBe(false);
    expect(isLabelImage(undefined, "https://x/image.ome.zarr/labels/cells")).toBe(true);
    expect(isLabelImage(undefined, "https://x/labels.ome.zarr")).toBe(false);
    const root = readCollection({ ome: { type: "collection", nodes: [{ type: "multiscale", name: "L", attributes: { "image-label": {} }, path: "l.zarr" }] } }, "https://x/c.json");
    expect(root.nodes[0].label).toBe(true);
  });
});

describe("units, and members' own spaces", () => {
  const axes = (unit: string) => ["z", "y", "x"].map((name) => ({ name, type: "space", unit }));
  const doc = {
    ome: {
      version: "0.x",
      type: "collection",
      name: "units",
      nodes: [{ type: "multiscale", name: "cell", id: "cell", path: { type: "zarr", path: "cell.zarr" }, attributes: { coordinateSystems: [{ id: "cell-own", axes: axes("micrometer") }] } }],
      attributes: {
        scene: {
          coordinateSystems: [{ id: "slab", name: "Slab", axes: axes("millimeter") }, { id: "stage", name: "Stage", axes: axes("nanometer") }],
          coordinateTransformations: [
            // 1 µm is 0.001 mm: the same size, moved 2 mm along x.
            { type: "sequence", transformations: [{ type: "scale", scale: [1e-3, 1e-3, 1e-3] }, { type: "translation", translation: [0, 0, 2] }], input: { id: "cell-own" }, output: { id: "slab" } },
            { type: "scale", scale: [1e6, 1e6, 1e6], input: { id: "slab" }, output: { id: "stage" } },
          ],
        },
      },
    },
  };

  it("places an image at its true size in a space of another unit, near or by way of another", () => {
    const root = readCollection(doc, "https://x.org/c.json");
    const [{ node }] = members(root);
    // Lengths in the space's unit, the linear part between millimetres.
    const slab = placeInto(root, node, "slab")!;
    expect([slab[0], slab[5], slab[3]].map((v) => Number(v.toFixed(9)))).toEqual([1, 1, 2]);
    const stage = placeInto(root, node, "stage")!;
    expect(stage[0]).toBeCloseTo(1, 9);
    expect(stage[3]).toBeCloseTo(2e6, 3);
    expect(stepsMatrix(chainInto(root, node, "stage")!)![3]).toBeCloseTo(2e6, 3);
    expect(endUnits(root, "cell-own", "slab")).toEqual([1e-3, 1]);
    // What a link does, in millimetres.
    const m = linkMatrix(root, graph(root).transforms[0])!;
    expect([m[0], m[3]].map((v) => Number(v.toFixed(9)))).toEqual([1, 2]);
  });

  it("reads a transform that names an image's own space by the image's address", () => {
    const by = structuredClone(doc);
    (by.ome.attributes.scene.coordinateTransformations[0] as any).input = { path: "./cell.zarr", id: "whatever-it-calls-it" };
    const root = readCollection(by, "https://x.org/c.json");
    expect(placeInto(root, members(root)[0].node, "slab")![3]).toBeCloseTo(2, 9);
  });

  it("refuses a document of the proposal's version 3 by name", () => {
    expect(() => readCollection({ ome: { version: "0.x", content: { type: "collection", nodes: [] } } }, "https://x.org/c.json")).toThrow(/version 3 .* only version 1/);
  });

  it("writes the images' own units and labels when made from a scene, each id and name once", () => {
    const made = collectionFromScene("Set", { name: "Shared space", unit: "millimeter" }, [
      { name: "cell", url: "https://x.org/cell.zarr", unit: "micrometer" },
      { name: "cell-own", url: "https://x.org/b.zarr", unit: "millimeter", labels: true },
    ]);
    const root = readCollection(made, "https://x.org/c.json");
    const nodes = members(root).map((m) => m.node);
    expect(nodes.map((n) => [n.label === true, n.systems[0].units[0]])).toEqual([[false, "micrometer"], [true, "millimeter"]]);
    expect(made.ome.attributes.scene.coordinateTransformations[0]).toMatchObject({ type: "scale", scale: [1e-3, 1e-3, 1e-3] });
    expect(placeInto(root, nodes[0], "shared-space")!.slice(0, 4).map((v) => Number(v.toFixed(9)))).toEqual([1, 0, 0, 0]);
    const ids = nodes.flatMap((n) => [n.id, ...n.systems.map((s) => s.id)]);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-zA-Z0-9-_.]+$/);
  });

  it("adds an image with a name of its own, where its file puts it, and renames and adds spaces", () => {
    let d: any = editCollection(doc, { op: "addMember", name: "cell", url: "https://x.org/two.zarr", unit: "nanometer", into: "slab" });
    let root = readCollection(d, "https://x.org/c.json");
    const added = members(root)[1].node;
    expect(added.name).toBe("cell 2");
    expect(placeInto(root, added, "slab")![0]).toBeCloseTo(1, 9);
    d = editCollection(d, { op: "renameSystem", id: "slab", name: "Tissue slab" });
    expect(sceneSystems(readCollection(d, "https://x.org/c.json"))[0]).toMatchObject({ id: "slab", name: "Tissue slab" });
    // The first space of a collection that had none: every image in it where its own file puts it.
    const bare = { ome: { type: "collection", name: "bare", nodes: doc.ome.nodes } };
    root = readCollection(editCollection(bare, { op: "addSystem", name: "Atlas", unit: "millimeter", join: true }), "https://x.org/c.json");
    expect(placeInto(root, members(root)[0].node, "atlas")![0]).toBeCloseTo(1, 9);
    expect(keysOf(members(root)[0].node)).toEqual(["cell", "cell", "cell-own"]);
  });

  it("reads an image's unit, and writes a copy's addresses in full", () => {
    expect(imageUnit({ attributes: { ome: { multiscales: [{ axes: [{ name: "c", type: "channel" }, { name: "x", type: "space", unit: "millimeter" }] }] } } })).toBe("millimeter");
    expect(imageUnit({ multiscales: [{ axes: ["z", "y", "x"] }] })).toBeUndefined();
    const field: any = structuredClone(doc);
    field.ome.attributes.scene.coordinateTransformations.push({ type: "sequence", transformations: [{ type: "displacements", path: "warp.zarr" }], input: { id: "cell" }, output: { id: "stage" } });
    const full = withFullAddresses(field, "https://x.org/set/c.json");
    expect(full.ome.nodes[0].path.path).toBe("https://x.org/set/cell.zarr");
    expect(full.ome.attributes.scene.coordinateTransformations[2].transformations[0].path).toBe("https://x.org/set/warp.zarr");
    expect(field.ome.nodes[0].path.path).toBe("cell.zarr");
  });
});
