import { expect, it } from "vitest";
import { stepAt } from "../src/core/steps.js";

it("names the voxel the pointer is in, by its middle or by its corner", () => {
  expect([73.4, 73.6, 74.4, 74.6].map((v) => stepAt(v, -0.5))).toEqual([73, 74, 74, 75]);
  expect([-0.4, 0.4].map((v) => stepAt(v, -0.5))).toEqual([0, 0]);
  expect([74, 74.9, 75].map((v) => stepAt(v, 0))).toEqual([74, 74, 75]);
  expect(stepAt(3.7, -Infinity)).toBe(3);
});
