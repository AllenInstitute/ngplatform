/** A choice of one shown as small pictures with their names: a look, a cut, a light. Arrow keys move between them, Enter or Space chooses. */
import { el, roving } from "@ngplatform/sdk/dom";

export interface Tile {
  id: string;
  name: string;
  /** More about it, shown as the button's title. */
  about?: string;
}

export interface Tiles {
  readonly element: HTMLElement;
  /** Shows these tiles (those kept keep their pictures), the ones in `on` pressed. */
  set(tiles: readonly Tile[], on: readonly string[]): void;
  /** The tiles shown (none while the card they are in is folded), with their canvases. */
  shown(): { id: string; canvas: HTMLCanvasElement }[];
  /** With pictures, or (nothing to draw them from) as names alone. */
  pictured(on: boolean): void;
  dispose(): void;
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
