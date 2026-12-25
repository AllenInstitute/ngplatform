import { expect, it } from "vitest";
import { freeLine } from "../src/ui/view_tools.js";

it("puts a caption that would cover another a line lower", () => {
  const at = (x: number, y: number) => ({ x, y, w: 80, h: 14 });
  const placed: ReturnType<typeof at>[] = [];
  for (const box of [at(10, 20), at(12, 20), at(12, 22), at(200, 20)]) placed.push({ ...box, y: freeLine(box, placed) });
  expect(placed.map((p) => p.y)).toEqual([20, 34, 48, 20]);
});
