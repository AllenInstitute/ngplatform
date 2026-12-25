/** A layer drawn only right of a line in the sections (src/engine/wipe.ts): what is clipped, when, and that nothing is left behind. */
import { describe, expect, it } from "vitest";
import { Wipes, type WipeTarget } from "../src/engine/wipe.js";

class Layer {
  readonly calls: string[] = [];
  redraws = 0;
  readonly redrawNeeded = { dispatch: () => void this.redraws++ };
  readonly gl = {
    SCISSOR_TEST: 1,
    enable: () => this.calls.push("on"),
    disable: () => this.calls.push("off"),
    scissor: (...box: number[]) => this.calls.push(box.join(",")),
  } as unknown as WebGL2RenderingContext;
  draw(): void {
    this.calls.push("draw");
  }
}
const section = { sliceView: {}, projectionParameters: { width: 200, height: 100 } };

describe("a layer wiped", () => {
  it("is drawn from the line to the right in each section, and not clipped in the 3-D view's own drawing", () => {
    const layer = new Layer();
    const wipes = new Wipes((name) => (name === "a" ? [layer as unknown as WipeTarget] : []));
    wipes.set("a", 0.25);
    expect(layer.redraws).toBe(1);
    (layer as unknown as WipeTarget).draw(section);
    expect(layer.calls.splice(0)).toEqual(["on", "50,0,150,100", "draw", "off"]);
    // The line moved: the same wrapping, the new place.
    wipes.set("a", 2);
    (layer as unknown as WipeTarget).draw(section);
    expect(layer.calls.splice(0)).toEqual(["on", "200,0,0,100", "draw", "off"]);
    (layer as unknown as WipeTarget).draw({ projectionParameters: section.projectionParameters });
    expect(layer.calls.splice(0)).toEqual(["draw"]);
    // Whole again: the class's own draw.
    wipes.set("a", undefined);
    expect(Object.hasOwn(layer, "draw")).toBe(false);
    expect(wipes.any).toBe(false);
    expect(layer.redraws).toBe(3);
  });

  it("is drawn nowhere, the 3-D view too, while it is hidden", () => {
    const layer = new Layer();
    const wipes = new Wipes(() => [layer as unknown as WipeTarget]);
    wipes.set("a", "hidden");
    (layer as unknown as WipeTarget).draw(section);
    (layer as unknown as WipeTarget).draw({ projectionParameters: section.projectionParameters });
    expect(layer.calls).toEqual([]);
    wipes.set("a", undefined);
    layer.draw();
    expect(layer.calls).toEqual(["draw"]);
  });

  it("is drawn whole in the sections looked at along a direction, and in no other section", () => {
    const layer = new Layer();
    const wipes = new Wipes(() => [layer as unknown as WipeTarget]);
    wipes.set("a", { along: [0, 0, 1] });
    const looking = (...normal: number[]) => ({ sliceView: {}, projectionParameters: { ...section.projectionParameters, viewportNormalInCanonicalCoordinates: normal } });
    const drawn = (context: unknown) => {
      (layer as unknown as WipeTarget).draw(context as never);
      return layer.calls.splice(0).filter((c) => c === "draw").length;
    };
    expect(drawn(looking(0, 0, 1))).toBe(1);
    // From behind is the same section.
    expect(drawn(looking(0, 0, -1))).toBe(1);
    expect(drawn(looking(1, 0, 0))).toBe(0);
    expect(drawn(looking(0, 1, 0))).toBe(0);
    wipes.set("a", undefined);
    expect(Object.hasOwn(layer, "draw")).toBe(false);
  });

  it("stays wiped when it is made afresh, and the old one is let go", () => {
    const [old, fresh] = [new Layer(), new Layer()];
    let now = old;
    const wipes = new Wipes(() => [now as unknown as WipeTarget]);
    wipes.set("a", 0.5);
    now = fresh;
    wipes.apply();
    expect(Object.hasOwn(old, "draw")).toBe(false);
    (fresh as unknown as WipeTarget).draw(section);
    expect(fresh.calls).toEqual(["on", "100,0,100,100", "draw", "off"]);
  });

  it("stops clipping when a draw fails", () => {
    const layer = new Layer();
    layer.draw = () => {
      throw new Error("lost");
    };
    const wipes = new Wipes(() => [layer as unknown as WipeTarget]);
    wipes.set("a", 0.5);
    expect(() => (layer as unknown as WipeTarget).draw(section)).toThrow("lost");
    expect(layer.calls.at(-1)).toBe("off");
  });
});
