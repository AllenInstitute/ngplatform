/** The panel's words: a rule read back as a sentence, a region's name and choice, counts and lengths. */
import { describe, expect, it } from "vitest";
import type { Roi } from "../roi.js";
import { counted, lengthText, letter, nounsOf, regionName, roleOf, roleOptions, rolePatch, ruleText } from "../words.js";

const lines = nounsOf("zarr-vectors", "streamline");
const none = { ranges: {}, includeTags: [], excludeTags: [] };
const roi = (shape: Roi["shape"], op: Roi["op"], more: Partial<Roi> = {}): Roi => ({ id: "r", shape, op, center: [0, 0, 0], radius: 1, size: [1, 1, 1], ...more });

describe("the rule as a sentence", () => {
  const said = (...rois: Roi[]) => ruleText(rois, none, lines);
  it("says what is needed, what is not allowed, and one of several", () => {
    expect(said()).toBe("");
    expect(said(roi("sphere", "and"))).toBe("Streamlines through sphere A.");
    expect(said(roi("sphere", "and"), roi("box", "and"), roi("disk", "not"))).toBe("Streamlines through sphere A and box B, not through disk C.");
    expect(said(roi("sphere", "and", { ends: "either" }), roi("box", "not", { ends: "both" }))).toBe("Streamlines with an end in sphere A, not with both ends in box B.");
    expect(said(roi("sphere", "or"), roi("box", "or"))).toBe("Streamlines through sphere A or box B.");
    // One alone is needed, as the count has it.
    expect(said(roi("sphere", "or"))).toBe("Streamlines through sphere A.");
  });
  it("names labels, ranges and stored groups", () => {
    const label = roi("mask", "and", { mask: { layer: "aseg", label: 49, name: "Right-Thalamus" } });
    expect(ruleText([label, roi("mask", "not", { mask: { layer: "aseg", label: 17 } })], { ranges: { length: [20, 100.123456] }, includeTags: ["left"], excludeTags: ["short"] }, lines)).toBe(
      "Streamlines through Right-Thalamus, not through label 17, with length from 20 to 100.1, in stored group left, not in stored group short.",
    );
  });
});

describe("names and choices", () => {
  it("letters regions, and names a label or an image", () => {
    expect([0, 25, 26, 52].map(letter)).toEqual(["A", "Z", "AA", "BA"]);
    expect(regionName(roi("disk", "and"), 1)).toBe("Disk B");
    expect(regionName(roi("mask", "and", { mask: { layer: "fa" } }), 2)).toBe("Mask C (fa)");
  });
  it("turns every choice into an operator and ends, and back", () => {
    for (const [role] of roleOptions(true)) expect(roleOf({ ...rolePatch(role) })).toBe(role);
    expect(roleOptions(false).map(([role]) => role)).toEqual(["and", "not", "or"]);
  });
  it("counts what the data holds, and says lengths shortly", () => {
    expect(counted(1, lines)).toBe("1 streamline");
    expect(counted(2, nounsOf("segmentation", undefined))).toBe("2 segments");
    expect(counted(2, nounsOf("zarr-vectors", "skeleton"))).toBe("2 skeletons");
    expect([110.6, 84.51, 8.44, 0.351].map(lengthText)).toEqual(["111 mm", "84.5 mm", "8.4 mm", "0.35 mm"]);
  });
});
