/**
 * The Colour by controls' shader: the choices read back from it; groups by
 * their stored colours or a palette, those not chosen hidden in as few tests
 * as their runs allow; an attribute through a colour map between a low and a
 * high control, outside that window hidden when asked; and the stores'
 * taxonomies read as groups.
 */
import { describe, expect, it } from "vitest";
import { groupColourShader } from "../plugins/zarr-vectors/src/geometry_kind.js";
import { taxonomyGroups } from "../plugins/zarr-vectors/src/store.js";
import { attributeRange, attributeShaderId, colourLookOf, colourShader, groupPalette, layerColourLook, lookAttributes, MAX_RUNS, runs, unpackRgb, writtenLook } from "../src/engine/colour_shader.js";
import { colormapSamples } from "../src/engine/colormaps.js";

describe("colour by shader", () => {
  it("draws segments in the layer's own colours", () => {
    const text = colourShader({ by: "segment" });
    expect(text).toMatch(/emitDefault\(\);/);
    expect(colourLookOf(text)).toEqual({ by: "segment" });
    expect(colourLookOf("void main() { emitDefault(); }")).toBeUndefined();
  });

  it("colours by group, in the store's colours or a palette, hiding the groups not chosen", () => {
    const look = { by: "group" as const, group: { tier: "class", attribute: "class_index", colorAttribute: "class_color", colours: "stored" as const, shown: [3, 1, 2, 7] } };
    const text = colourShader(look);
    expect(colourLookOf(text)).toEqual(look);
    expect(text).toMatch(/float group = prop_class_index\(\);/);
    expect(text).toMatch(/if \(k >= 1 && k <= 3\) return true;/);
    expect(text).toMatch(/if \(k == 7\) return true;/);
    expect(text).toMatch(/if \(!zvShown\(group\)\) discard;/);
    expect(text).toMatch(/emitRGB\(zvPacked\(prop_class_color\(\)\)\);/);
    const palette = colourShader({ by: "group", group: { ...look.group, colours: "palette", shown: undefined } });
    // A point of no group is grey, not another group's colour.
    expect(palette).toMatch(/emitRGB\(group < -0\.5 \? vec3\(0\.4\) : zvPalette\(group\)\);/);
    expect(palette).not.toMatch(/discard/);
    // Too many runs to test: every group shows.
    const scattered = Array.from({ length: MAX_RUNS + 1 }, (_, i) => 2 * i);
    expect(colourShader({ by: "group", group: { ...look.group, shown: scattered } })).not.toMatch(/discard/);
  });

  it("draws a value that is not there grey, and still knows the shaders older links hold", () => {
    for (const look of [
      { by: "attribute" as const, attribute: "qv", range: [0, 40] as [number, number] },
      { by: "group" as const, group: { tier: "type", attribute: "type", colours: "palette" as const } },
    ]) {
      const [now, before] = [colourShader(look), colourShader(look, true)];
      expect(now).toMatch(/\? vec3\(0\.4\) : /);
      expect(before).not.toMatch(/vec3\(0\.4\)/);
      expect([writtenLook(now), writtenLook(before)]).toEqual([look, look]);
      expect(writtenLook(before.replace("emitRGB", "emitRGB /* mine */"))).toBeUndefined();
    }
  });

  it("is what a store with a taxonomy starts with: its coarsest group in the store's colours", () => {
    const look = { by: "group" as const, group: { tier: "class", attribute: "class_index", colorAttribute: "class_color", colours: "stored" as const } };
    expect(groupColourShader("class", "class_index", "class_color")).toBe(colourShader(look));
    expect(colourLookOf(groupColourShader("class", "class_index", "class_color"))).toEqual(look);
  });

  it("merges chosen groups into runs", () => {
    expect(runs([5, 1, 2, 3, 9, 10, 2])).toEqual([[1, 3], [5, 5], [9, 10]]);
    expect(runs([])).toEqual([]);
  });

  it("colours by an attribute through a colour map between a low and a high control", () => {
    const look = { by: "attribute" as const, attribute: "gene_Slc17a7", colormap: "magma", range: [0, 8] as [number, number], low: 0.5, high: 6, hideOutside: true };
    const text = colourShader(look);
    expect(colourLookOf(text)).toEqual(look);
    expect(text).toMatch(/#uicontrol float low slider\(min=0\.0, max=8\.0, step=0\.008, default=0\.5\)/);
    expect(text).toMatch(/#uicontrol float high slider\(min=0\.0, max=8\.0, step=0\.008, default=6\.0\)/);
    expect(text).toMatch(/vec3 colormap\(float x\)/);
    expect(text).toMatch(/if \(!\(value >= low && value <= high\)\) discard;/);
    expect(colourShader({ ...look, hideOutside: false })).not.toMatch(/discard/);
  });

  it("starts an attribute's window at its 2nd and 98th percentiles", () => {
    const values = Float32Array.from({ length: 101 }, (_, i) => i);
    expect(attributeRange(values)).toEqual({ range: [0, 100], low: 2, high: 98 });
    expect(attributeRange([NaN, 4, 4])).toEqual({ range: [4, 5], low: 4, high: 4 });
    expect(attributeRange([])).toEqual({ range: [0, 1], low: 0, high: 1 });
    // Nearly all of them one value: the others are still told apart.
    expect(attributeRange([1, ...Array.from({ length: 99 }, () => 3)])).toEqual({ range: [1, 3], low: 1, high: 3 });
    // A handful of values keeps its largest.
    expect(attributeRange([10, 20, 30, 40, 50, 60, 70])).toEqual({ range: [10, 70], low: 10, high: 70 });
  });

  it("spans every value as the 32-bit number the shader compares, never a rounding short", () => {
    for (const v of [0.123456789, -0.123456789, 1234567.89, 1e-7 / 3, -98765.4321, 0.1]) {
      const { range } = attributeRange([Math.fround(v), Math.fround(v * 1.7), Math.fround(v * 0.4)]);
      for (const w of [v, v * 1.7, v * 0.4]) {
        expect(Math.fround(range[0])).toBeLessThanOrEqual(Math.fround(w));
        expect(Math.fround(range[1])).toBeGreaterThanOrEqual(Math.fround(w));
      }
    }
  });

  it("colours by direction, and tells its own shaders from those written or edited by hand", () => {
    const direction = colourShader({ by: "direction" });
    expect(direction).toMatch(/emitRGB\(abs\(prop_tangent\(\)\)\);/);
    expect(writtenLook(direction)).toEqual({ by: "direction" });
    expect(writtenLook("void main() { emitRGB(abs(prop_tangent())); }")).toEqual({ by: "direction" });
    expect(writtenLook("void main() {\n  emitDefault();\n}\n")).toEqual({ by: "segment" });
    const look = { by: "attribute" as const, attribute: "FA", colormap: "magma", range: [0, 1] as [number, number], low: 0.2, high: 0.8, hideOutside: true };
    const text = colourShader(look);
    expect(writtenLook(text)).toEqual(look);
    // Edited below its first line: the person's own from then on, though the line still reads as a look.
    const edited = text.replace("emitRGB(", "emitRGB(0.5 * ");
    expect(colourLookOf(edited)).toEqual(look);
    expect(writtenLook(edited)).toBeUndefined();
    expect(writtenLook("void main() { emitRGB(vec3(prop_FA())); }")).toBeUndefined();
  });
});

describe("a store's taxonomy as groups", () => {
  it("lists its tiers coarsest first, with their names, colours and parents", () => {
    const taxonomy = {
      tiers: [
        { name: "neurotransmitter", attribute: "neurotransmitter_index", color_attribute: "neurotransmitter_color", count: 2 },
        { name: "class", attribute: "class_index", color_attribute: "class_color", count: 2 },
        { name: "subclass", attribute: "subclass_index", count: 3, parent_tier: "class", parent_index: [0, 0, 1] },
      ],
      depth_order: ["class", "subclass"],
    };
    const groups = taxonomyGroups(taxonomy, { class: ["01 IT-ET Glut", "02 NP-CT-L6b Glut"], neurotransmitter: ["Glut", "GABA"] });
    expect(groups.map((g) => g.name)).toEqual(["class", "subclass", "neurotransmitter"]);
    expect(groups[0]).toEqual({ name: "class", attribute: "class_index", colorAttribute: "class_color", count: 2, names: ["01 IT-ET Glut", "02 NP-CT-L6b Glut"] });
    expect(groups[1]).toEqual({ name: "subclass", attribute: "subclass_index", count: 3, parent: "class", parentIndex: [0, 0, 1] });
    expect(taxonomyGroups(undefined, undefined)).toEqual([]);
  });
});

describe("a layer's look, for the plugins that draw it themselves", () => {
  it("reads the look from the layer's state, its low and high as last dragged", () => {
    const look = { by: "attribute" as const, attribute: "gene_A", colormap: "magma", range: [0, 8] as [number, number], low: 0.5, high: 6, hideOutside: true };
    const spec = { skeletonRendering: { shader: colourShader(look), shaderControls: { low: 1.5, high: 4 } } };
    expect(layerColourLook(spec)).toEqual({ ...look, low: 1.5, high: 4 });
    expect(layerColourLook({ skeletonRendering: { shader: colourShader(look) } })).toEqual(look);
    // By segment, a shader of its own, or none: no look.
    expect(layerColourLook({ skeletonRendering: { shader: colourShader({ by: "segment" }) } })).toBeUndefined();
    expect(layerColourLook({ skeletonRendering: { shader: "void main() { emitDefault(); }" } })).toBeUndefined();
    expect(layerColourLook(undefined)).toBeUndefined();
    expect(lookAttributes(look)).toEqual(["gene_A"]);
    const group = { tier: "class", attribute: "class_index", colorAttribute: "class_color", colours: "stored" as const };
    expect(lookAttributes({ by: "group", group })).toEqual(["class_index", "class_color"]);
    expect(lookAttributes({ by: "group", group: { ...group, colours: "palette" } })).toEqual(["class_index"]);
  });

  it("colours as the shader does: a group's palette colour, a stored colour, an attribute's id", () => {
    // Group 0: hue 0 at 0.75; group 1: lighter by 0.55; groups 2 and 3 dimmed to 0.8.
    expect(groupPalette(0)).toEqual([1, 0.25, 0.25]);
    expect(groupPalette(2)[0]).toBeLessThanOrEqual(0.8 + 1e-9);
    expect(unpackRgb(0xff8000)).toEqual([1, 128 / 255, 0]);
    expect(attributeShaderId("obj:group")).toBe("obj_group");
    expect(attributeShaderId("2900052N01Rik")).toBe("a_2900052N01Rik");
  });

  it("samples a colour map as a table", () => {
    const v = colormapSamples("viridis", 33)!;
    expect(v[0][0]).toBeCloseTo(0.267, 3);
    expect(v[32][1]).toBeCloseTo(0.906, 3);
    expect(colormapSamples("jet", 3)).toEqual([[0, 0, 0.5], [0.5, 1, 0.5], [0.5, 0, 0]]);
    expect(colormapSamples("grayscale", 2)).toEqual([[0, 0, 0], [1, 1, 1]]);
    expect(colormapSamples("heat")).toBeUndefined();
  });
});
