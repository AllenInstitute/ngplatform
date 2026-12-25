/** The drawing tools: what each is called, its key, and what to do in the views once it is on. */
export type ShapeTool = "point" | "line" | "polyline" | "angle" | "box" | "ellipsoid";
export type Tool = ShapeTool | "label";

export interface ToolInfo {
  id: Tool;
  title: string;
  /** Its key while the panel is shown. */
  key: string;
  icon: string;
  /** What to do in the views, once it is on. */
  how: string;
}

export const TOOLS: ToolInfo[] = [
  { id: "point", title: "Point", key: "p", icon: "dot", how: "Click a place in a view." },
  { id: "line", title: "Line", key: "l", icon: "line", how: "Click its two ends in a view." },
  { id: "polyline", title: "Polyline", key: "y", icon: "polyline", how: "Click along it. Double-click or Enter ends it, Backspace takes back a click." },
  { id: "angle", title: "Angle", key: "g", icon: "angle", how: "Click along one side, then the corner, then along the other side." },
  { id: "box", title: "Box", key: "b", icon: "box", how: "Click two opposite corners. Its depth can be typed after." },
  { id: "ellipsoid", title: "Ellipsoid", key: "o", icon: "ellipse", how: "Click its middle, then a corner of the box round it. Its depth can be typed after." },
  { id: "label", title: "Label", key: "t", icon: "text", how: "Click what to name, then type its name." },
];

export const toolInfo = (tool: Tool): ToolInfo => TOOLS.find((t) => t.id === tool)!;
