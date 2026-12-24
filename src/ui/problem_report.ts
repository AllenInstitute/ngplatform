/**
 * The problem report (Settings › Developer › Save problem report…): the
 * facts a fault is found with, as a text file to attach to a bug report.
 * The text is shown before it is saved, can be changed, and is sent nowhere.
 * Loaded when it is asked for.
 *
 * Addresses are cut to their host unless asked for whole; sign-ins, tokens
 * and signed queries are taken out of both (src/core/clean_address.ts).
 * What this browser keeps is read by name (`SETTINGS`), so a new sign-in
 * kept there does not get in; of the plugins' own settings only numbers and
 * switches are shown, since a text of theirs can be anything.  The other
 * computers' names and folders are left out.
 */
import { cleanText } from "../core/clean_address.js";
import { logFileName, logText } from "../core/errors.js";
import { buildInfo } from "../platform/build_info.js";
import { LOCAL_HOST } from "../platform/hosts.js";
import type { RunnerService } from "../platform/runner.js";
import { checkbox, downloadBlob } from "../sdk/dom.js";
import { buildFacts } from "./about.js";
import { h } from "./dom.js";
import { closeSheet, sheet, showSheet, toast } from "./overlays.js";
import type { Workbench } from "./workbench.js";

/** The settings of the app shown, as this browser keeps them (after `ngplatform.`). */
const SETTINGS = ["theme", "blackViews", "panelConvention", "momentum", "computed.on", "vectorCacheMB", "tractogramDiskGB", "capture", "recordFiles"];
const PLUGIN_SETTING = "ngplatform.plugin.";

/** The most lines of the log: the last ones. */
const LOG_LINES = 200;

/** The report's parts: a heading, and its lines. */
export interface ProblemFacts {
  made: string;
  parts: [string, string[]][];
}

/** What `read` gives, or what is said when the browser refuses. */
function attempt(read: () => string): string {
  try {
    return read();
  } catch {
    return "not given by the browser";
  }
}

const GB = 2 ** 30;

/** The graphics card, as WebGL names it (a context made for it, and let go). */
function webgl(): string {
  const gl = document.createElement("canvas").getContext("webgl2");
  if (!gl) return "WebGL 2 is not available";
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  const name = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  const size = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE) as number;
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  return `${name}; 3-D textures up to ${size}`;
}

/** The graphics card, as WebGPU names it; a browser that does not answer in 2 s is not waited for. */
async function webgpu(): Promise<string> {
  type Adapter = { info?: { vendor?: string; architecture?: string; device?: string; description?: string } };
  const { gpu } = navigator as { gpu?: { requestAdapter(): Promise<Adapter | null> } };
  if (gpu === undefined) return "not available";
  const late = new Promise<"late">((done) => setTimeout(() => done("late"), 2000));
  const adapter = await Promise.race([gpu.requestAdapter().catch(() => null), late]);
  if (adapter === "late") return "no answer";
  if (adapter === null) return "no adapter";
  const { vendor, architecture, device, description } = adapter.info ?? {};
  return [vendor, architecture, device, description].filter(Boolean).join(", ") || "available, not named";
}

/** The memory the browser says: this computer's (rounded, and capped, by the browser), and what the page uses. */
function memory(): string {
  const { deviceMemory } = navigator as { deviceMemory?: number };
  const { memory: heap } = performance as { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } };
  const said = [
    deviceMemory === undefined ? "" : `${deviceMemory} GB or more`,
    heap === undefined ? "" : `the page uses ${(heap.usedJSHeapSize / GB).toFixed(2)} of ${(heap.jsHeapSizeLimit / GB).toFixed(1)} GB`,
  ].filter(Boolean);
  return said.join("; ") || "not given by the browser";
}

/** The settings kept in this browser that are safe to show. */
function settings(): string[] {
  const lines = SETTINGS.map((name) => [name, localStorage.getItem(`ngplatform.${name}`)] as const).filter(([, value]) => value !== null);
  const plugins = Object.keys(localStorage)
    .filter((key) => key.startsWith(PLUGIN_SETTING))
    .sort()
    .map((key) => {
      const value = localStorage.getItem(key) ?? "";
      return [key.slice(PLUGIN_SETTING.length), /^(true|false|null|-?[\d.]+(e[+-]?\d+)?)$/.test(value) ? value : "set (not shown)"] as const;
    });
  return [...lines, ...plugins].map(([name, value]) => `${name}: ${value}`);
}

