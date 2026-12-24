// @vitest-environment dom
/**
 * The problem report (src/ui/problem_report.ts): what it says of the app,
 * the browser, the graphics, the plugins, the settings, the runners and the
 * log; what it never says; and its window, where the text shown is the text
 * saved.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSheet, sheetIsOpen } from "../src/ui/overlays.js";
import { problemFacts, reportText, showProblemReport } from "../src/ui/problem_report.js";
import type { Workbench } from "../src/ui/workbench.js";

const runner = (state: string, info?: object) => ({ pairing: () => ({ address: "http://localhost:8765", token: "5ECRET-5ECRET" }), connection: () => state, info: () => info });

const wb = {
  engine: { layout: () => "4panel" },
  pluginSwitches: { manifests: [{ id: "org.ngplatform.atlas", name: "Atlas", version: "1.0.0" }, { id: "org.ngplatform.luxar", name: "Luxar", version: "1.0.0" }], enabled: new Set(["org.ngplatform.atlas"]) },
  runner: runner("connected", { version: "0.2.0", platform: "Linux", hostname: "annas-mac", python: "3.12.4", tools: null, roots: ["/home/anna/data"], address: "http://localhost:8765", gpus: [{ name: "NVIDIA RTX 6000" }], services: { render: { ready: true, error: null, pid: 7 }, compute: { ready: false, error: "no module https://h.org/w?token=5ECRET", pid: null } } }),
  hosts: { names: () => ["This computer", "annas-cluster"], runner: (name: string) => (name === "annas-cluster" ? runner("offline") : undefined) },
  log: {
    entries: () => [
      { time: new Date(Date.UTC(2026, 11, 24, 9, 30)), level: "info", message: "Opened https://data.example.org/patients/x.zarr?sig=5ECRET." },
      { time: new Date(Date.UTC(2026, 11, 24, 9, 31)), level: "error", source: "Atlas", message: "Could not read gs+google://a-project/labels.zarr", stack: "Error: x\n    at f (https://app.org/ngplatform/assets/atlas-Ab1.js:3:14)" },
    ],
  },
} as unknown as Workbench;

/** Everything kept that opens something, or names someone. */
const PRIVATE: Record<string, string> = {
  "ngplatform.google.tokens": '{"a":"5ECRET"}',
  "ngplatform.google.clientId": "5ECRET",
  "ngplatform.aws.session": '{"secretAccessKey":"5ECRET"}',
  "ngplatform.auth.rules": '[{"account":"anna@example.org"}]',
  "ngplatform.runner": '{"token":"5ECRET"}',
  "ngplatform.hosts": '[{"name":"annas-cluster","token":"5ECRET"}]',
  "ngplatform.plugin.org.ngplatform.collections.last": "https://h.org/annas-study?token=5ECRET",
};

beforeEach(() => {
  const gl = { RENDERER: 1, MAX_3D_TEXTURE_SIZE: 2, getExtension: (n: string) => (n === "WEBGL_debug_renderer_info" ? { UNMASKED_RENDERER_WEBGL: 3 } : null), getParameter: (p: number) => ({ 1: "masked", 2: 2048, 3: "ANGLE (NVIDIA RTX 6000)" })[p] };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(gl as never);
  localStorage.clear();
  for (const [k, v] of Object.entries(PRIVATE)) localStorage.setItem(k, v);
  localStorage.setItem("ngplatform.theme", "dark");
  localStorage.setItem("ngplatform.capture", '{"scale":2}');
  localStorage.setItem("ngplatform.plugin.org.ngplatform.time-series.follow", "true");
});
afterEach(() => {
  while (sheetIsOpen()) closeSheet();
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("the text", () => {
  it("has the facts a fault is found with", async () => {
    const text = reportText(await problemFacts(wb));
    expect(text).toMatch(/^ngplatform problem report\nMade: \d{4}-\d\d-\d\dT[\d:]+Z\n/);
    for (const line of [/^ {2}Version: \d+\.\d+\.\d+/m, /^ {2}Commit: /m, /^ {2}Neuroglancer: /m, /^ {2}Browser: Mozilla/m, /^ {2}Window: \d+ × \d+, on a screen of /m, /^ {2}WebGL: /m, /^ {2}WebGPU: /m, /^ {2}Memory: /m]) expect(text).toMatch(line);
    expect(text).toContain("  WebGL: ANGLE (NVIDIA RTX 6000); 3-D textures up to 2048\n");
    expect(text).toContain("  layout: 4panel\n");
    expect(text).toContain("Atlas 1.0.0 (org.ngplatform.atlas)");
    expect(text).not.toContain("Luxar");
    expect(text).toContain("  theme: dark\n");
    expect(text).toContain('  capture: {"scale":2}\n');
    expect(text).toContain("  org.ngplatform.time-series.follow: true\n");
    expect(text).toContain("  This computer: connected, version 0.2.0, Linux, Python 3.12.4, NVIDIA RTX 6000; render ready; compute not ready (no module https://h.org/…)\n");
    expect(text).toContain("  Another computer: offline\n");
    // The log, its stacks still saying where in the app.
    expect(text).toContain("2026-12-24T09:31:00.000Z  error  Atlas  Could not read gs://…");
    expect(text).toContain("at f (https://app.org/ngplatform/assets/atlas-Ab1.js:3:14)");
  });

  it("cuts addresses to their host unless asked, and never has a sign-in, an account or a computer's name", async () => {
    const facts = await problemFacts(wb);
    const short = reportText(facts);
    expect(short).toContain("Opened https://data.example.org/….");
    const full = reportText(facts, true);
    expect(full).toContain("Opened https://data.example.org/patients/x.zarr.");
    expect(full).toContain("gs://a-project/labels.zarr");
    for (const text of [short, full]) expect(text).not.toMatch(/5ECRET|anna/);
  });

  it("is made whatever the browser refuses", async () => {
    const none = { pluginSwitches: { manifests: [], enabled: new Set() }, log: { entries: () => [] } } as unknown as Workbench;
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("refused"); });
    expect(reportText(await problemFacts(none))).toContain("Version: ");
  });
});

describe("its window", () => {
  const area = () => document.querySelector<HTMLTextAreaElement>(".sheet textarea")!;
  const full = () => document.querySelector<HTMLInputElement>(".sheet input[type=checkbox]")!;
  const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>(".sheet button")].find((b) => b.textContent?.trim() === text)!;

  it("shows the text, and saves exactly that", async () => {
    let saved: Blob | undefined;
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: (b: Blob) => ((saved = b), "blob:x"), revokeObjectURL: () => {} }));
    await showProblemReport(wb);
    expect(document.querySelector(".sheet")!.textContent).toContain("Nothing is sent");
    expect(area().value).toContain("https://data.example.org/….");
    full().click();
    expect(area().value).toContain("https://data.example.org/patients/x.zarr");
    full().click();
    expect(area().value).not.toContain("patients");
    // A line taken out by hand stays out: the box that writes the text again is off.
    area().value = area().value.replace(/^.*gs:.*$/m, "");
    area().dispatchEvent(new Event("input"));
    expect(full().disabled).toBe(true);
    const shown = area().value;
    button("Save").click();
    const text = await new Promise((done) => {
      const reader = new FileReader();
      reader.onload = () => done(reader.result);
      reader.readAsText(saved!);
    });
    expect(text).toBe(shown);
    expect(sheetIsOpen()).toBe(false);
  });
});
