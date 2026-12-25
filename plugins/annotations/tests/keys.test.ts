import { describe, expect, it } from "vitest";
import { KeybindingTable } from "../../../src/core/keybindings.js";
import { EDITING, SEGMENTATION_MANIFEST } from "../../segmentation/manifest.js";
import { ANNOTATIONS_MANIFEST, SHOWN } from "../manifest.js";

describe("the tools' keys", () => {
  const manifests = [ANNOTATIONS_MANIFEST, SEGMENTATION_MANIFEST];
  // Whichever of the two plugins was switched on last.
  for (const order of [manifests, [...manifests].reverse()])
    it(`draw while the panel is in sight, and leave Segmentation's to it while it paints (${order[1].name} last)`, () => {
      const table = new KeybindingTable();
      for (const m of order) for (const b of m.contributes?.keybindings ?? []) table.add({ ...b, owner: m.id });
      const at = (key: string, context: Record<string, unknown>) => table.resolve(key, context as never, false)?.command;
      for (const key of ["p", "l", "y", "g", "b", "o", "t"]) {
        expect(at(key, {}), key).toBeUndefined();
        expect(at(key, { [SHOWN]: true }), key).toBe("annotations.tool");
        expect(at(key, { [SHOWN]: true, [EDITING]: true }), key).toBe(key === "l" || key === "b" ? "segmentation.tool" : "annotations.tool");
      }
    });
});