/** A runner's version, system and services; not its computer's name, nor its folders. */
function runnerLine(runner: RunnerService): string {
  const info = runner.info();
  const state = runner.connection();
  if (state !== "connected" || info === undefined) return state;
  const about = [`version ${info.version}`, info.platform, info.python && `Python ${info.python}`, ...(info.gpus ?? []).map((g) => g.name)].filter(Boolean).join(", ");
  const services = Object.entries(info.services ?? {}).map(([name, s]) => `${name} ${s.ready ? "ready" : `not ready${s.error ? ` (${s.error.trim().split("\n").pop()})` : ""}`}`);
  return [`${state}, ${about}`, ...services].join("; ");
}

function runners(wb: Workbench): string[] {
  const others = wb.hosts.names().filter((name) => name !== LOCAL_HOST);
  return [
    `This computer: ${wb.runner.pairing() === undefined ? "not paired" : runnerLine(wb.runner)}`,
    ...others.map((name) => {
      const runner = wb.hosts.runner(name);
      return `Another computer: ${runner === undefined ? "not paired" : runnerLine(runner)}`;
    }),
  ];
}

/** `read`'s lines, or none when they cannot be read. */
function lines(read: () => string[]): string[] {
  try {
    return read();
  } catch (e) {
    return [`could not be read: ${(e as Error).message}`];
  }
}

export async function problemFacts(wb: Workbench): Promise<ProblemFacts> {
  const { manifests, enabled } = wb.pluginSwitches;
  return {
    made: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    parts: [
      ["ngplatform", [...buildFacts(buildInfo()).map(([k, v]) => `${k}: ${v}`), `Page: ${location.origin}${location.pathname}`]],
      [
        "Browser",
        [
          `Browser: ${navigator.userAgent}`,
          `Window: ${innerWidth} × ${innerHeight}, on a screen of ${screen.width} × ${screen.height}, ${devicePixelRatio} pixels a point`,
          `WebGL: ${attempt(webgl)}`,
          `WebGPU: ${await webgpu().catch(() => "not given by the browser")}`,
          `Memory: ${attempt(memory)}`,
        ],
      ],
      ["Plugins on", manifests.filter((m) => enabled.has(m.id)).map((m) => `${m.name} ${m.version} (${m.id})`)],
      ["Settings", [...lines(() => [`layout: ${wb.engine.layout()}`]), ...lines(settings)]],
      ["Runners", lines(() => runners(wb))],
      [`Activity (the last ${LOG_LINES} lines at most)`, lines(() => logText(wb.log.entries().slice(-LOG_LINES)).trimEnd().split("\n").filter(Boolean))],
    ],
  };
}

/** The report, its addresses cut to their host or (`addresses`) whole. */
export function reportText(facts: ProblemFacts, addresses = false): string {
  const parts = facts.parts.map(([heading, rows]) => `${heading}\n${(rows.length > 0 ? rows : ["none"]).map((row) => `  ${row}\n`).join("")}`);
  const head = `ngplatform problem report\nMade: ${facts.made}\nAddresses: ${addresses ? "whole, without sign-ins" : "cut to their host"}\n`;
  return [head, ...parts.map((part) => cleanText(part, !addresses))].join("\n");
}

/** The report in a window: read, changed and saved there. */
export async function showProblemReport(wb: Workbench): Promise<void> {
  const facts = await problemFacts(wb);
  const area = h("textarea", { class: "state-input tall", spellcheck: "false", "aria-label": "The report, as it will be saved" });
  const write = (addresses: boolean) => {
    area.value = reportText(facts, addresses);
  };
  write(false);
  const whole = checkbox("Whole addresses", false, write, { info: "Off, each address is cut to its host. Sign-ins, tokens and the ends of signed addresses are left out either way." });
  const status = h("span", { class: "detected", role: "status" });
  area.addEventListener("input", () => {
    // Writing the text again would bring back what was taken out by hand.
    whole.input.disabled = true;
    status.textContent = "Changed by hand: the addresses stay as they are.";
  });
  const save = () => {
    const name = logFileName(new Date(), "problem");
    downloadBlob(new Blob([area.value], { type: "text/plain" }), name);
    closeSheet();
    toast(`Saved ${name}. Attach it to your bug report.`);
  };
  showSheet(
    sheet(
      "Problem report",
      [
        h("p", { class: "note" }, "This text is what the file will hold. Nothing is sent: you attach the file to a bug report yourself. The log can name your files and layers; take out here what you would rather not share."),
        area,
        whole,
      ],
      [status, h("button", { class: "btn", type: "button", onclick: () => closeSheet() }, "Cancel"), h("button", { class: "btn primary", type: "button", onclick: save }, "Save")],
      { wide: true },
    ),
  );
}
