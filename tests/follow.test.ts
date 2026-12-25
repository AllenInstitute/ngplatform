/** Tools follow the layer selected in Layers (src/sdk/follow.ts). */
import { describe, expect, it, vi } from "vitest";
import { FollowSelection } from "../src/sdk/follow.js";
import { fakeSelection } from "../src/sdk/testing.js";

describe("following the selection", () => {
  const images = ["heart", "brain"];
  const setUp = (selected?: string) => {
    const { workspace, select } = fakeSelection(selected);
    const changed = vi.fn();
    const scene = { id: "one" };
    const ctx = { workspace: { ...workspace, scenes: () => [{ ...workspace.scenes()[0], id: scene.id }] } };
    return { select, changed, scene, follow: new FollowSelection(ctx, (name) => images.includes(name), changed) };
  };

  it("takes no layer until one is selected: a link's own choice stands as the scene opens", () => {
    const { follow, select, changed } = setUp("heart");
    expect(follow.layer()).toBeUndefined();
    select("brain");
    expect(follow.layer()).toBe("brain");
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("stays with its layer when one it cannot use, or nothing, is selected", () => {
    const { follow, select, changed } = setUp();
    select("brain");
    select("tracts");
    select(undefined);
    expect(follow.layer()).toBe("brain");
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("gives way to one picked in the panel, until another is selected", () => {
    const { follow, select } = setUp();
    select("brain");
    follow.chosen();
    select("brain");
    expect(follow.layer()).toBeUndefined();
    select("heart");
    expect(follow.layer()).toBe("heart");
  });

  it("starts afresh in another scene, and stops when disposed", () => {
    const { follow, select, scene, changed } = setUp();
    select("brain");
    scene.id = "two";
    select("heart");
    expect(follow.layer()).toBeUndefined();
    follow.dispose();
    select("brain");
    expect(follow.layer()).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(1);
  });
});
