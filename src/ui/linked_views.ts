/**
 * Scenes side by side: the dialog that puts them in one
 * (../core/linked_scenes.ts), and over each view its scene's name and how it
 * moves with the others.
 */
import { linkScenes, MOST_VIEWS } from "../core/linked_scenes.js";
import { activeScene, type Json, layersOf } from "../core/workspace.js";
import { checkbox, field, select } from "../sdk/dom.js";
import type { GroupView, ViewLink } from "../engine/engine.js";
import { h } from "./dom.js";
import { closeSheet, sheet, showSheet, toast } from "./overlays.js";
import type { Workbench } from "./workbench.js";

const LAYOUTS: [string, string][] = [
  ["xy", "x–y section"],
  ["xz", "x–z section"],
  ["yz", "y–z section"],
  ["3d", "3-D view"],
  ["xy-3d", "x–y section and 3-D view"],
  ["4panel-alt", "Three sections and 3-D view"],
];
const LINKS: [ViewLink, string][] = [
  ["linked", "Moves with the others"],
  ["relative", "Moves along, from its own place"],
  ["unlinked", "On its own"],
];

/** Asks which scenes to show side by side, and makes a new scene of them. */
export function showLinkSheet(wb: Workbench): void {
  const { store } = wb;
  const p = store.state();
  const current = activeScene(p).id;
  const scenes = p.scenes
    .map((s) => ({ id: s.id, name: s.name, views: s.views, ng: (s.id === current ? store.ng() : (s.ng ?? {})) as Json, app: s.id === current ? undefined : s.app }))
    // One made of others is not put beside them.
    .filter((s) => s.views === undefined && layersOf(s.ng).length > 0);
  if (scenes.length < 2) {
    toast("Side by side needs two scenes or more with data in them. Open the other specimen in a scene of its own (the + beside the scenes).");
    return;
  }
  const chosen = new Set(scenes.slice(0, MOST_VIEWS).map((s) => s.id));
  let layout = "xy";
  let ownPlaces = false;
  const problem = h("p", { class: "field-hint", role: "status" });
  const make = h("button", { class: "btn primary", type: "button" }, "Show side by side");
  const update = () => {
    problem.textContent = chosen.size < 2 ? "Choose two scenes or more." : chosen.size > MOST_VIEWS ? `Choose at most ${MOST_VIEWS}.` : "";
    make.disabled = problem.textContent !== "";
  };
  make.addEventListener("click", () => {
    const picked = scenes.filter((s) => chosen.has(s.id));
    try {
      const ng = linkScenes(picked, { layout, ownPlaces });
      closeSheet();
      // The first scene's layers keep their names, so what the plugins keep of them still holds.
      store.newScene({ name: picked.map((s) => s.name).join(" | "), ng, app: structuredClone(picked[0].app ?? (picked[0].id === current ? store.appState() : {})), views: picked.map((s) => s.name) });
    } catch (e) {
      problem.textContent = e instanceof Error ? e.message : String(e);
    }
  });
  update();
  showSheet(
    sheet(
      "Scenes side by side",
      [
        h("p", {}, "A new scene with a view for each, moving together. The scenes themselves stay as they are."),
        h(
          "div",
          { class: "link-scenes", role: "group", "aria-label": "Scenes" },
          ...scenes.map((s) =>
            checkbox(s.name, chosen.has(s.id), (on) => {
              if (on) chosen.add(s.id);
              else chosen.delete(s.id);
              update();
            }),
          ),
        ),
        field("Each view shows", select(LAYOUTS, layout, (v) => (layout = v))),
        checkbox("Start each at its own scene’s place", ownPlaces, (on) => (ownPlaces = on)),
        h("p", { class: "field-hint" }, "Otherwise all start at the first one’s place, which suits images already aligned."),
        problem,
      ],
      [h("button", { class: "btn", type: "button", onclick: () => closeSheet() }, "Cancel"), make],
    ),
  );
}

/** Writes each view's name and its link over it; again whenever the layout or the scene changes. */
export function labelViews(views: GroupView[], names: readonly string[] | undefined): void {
  views.forEach((view, i) => {
    // A view closed since: which name is whose is not known, so its first layer says.
    const name = names?.length === views.length ? names[i] : (view.layers[0] ?? "");
    let head = view.element.querySelector<HTMLElement>(":scope > .view-head");
    if (head === null) {
      const choose = select(LINKS, view.link, (v) => view.setLink(v as ViewLink), "How this view moves");
      head = h("div", { class: "view-head" }, h("span", { class: "view-head-name" }), choose);
      view.element.append(head);
    }
    const title = head.querySelector(".view-head-name")!;
    if (title.textContent !== name) title.textContent = name;
    const choose = head.querySelector("select")!;
    if (choose.value !== view.link) choose.value = view.link;
  });
}
