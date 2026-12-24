import { describe, expect, it } from "vitest";
import type { ViewPanelInfo } from "@ngplatform/sdk";
import { serviceUrl, Tokens } from "../client.js";
import { under } from "../overlay.js";
import { readSaved } from "../session.js";
import { Skeleton } from "../skeleton.js";
import { lengthText, spaceOf } from "../space.js";
import { labelOf } from "@ngplatform/sdk/selected_value";
import { skeletonData, storage } from "./fixtures.js";

/** 1 - 2 - 3 - 5, with 4 on 2. */
const tree = () => new Skeleton(skeletonData("1", [[1, 0, 0, 0, 0], [2, 1, 100, 0, 0], [3, 2, 200, 0, 0], [4, 2, 100, 100, 0], [5, 3, 300, 0, 0]]));

describe("a skeleton in the page", () => {
  it("finds its way about", () => {
    const s = tree();
    expect(s.root).toBe(1);
    expect(s.length()).toBe(400);
    expect(s.pathToRoot(5)).toEqual([5, 3, 2, 1]);
    expect(s.nextBranch(1, true)).toBe(2);
    expect(s.nextBranch(2, true)).toBe(5);
    expect(s.nextBranch(5, false)).toBe(2);
    expect(s.nextBranch(2, false)).toBe(1);
    expect(s.nextBranch(5, true)).toBe(5);
    expect(s.nearest([190, 5, 0])?.id).toBe(3);
    expect(s.nearestLink([150, 5, 0])).toEqual({ child: 3, parent: 2 });
    expect(s.shown(2, [300, 0, 0]).map((n) => n.id)).toEqual([5, 3]);
  });

  it("lists the ends nobody has marked, the root's too", () => {
    const s = tree();
    expect(s.openEnds().sort()).toEqual([1, 4, 5]);
    expect(s.apply({ do: "tag", id: 5, label: "ends", on: true }, { op: 1 })).toBe(true);
    expect(s.openEnds().sort()).toEqual([1, 4]);
    expect(s.nextOpenEnd(1)).toBe(4);
    expect(s.apply({ do: "tag", id: 5, label: "ends", on: false }, { op: 2 })).toBe(true);
    expect(s.openEnds()).toContain(5);
  });

  it("changes as the service says", () => {
    const s = tree();
    expect(s.apply({ do: "create", xyz: [400, 0, 0], parent: 5, radius: 7 }, { op: 1, node: 6 })).toBe(true);
    expect(s.apply({ do: "insert", xyz: [150, 0, 0], parent: 2, children: [3] }, { op: 2, node: 7 })).toBe(true);
    expect(s.pathToRoot(6)).toEqual([6, 5, 3, 7, 2, 1]);
    expect(s.apply({ do: "delete", id: 2 }, { op: 3, parent: 1 })).toBe(true);
    expect(s.pathToRoot(4)).toEqual([4, 1]);
    expect(s.pathToRoot(6)).toEqual([6, 5, 3, 7, 1]);
    expect(s.apply({ do: "move", id: 4, xyz: [1, 2, 3] }, { op: 4 })).toBe(true);
    expect(s.nodes.get(4)!.xyz).toEqual([1, 2, 3]);
  });

  it("does not guess: an edit in between, a join or the root's removal is read again", () => {
    expect(tree().apply({ do: "move", id: 4, xyz: [1, 2, 3] }, { op: 2 })).toBe(false);
    expect(tree().apply({ do: "join", child: 9, parent: 5 }, { op: 1, skeleton: "1" })).toBe(false);
    expect(tree().apply({ do: "delete", id: 1 }, { op: 1 })).toBe(false);
  });
});

describe("places", () => {
  it("go between voxels and nanometres, whatever the order of the axes", () => {
    const s = spaceOf({ t: [1, "s"], z: [40e-9, "m"], y: [8, "nm"], x: [0.008, "um"] })!;
    expect(s.toNm([7, 10, 100, 200]).map(Math.round)).toEqual([1600, 800, 400]);
    expect(s.toGlobal([1600, 800, 400], [7, 0, 0, 0]).map(Math.round)).toEqual([7, 10, 100, 200]);
  });

  it("are not made up for a space without lengths", () => {
    expect(spaceOf(undefined)).toBeUndefined();
    expect(spaceOf({ x: [1, ""], y: [1, ""], z: [1, ""] })).toBeUndefined();
    expect(spaceOf({ x: [1, "m"], y: [1, "m"] })).toBeUndefined();
  });

  it("are written in the unit that suits", () => {
    expect([12.4, 1530, 25_000, 3.2e6].map(lengthText)).toEqual(["12 nm", "1.53 µm", "25.0 µm", "3.20 mm"]);
  });

  it("are found under a click in the view it was made in only", () => {
    const panel = (z: number, kind = "2d") => ({ kind, element: { clientWidth: 500, clientHeight: 500 }, project: ([x, y, at]: number[]) => ({ x, y, depth: at - z }) }) as unknown as ViewPanelInfo;
    const places = [{ id: 1, at: [100, 100, 5] }, { id: 2, at: [106, 100, 5] }, { id: 3, at: [100, 100, 90] }];
    expect(under([panel(5)], "2d", [104, 100, 5], places)).toBe(2);
    expect(under([panel(5)], "2d", [130, 100, 5], places)).toBeUndefined();
    // Another section's view, which the click was not in.
    expect(under([panel(50)], "2d", [104, 100, 5], places)).toBeUndefined();
    expect(under([panel(5)], "3d", [104, 100, 5], places)).toBeUndefined();
  });
});

describe("addresses, tokens and links", () => {
  it("reads an address however it was typed", () => {
    expect(serviceUrl("localhost:8767")).toBe("http://localhost:8767");
    expect(serviceUrl(" http://localhost:8767/v1/trial ")).toBe("http://localhost:8767");
    expect(serviceUrl("proofread.example.org/lab/")).toBe("https://proofread.example.org/lab");
    expect(serviceUrl("")).toBeUndefined();
    expect(serviceUrl("http://")).toBeUndefined();
  });

  it("keeps a token where Neuroglancer looks for it", () => {
    const s = storage();
    const tokens = new Tokens(s);
    tokens.set("https://a.org", "secret");
    expect(JSON.parse(s.getItem("auth_token_v2_https://a.org/login")!)).toMatchObject({ tokenType: "Bearer", accessToken: "secret" });
    expect(tokens.get("https://a.org")).toBe("secret");
    tokens.set("https://a.org", "");
    expect(tokens.get("https://a.org")).toBeUndefined();
  });

  it("takes only what it knows from a link", () => {
    expect(readSaved({ place: { url: "https://a.org" }, project: "p" })).toEqual({ place: { url: "https://a.org" }, project: "p" });
    expect(readSaved({ place: { host: "lab" } })).toEqual({ place: { host: "lab" } });
    expect(readSaved({ place: { url: "javascript:alert(1)" }, project: "p" })).toEqual({});
    expect(readSaved(undefined)).toEqual({});
  });

  it("reads the object under the mouse as an exact number", () => {
    expect(labelOf({ value: 720575940000000001n.toString() })).toBe(720575940000000001n);
    expect(labelOf({ value: { key: "12", value: "34" } })).toBe(34n);
    expect(labelOf({ value: null })).toBeUndefined();
    expect(labelOf(undefined)).toBeUndefined();
  });
});
