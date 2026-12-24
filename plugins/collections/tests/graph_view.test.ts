/**
 * The graph's layout at scale (a hundred members over two systems, and
 * some joined to none): no box overlaps another or leaves the drawing, names
 * fit their boxes, a large group is folded and opened, and the keyboard's
 * moves between boxes.
 */
import { describe, expect, it } from "vitest";
import { fit, GRAPH, shortName, type GraphBox, type GraphInput, layoutGraph, nextBox, SHOWN } from "../graph_view.js";

/** `n` members: most joined to MNI by a translation, every fifth to World by an affine too, the last three to nothing. */
function synthetic(n: number): GraphInput {
  const members = Array.from({ length: n }, (_, i) => ({ name: `sub-${String(i).padStart(3, "0")}_sample-brain_stain-lectin.ome.zarr`, keys: [`m${i}`] }));
  const links = members.slice(0, n - 3).flatMap((_, i) => [
    { key: `a${i}`, input: `m${i}`, output: "mni", words: ["moved 12.1 mm", "turned 12.0°", "scaled 0.95"] },
    // Written the other way round: from the space to the image.
    ...(i % 5 === 0 ? [{ key: `b${i}`, input: "world", output: `m${i}`, words: [] }] : []),
  ]);
  links.push({ key: "between", input: "world", output: "mni", words: ["moved 3 mm"] });
  return { systems: [{ id: "mni", name: "MNI", note: "shown" }, { id: "world", name: "World" }], members, links };
}

const overlap = (a: GraphBox, b: GraphBox) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

function expectTidy(boxes: GraphBox[], width: number, height: number) {
  for (const b of boxes) {
    expect(b.x).toBeGreaterThanOrEqual(0);
    expect(b.y).toBeGreaterThanOrEqual(0);
    expect(b.x + b.w).toBeLessThanOrEqual(width);
    expect(b.y + b.h).toBeLessThanOrEqual(height);
    // Each line fits its box at a caption character's width.
    for (const line of b.lines) if (line) expect(line.length * GRAPH.char).toBeLessThanOrEqual(b.w + 0.01);
  }
  for (let i = 0; i < boxes.length; ++i) for (let j = i + 1; j < boxes.length; ++j) expect(overlap(boxes[i], boxes[j]), `${boxes[i].key} / ${boxes[j].key}`).toBe(false);
}

describe("the collection graph's layout", () => {
  it("groups a hundred members by system, folded, with no box overlapping another", () => {
    const layout = layoutGraph(synthetic(100), new Set(), "mni");
    expectTidy(layout.boxes, layout.width, layout.height);
    const systems = layout.boxes.filter((b) => b.kind === "system");
    // World leads to MNI, so it comes first.
    expect(systems.map((b) => b.lines)).toEqual([["World", undefined], ["MNI", "shown"]]);
    // MNI's 97 members fold to SHOWN - 1 and "+86 more"; World's 20 likewise; the three joined to nothing are shown.
    const more = layout.boxes.filter((b) => b.kind === "more");
    expect(more.map((b) => b.lines[0])).toEqual([`+${20 - (SHOWN - 1)} more`, `+${97 - (SHOWN - 1)} more`]);
    expect(layout.boxes.filter((b) => b.kind === "member")).toHaveLength(2 * (SHOWN - 1) + 3);
    // Readable at the panel's width: some forty rows at most.
    expect(layout.height).toBeLessThan(1200);
    // Each image shown has its link on its line, in words; the link between the spaces has a row, and an arrow.
    expect(layout.boxes.filter((b) => b.kind === "link")).toHaveLength(2 * (SHOWN - 1) + 1);
    expect(layout.boxes.find((b) => b.key === "l:a0")!.lines).toEqual(["moved 12.1 mm", "turned 12.0°, scaled 0.95"]);
    expect(layout.boxes.find((b) => b.key === "l:b0")!.lines[0]).toBe("where its file puts it");
    expect(layout.boxes.find((b) => b.key === "l:between")!.lines).toEqual(["→ MNI: moved 3 mm"]);
    expect(layout.lines.filter((l) => l.link === "between" && l.arrow)).toHaveLength(1);
  });

  it("shows every member of a group opened, still with no overlaps", () => {
    const layout = layoutGraph(synthetic(100), new Set(["s:mni", "s:world"]));
    expectTidy(layout.boxes, layout.width, layout.height);
    expect(layout.boxes.filter((b) => b.kind === "member")).toHaveLength(97 + 20 + 3);
    expect(layout.boxes.filter((b) => b.kind === "more").map((b) => b.lines[0])).toEqual(["Show fewer", "Show fewer"]);
  });

  it("names each box for a screen reader, and cuts long names to their box", () => {
    const layout = layoutGraph(synthetic(10), new Set(), "mni");
    const first = layout.boxes.find((b) => b.kind === "member")!;
    expect(first.label).toBe("image sub-000_sample-brain_stain-lectin.ome.zarr, in World");
    expect(first.lines[0]).toMatch(/^sub-000_sample.*…$/);
    expect(layout.boxes.find((b) => b.key === "l:a0")!.label).toBe("link sub-000_sample-brain_stain-lectin.ome.zarr to MNI: moved 12.1 mm, turned 12.0°, scaled 0.95");
    expect(fit(shortName("sub-000_brain.ome.zarr", 20), 20)).toBe("sub-000_brain");
    expect(shortName("short.ome.zarr", 20)).toBe("short.ome.zarr");
    expect(layout.boxes.find((b) => b.key === "s:mni")!.label).toBe("space MNI, shown, 7 images");
    expect(layout.boxes.find((b) => b.member?.startsWith("sub-009"))!.label).toContain("joined to nothing");
    expect(fit("translation", 6)).toBe("trans…");
    expect(fit("affine", 6)).toBe("affine");
  });

  it("moves the keyboard's focus along rows, between rows, and to either end", () => {
    const { boxes } = layoutGraph(synthetic(10));
    // 0 and 1: the first image and its link; 2 and 3 the next row's; then World's box.
    expect(boxes.slice(0, 5).map((b) => b.kind)).toEqual(["member", "link", "member", "link", "system"]);
    expect(nextBox(boxes, 0, "ArrowDown")).toBe(2);
    expect(nextBox(boxes, 0, "ArrowRight")).toBe(1);
    expect(nextBox(boxes, 1, "ArrowDown")).toBe(3);
    expect(nextBox(boxes, 3, "ArrowUp")).toBe(1);
    expect(nextBox(boxes, 3, "ArrowDown")).toBe(4);
    expect(nextBox(boxes, 0, "ArrowUp")).toBeUndefined();
    expect(nextBox(boxes, 0, "ArrowLeft")).toBeUndefined();
    expect(nextBox(boxes, 3, "End")).toBe(boxes.length - 1);
    expect(nextBox(boxes, 5, "Home")).toBe(0);
    expect(nextBox(boxes, boxes.length - 1, "ArrowRight")).toBeUndefined();
    expect(nextBox(boxes, 0, "a")).toBeUndefined();
  });
});
