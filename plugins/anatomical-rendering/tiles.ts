/** A choice of one: a cut or a light as small pictures with their names, a look as its name and its colourmap. Arrow keys move between them, Enter or Space chooses. */
import { el, roving } from "@ngplatform/sdk/dom";

export interface Tile {
  id: string;
  name: string;
  /** More about it, shown as the button's title. */
  about?: string;
  /** Its colours, a CSS background (in a list of bars). */
  bar?: string;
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

/** The same choice as rows, each a name beside its colours. */
export function bars(label: string, choose: (id: string) => void): Choice {
  const element = el("div", { class: "ar-bars", role: "group", "aria-label": label });
  const made = new Map<string, { button: HTMLButtonElement; name: HTMLElement; bar: HTMLElement; shown: string }>();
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
          const bar = el("span", { class: "ar-bar", "aria-hidden": "true" });
          const button = el("button", { class: "ar-bar-row", type: "button", "data-tile": t.id }, name, bar);
          button.addEventListener("click", () => choose(t.id));
          made.set(t.id, (m = { button, name, bar, shown: "" }));
        }
        if (m.name.textContent !== t.name) m.name.textContent = t.name;
        const colours = t.bar ?? "";
        if (m.shown !== colours) {
          m.shown = colours;
          m.bar.style.background = colours;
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
