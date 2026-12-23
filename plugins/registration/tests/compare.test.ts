import { describe, expect, it } from "vitest";
import { compared, modeOf, SPLIT, SQUARE, uncompared } from "../compare.js";

const OWN = '#uicontrol invlerp normalized(range=[0, 4000])\n#uicontrol vec3 tint color(default="white")\nfloat domain() { return 1.0; }\nvoid main() {\n  emitRGB(tint * normalized());\n}\n';

describe("comparing two images in the views", () => {
  it("goes round a layer's shader, and gives it back exactly", () => {
    for (const mode of ["wipe", "checker"] as const) {
      const shader = compared(OWN, mode, true)!;
      expect(modeOf(shader)).toBe(mode);
      expect(shader).toContain(`#uicontrol float ${mode === "wipe" ? SPLIT : SQUARE} slider(`);
      expect(shader).toContain("void comparedMain() {");
      // One entry point for each of the two cases (volume rendering, sections).
      expect(shader.match(/void main\(\)/g)).toHaveLength(2);
      expect(uncompared(shader)).toBe(OWN);
    }
  });

  it("keeps the moving image left of the line, whichever is drawn on top", () => {
    expect(compared(OWN, "wipe", true)).toContain("if (movingHere) comparedMain();");
    expect(compared(OWN, "wipe", false)).toContain("if (!movingHere) comparedMain();");
  });

  it("keeps an edit made meanwhile, and a layer without a shader gets none back", () => {
    const shader = compared(OWN, "checker", true)!.replace("tint * normalized()", "tint");
    expect(uncompared(shader)).toBe(OWN.replace("tint * normalized()", "tint"));
    const plain = compared(undefined, "wipe", true)!;
    expect(uncompared(plain)).toBeNull();
    expect(uncompared(plain.replace("emitGrayscale(normalized())", "emitGrayscale(1.0)"))).toContain("void main() {\n  emitGrayscale(1.0)");
  });

  it("leaves alone what it cannot divide, and what is not compared", () => {
    expect(compared("void notMain() {}", "wipe", true)).toBeUndefined();
    expect(compared(compared(OWN, "wipe", true), "checker", true)).toBeUndefined();
    expect(modeOf(OWN)).toBeUndefined();
    expect(modeOf(undefined)).toBeUndefined();
    expect(uncompared(OWN)).toBe(OWN);
    expect(uncompared(undefined)).toBeNull();
  });
});
