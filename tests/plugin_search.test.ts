import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  // Neuroglancer's modules, which some manifests reach, read WebGL's constants as they load.
  const constants = new Proxy(function () {}, { get: (t, k) => (typeof k === "string" && /^[A-Z][A-Z0-9_]*$/.test(k) ? 0x1000 : Reflect.get(t, k)) });
  Object.assign(globalThis, { WebGL2RenderingContext: constants, WebGLRenderingContext: constants });
});

import { CATALOGUE } from "../plugins/index.js";
import { findTools } from "../src/platform/plugin_search.js";

const found = (query: string, off = CATALOGUE) => findTools(off, query).map((e) => e.manifest.name);

describe("findTools", () => {
  it("finds a tool by what it does, by its name, and by a command of its", () => {
    expect(found("measure")).toContain("Annotations");
    expect(found("annot")[0]).toBe("Annotations");
    expect(found("statistics csv")).toContain("Annotations");
    expect(found("paint labels")).toContain("Segmentation");
    expect(found("glyphs")).toEqual(["Orientations"]);
  });
  it("answers only what is typed: nothing for an empty box, a letter, or words no tool has", () => {
    expect(found("")).toEqual([]);
    expect(found("  ")).toEqual([]);
    expect(found("m")).toEqual([]);
    expect(found("measure zebra")).toEqual([]);
  });
  it("looks only among the tools it is given, which are those that are off", () => {
    expect(found("measure", CATALOGUE.filter((e) => e.manifest.name !== "Annotations"))).not.toContain("Annotations");
  });
});
