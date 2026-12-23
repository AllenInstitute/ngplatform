/** The lines at the head of a vectors layer's card: what it holds, the values, the level drawn, what shows; only what the layer gives. */
import { describe, expect, it } from "vitest";
import { binCounts, figure, levelDrawn, nounsOf, type VectorFacts, valuesHeld, whatItIs, whatShows } from "../src/engine/inspector/vector_facts.js";

const tracts: VectorFacts = {
  nouns: nounsOf("streamline", "tracts.zarrvectors", false),
  objects: 3900,
  objectPerPoint: false,
  pointValues: ["FA"],
  objectValues: ["bundle", "length"],
  levels: [{ index: 0, points: 273000 }, { index: 1, points: 68250 }, { index: 2, points: 1000 }],
  drawn: { sections: [0], view3d: [1] },
};

describe("what a layer of vectors is", () => {
  it("counts its objects and points, and names its values", () => {
    expect(whatItIs(tracts)).toBe("3,900 streamlines, 273,000 points");
    expect(valuesHeld(tracts)).toBe("FA at each point; bundle and length of each streamline");
    expect(valuesHeld({ ...tracts, pointValues: ["a", "b", "c", "d", "e"], objectValues: [] })).toBe("a, b, c and 2 more at each point");
  });

  it("leaves out what the store does not say", () => {
    expect(whatItIs({ ...tracts, objects: undefined, levels: [{ index: 0 }] })).toBe("Streamlines");
    expect(valuesHeld({ ...tracts, pointValues: [], objectValues: [] })).toBeUndefined();
    expect(levelDrawn({ ...tracts, drawn: { sections: [], view3d: [] } })).toBeUndefined();
    expect(levelDrawn({ ...tracts, levels: [{ index: 0 }, { index: 1 }], drawn: { sections: [], view3d: [1] } })).toBe("Drawing level 1, of 2 levels. Zoom in for more");
  });

  it("calls things what they are", () => {
    expect(nounsOf("skeleton", "http://x/cell.swc", false).many).toBe("neurons");
    expect(nounsOf("skeleton", "http://x/cells.zarrvectors", false).many).toBe("skeletons");
    const points = nounsOf("point_cloud", "", true);
    expect(whatItIs({ ...tracts, nouns: points, objects: 25, objectPerPoint: true, levels: [{ index: 0, points: 25 }] })).toBe("25 points");
    expect(whatItIs({ ...tracts, nouns: nounsOf("mesh", "", false), objects: 1, levels: [{ index: 0, points: 8 }] })).toBe("1 mesh, 8 points");
  });

  it("says the level drawn in each view", () => {
    expect(levelDrawn(tracts)).toBe("Drawing level 0 (the finest) in the sections and level 1 (25% of the points) in 3-D, of 3 levels. Zoom in for more");
    expect(levelDrawn({ ...tracts, drawn: { sections: [0], view3d: [0] } })).toBe("Drawing level 0 (the finest), of 3 levels");
    expect(levelDrawn({ ...tracts, drawn: { sections: [2], view3d: [] } })).toMatch(/level 2 \(under 1% of the points\)/);
    expect(levelDrawn({ ...tracts, levels: tracts.levels.slice(0, 1), drawn: { sections: [0], view3d: [] } })).toBe("Drawn at full detail");
  });

  it("says which show", () => {
    expect(whatShows(tracts.nouns, 3900, 0, true)).toBe("All 3,900 streamlines");
    expect(whatShows(tracts.nouns, 3900, 12, true)).toBe("12 of 3,900 streamlines picked");
    expect(whatShows(tracts.nouns, 3900, 0, false)).toBe("None: no streamline is picked");
    expect(whatShows(tracts.nouns, undefined, 1, true)).toBe("1 streamline picked");
  });

  it("writes values short and counts them in bins, both ends in", () => {
    expect([figure(0.123456), figure(3900), figure(Number.NaN)]).toEqual(["0.1235", "3900", "–"]);
    expect(binCounts([0, 0.1, 0.5, 1, 2, Number.NaN], 0, 1, 2)).toEqual([2, 2]);
  });
});
