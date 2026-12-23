/** A choice of one: a cut or a light as small pictures with their names, a look as its name and its colourmap. Arrow keys move between them, Enter or Space chooses. */
import { el, roving } from "@ngplatform/sdk/dom";
import type { BarStop } from "./looks.js";

export interface Tile {
  id: string;
  name: string;
  /** More about it, shown as the button's title. */
  about?: string;
  /** Its colours (in a list of bars). */
  bar?: readonly BarStop[];
}

export interface Choice {
  readonly element: HTMLElement;
  /** Shows these tiles (those kept keep their pictures), the ones in `on` pressed. */
  set(tiles: readonly Tile[], on: readonly string[]): void;
  dispose(): void;
}

export interface Tiles extends Choice {
  /** The tiles shown (none while the card they are in is folded), with their canvases. */
  shown(): { id: string; canvas: HTMLCanvasElement }[];
  /** With pictures, or (nothing to draw them from) as names alone. */
  pictured(on: boolean): void;
}

export function tiles(label: string, columns: 3 | 4, choose: (id: string) => void): Tiles {
  const element = el("div", { class: `ar-tiles${columns === 4 ? " four" : ""}`, role: "group", "aria-label": label });
  const made = new Map<string, { button: HTMLButtonElement; canvas: HTMLCanvasElement; name: HTMLElement }>();
  let order: string[] = [];
  let pressed = "";
  const buttons = () => order.map((id) => made.get(id)!.button);
  const keys = roving(element, { items: buttons, orientation: "both", tabStop: true, current: () => made.get(pressed)?.button });
  return {
    element,
    set(list, on) {
      for (const t of list) {
        let m = made.get(t.id);
        if (m === undefined) {
          const canvas = el("canvas", { class: "ar-tile-picture", "aria-hidden": "true" });
          const name = el("span", { class: "ar-tile-name" });
          const button = el("button", { class: "ar-tile", type: "button", "data-tile": t.id }, canvas, name);
          button.addEventListener("click", () => choose(t.id));
          made.set(t.id, (m = { button, canvas, name }));
        }
        if (m.name.textContent !== t.name) m.name.textContent = t.name;
        const title = t.about ? `${t.name}: ${t.about}` : t.name;
        if (m.button.title !== title) m.button.title = title;
        m.button.setAttribute("aria-pressed", String(on.includes(t.id)));
      }
      const ids = list.map((t) => t.id);
      pressed = on.find((id) => ids.includes(id)) ?? "";
      if (ids.join("\n") === order.join("\n")) return;
      order = ids;
      element.replaceChildren(...buttons());
      keys.sync();
    },
    shown: () => ((element.getClientRects?.().length ?? 0) > 0 ? order.map((id) => ({ id, canvas: made.get(id)!.canvas })) : []),
    pictured: (on) => void element.classList.toggle("plain", !on),
    dispose: () => keys.dispose(),
  };
}

/** The pixels a bar is drawn on, stretched to its width. */
const BAR_WIDTH = 512;

function drawBar(canvas: HTMLCanvasElement, stops: readonly BarStop[]): void {
  const context = canvas.getContext?.("2d");
  if (!context) return;
  context.clearRect(0, 0, BAR_WIDTH, 1);
  if (stops.length === 0) return;
  const colours = context.createLinearGradient(0, 0, BAR_WIDTH, 0);
  for (const [at, colour] of stops) colours.addColorStop(at, colour);
  context.fillStyle = colours;
  context.fillRect(0, 0, BAR_WIDTH, 1);
}

/** The same choice as rows, each a name beside its colours. */
export function bars(label: string, choose: (id: string) => void): Choice {
  const element = el("div", { class: "ar-bars", role: "group", "aria-label": label });
  const made = new Map<string, { button: HTMLButtonElement; name: HTMLElement; bar: HTMLCanvasElement; shown: string }>();
  let order: string[] = [];
  let pressed = "";
  const buttons = () => order.map((id) => made.get(id)!.button);
  const keys = roving(element, { items: buttons, orientation: "both", tabStop: true, current: () => made.get(pressed)?.button });
  return {
    element,
    set(list, on) {
      for (const t of list) {
        let m = made.get(t.id);
        if (m === undefined) {
          const name = el("span", { class: "ar-bar-name" });
          const bar = el("canvas", { class: "ar-bar", width: BAR_WIDTH, height: 1, "aria-hidden": "true" });
          const button = el("button", { class: "ar-bar-row", type: "button", "data-tile": t.id }, name, bar);
          button.addEventListener("click", () => choose(t.id));
          made.set(t.id, (m = { button, name, bar, shown: "" }));
        }
        if (m.name.textContent !== t.name) m.name.textContent = t.name;
        const colours = JSON.stringify(t.bar ?? []);
        if (m.shown !== colours) {
          m.shown = colours;
          drawBar(m.bar, t.bar ?? []);
        }
        const title = t.about ? `${t.name}: ${t.about}` : t.name;
        if (m.button.title !== title) m.button.title = title;
        m.button.setAttribute("aria-pressed", String(on.includes(t.id)));
      }
      const ids = list.map((t) => t.id);
      pressed = on.find((id) => ids.includes(id)) ?? "";
      if (ids.join("\n") === order.join("\n")) return;
      order = ids;
      element.replaceChildren(...buttons());
      keys.sync();
    },
    dispose: () => keys.dispose(),
  };
}
