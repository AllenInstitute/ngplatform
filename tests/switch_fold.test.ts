// @vitest-environment dom
/**
 * The 3-D view's switches folded (src/engine/switch_fold.ts): two plugins'
 * switches or more go into one View menu before Sections, a lone one only
 * below 560 px; the 3-D-only layout has a group of the menu alone.
 */
import { describe, expect, it } from "vitest";
import { FOLD_BELOW, folds, ownGroup, syncGroup } from "../src/engine/switch_fold.js";

/** Neuroglancer's group as it makes it: a label per plugin's switch, Sections last. */
function group(labels: string[]): HTMLElement {
  const g = document.createElement("div");
  g.className = "perspective-panel-show-slice-views";
  for (const text of [...labels, "Sections"]) {
    const label = document.createElement("label");
    label.className = "perspective-panel-toggle";
    label.append(text, Object.assign(document.createElement("input"), { type: "checkbox" }));
    g.append(label);
  }
  document.body.append(g);
  return g;
}

describe("folding the 3-D view's switches", () => {
  it("folds two switches or more, one below 560 px, never Sections alone", () => {
    expect(FOLD_BELOW).toBe(560);
    expect(folds(559, 1)).toBe(true);
    expect(folds(560, 1)).toBe(false);
    expect(folds(1400, 2)).toBe(true);
    expect(folds(300, 0)).toBe(false);
    expect(folds(0, 3)).toBe(false);
  });

  it("puts one View button first, marks the group, and its menu sets the switches", () => {
    const values: Record<string, boolean> = { Cube: true, Labels: false };
    const switches = () => Object.keys(values).map((label) => ({ label, get: () => values[label], set: (on: boolean) => void (values[label] = on) }));
    const g = group(["Cube"]);
    syncGroup(g, 900, switches);
    const button = g.firstElementChild as HTMLButtonElement;
    expect(button.className).toBe("view-switches-more");
    expect(g.hasAttribute("data-folded")).toBe(false);
    syncGroup(g, 400, switches);
    syncGroup(g, 400, switches);
    expect(g.querySelectorAll("button.view-switches-more")).toHaveLength(1);
    expect(g.hasAttribute("data-folded")).toBe(true);

    button.click();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    const boxes = Array.from(g.querySelectorAll<HTMLInputElement>(".view-switches-menu input"));
    expect(Array.from(g.querySelectorAll(".view-switches-menu label"), (l) => l.textContent)).toEqual(["Cube", "Labels"]);
    expect(boxes.map((b) => b.checked)).toEqual([true, false]);
    boxes[1].click();
    expect(values.Labels).toBe(true);
    // Escape closes it; so does widening the panel.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(g.querySelector(".view-switches-menu")).toBeNull();
    button.click();
    syncGroup(g, 800, switches);
    expect(g.querySelector(".view-switches-menu")).toBeNull();
    expect(g.hasAttribute("data-folded")).toBe(false);

    // Neuroglancer fills the group anew: the button goes back in.
    g.replaceChildren(...group(["Cube"]).childNodes);
    syncGroup(g, 400, switches);
    expect(g.firstElementChild!.className).toBe("view-switches-more");
  });
  it("gives a 3-D view without Sections the menu alone, while there are switches", () => {
    const panel = document.createElement("div");
    const count = () => panel.querySelectorAll("div.perspective-panel-show-slice-views").length;
    // Neuroglancer hides its panels' controls: none either.
    ownGroup(panel, true);
    expect(count()).toBe(0);
    panel.innerHTML = `<div class="neuroglancer-data-panel-layout-controls"></div>`;
    ownGroup(panel, true);
    ownGroup(panel, true);
    expect(count()).toBe(1);
    const own = panel.lastElementChild as HTMLElement;
    syncGroup(own, 1400, () => [{ label: "Render", get: () => true, set: () => {} }]);
    expect(own.hasAttribute("data-folded")).toBe(true);
    ownGroup(panel, false);
    expect(count()).toBe(0);
    // Neuroglancer's own is never taken away.
    panel.append(group(["Cube"]));
    ownGroup(panel, false);
    expect(count()).toBe(1);
  });
});
