/**
 * The tools, as WebKnossos's tool bar has them: Move (the views as
 * Neuroglancer moves them), and the tools that draw with the left button.
 * Pure: which tools there are, their keys, cycling through them, the
 * brush's size steps; and the three jobs a person comes with, each with the
 * tools it needs.
 */

export type Tool = "move" | "brush" | "erase" | "lasso" | "fill" | "cut" | "pick" | "quick" | "ai";

export interface ToolInfo {
  id: Tool;
  /** Drawing by hand (and threshold selection), or segmenting with a model. */
  group: "draw" | "ai";
  title: string;
  /** The key that picks it (while a label volume is edited). */
  key: string;
  hint: string;
}

export const TOOLS: ToolInfo[] = [
  { id: "move", group: "draw", title: "Move", key: "M", hint: "Move the views: the left button drags, the wheel steps through sections, as Neuroglancer does" },
  { id: "brush", group: "draw", title: "Brush", key: "B", hint: "Paint the active segment; Alt+wheel or [ and ] change the size" },
  { id: "erase", group: "draw", title: "Erase", key: "E", hint: "Paint 0; Alt+wheel or [ and ] change the size" },
  { id: "lasso", group: "draw", title: "Lasso", key: "L", hint: "Draw a closed outline in a 2-D view: inside it is painted with the active segment (or erased), in that section" },
  { id: "fill", group: "draw", title: "Fill", key: "F", hint: "Fill the region clicked with the active segment, in its section (2-D) or a box round it (3-D)" },
  { id: "cut", group: "draw", title: "Cut", key: "X", hint: "Drag across the active segment in any view, 3-D too: it is cut in two there, all the way through; or draw round a part to cut it out. Hold Space to turn the view" },
  { id: "pick", group: "draw", title: "Pick segment", key: "I", hint: "The segment clicked becomes the active one" },
  { id: "quick", group: "draw", title: "Quick select", key: "Q", hint: "Drag a box round a structure in a 2-D view, or click it: by threshold" },
  { id: "ai", group: "ai", title: "AI segment", key: "A", hint: "Segment with a model: a box or clicks in a 2-D view; a section, a section tracked through the volume, or 3-D at once" },
];

/** What a person comes to do: the panel asks, and the tool bar shows that job's tools only. */
export type Job = "organ" | "structure" | "paint";

export const JOBS: { id: Job; title: string; short: string; hint: string }[] = [
  { id: "organ", title: "Find the whole organ", short: "Whole organ", hint: "A mask of everything that is not background, made for you to check" },
  { id: "structure", title: "Pick out a structure", short: "Structure", hint: "Click it or drag a box round it; its outline is found for you" },
  { id: "paint", title: "Paint by hand", short: "Paint", hint: "Brush, eraser, lasso and fill" },
];

/** The tools of painting by hand (Move first). */
export const PAINT_TOOLS = TOOLS.filter((t) => t.group === "draw" && t.id !== "quick");

/**
 * The ways to pick out a structure, by their method's id, in the words of
 * what each does; a method another plugin adds goes by its own title.  `only`:
 * what the model's authors limit its use to, said beside its name.
 */
export const WAYS: Record<string, { short: string; hint: string; only?: string }> = {
  medsam2: { short: "Section by section", only: "Research and education only", hint: "Drag a box round it in one section, then press Follow to carry it through the sections each way." },
  sammed3d: { short: "In 3-D at once", hint: "Drag a box round it on a section through its middle, or click there: all of it is found at once, in a 19 cm cube. Click again to add, Shift+click to take away." },
  mobilesam: { short: "One section", hint: "Drag a box round it, or click it: its outline in that section. Click again to add, Shift+click to take away." },
  edge: { short: "To its edge", hint: "Click it: it is grown in 3-D to where the brightness steps, up to 80 voxels each way. Click again to add, Shift+click to cut a part off. For what stands out clearly, such as ventricles or vessels; no model is needed." },
  threshold: { short: "By brightness", hint: "Drag a box round it, or click it: what is about as bright is taken. No model is needed." },
};

/** A way's name in the list to choose from, with what its use is limited to. */
export function wayName(way: { id: string; title: string }): string {
  const known = WAYS[way.id];
  return known === undefined ? way.title : known.only ? `${known.short} (${known.only.toLowerCase()})` : known.short;
}

/** The edges the organ's mask can have. */
export const EDGES: { keep: "tight" | "tissue" | "extra"; label: string; title: string }[] = [
  { keep: "tight", label: "Tighter", title: "Close to the organ: it can cut faint tissue" },
  { keep: "tissue", label: "Keep tissue", title: "Loosened so that tissue is not cut, with a margin of about 1 mm" },
  { keep: "extra", label: "Wider", title: "As Keep tissue, with a margin of about 3 mm" },
];

/** The job a tool belongs to; Move belongs to whichever is under way, and what marks sections to the organ's mask while there is one. */
export function jobOf(tool: Tool, now: Job, organ: boolean): Job {
  if (tool === "move") return now;
  return selects(tool) ? (organ ? "organ" : "structure") : "paint";
}

/** Whether a tool proposes a mask from a box or clicks (quick select, or a model's). */
export const selects = (tool: Tool): boolean => tool === "quick" || tool === "ai";

/** Whether a tool takes the left button in the views. */
export const draws = (tool: Tool): boolean => tool !== "move";

/** Whether a tool has a brush (a size, an outline in the views). */
export const brushes = (tool: Tool): boolean => tool === "brush" || tool === "erase";

/** The tool `step` places after (or, negative, before) this one, round the bar (W and Shift+W). */
export function cycle(tool: Tool, step: number): Tool {
  const i = TOOLS.findIndex((t) => t.id === tool);
  const n = TOOLS.length;
  return TOOLS[(((i + step) % n) + n) % n].id;
}

/** Smallest and largest brush radius, in its unit. */
export const MIN_RADIUS = 0.01;
export const MAX_RADIUS = 1000;

/**
 * The brush's radius after `notches` steps of the wheel (or [ and ]): each a
 * quarter larger or smaller, kept to three significant figures; in voxels,
 * whole voxels from 1 up, always moving by at least one.
 */
export function stepRadius(radius: number, notches: number, unit: "mm" | "µm" | "voxels"): number {
  if (notches === 0) return radius;
  if (unit === "voxels") {
    let r = radius;
    for (let i = 0; i < Math.abs(notches); ++i) r = notches > 0 ? Math.max(r + 1, Math.round(r * 1.25)) : Math.min(r - 1, Math.round(r * 0.8));
    return Math.max(1, Math.min(MAX_RADIUS, r));
  }
  const r = radius * 1.25 ** notches;
  return Math.max(MIN_RADIUS, Math.min(MAX_RADIUS, Number(r.toPrecision(3))));
}
