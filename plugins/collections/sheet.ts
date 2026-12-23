/**
 * What the Collection panel and the Add collection sheet share: the scene's
 * images as a collection of them would hold them, with the button that makes
 * it; and the sheet itself, which also opens a collection (one found for
 * the workspace's images, by address, from a file, or the example).
 */
import { button, checkbox, el, field, region, select, statusLine } from "@ngplatform/sdk/dom";
import { UNITS } from "./collection.js";
import type { Picture } from "./pictures.js";
import { type Collections, EXAMPLE_URL, type SceneImage } from "./plugin.js";

/** An image's small picture, or its empty square. */
export function pictureOf(picture: Picture | undefined): HTMLElement {
  return el("span", { class: "cl-pic", title: picture?.problem || undefined }, picture?.src ? el("img", { src: picture.src, alt: "" }) : null);
}

export const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
export const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/**
 * The scene's images, each ticked to be in the collection, with its size
 * and where it lies; the layers left out; the collection's name and unit;
 * and the button that makes it (`run` takes the making, and does what comes
 * after).  `update` brings it up to date and says whether there is any.
 */
export function sceneSection(c: Collections, run: (work: () => Promise<boolean>) => void): { element: HTMLElement; update(): boolean } {
  const without = new Set<string>();
  const list = region(
    (images: (SceneImage & { picture?: Picture })[]) =>
      images.map((i) =>
        el(
          "div",
          { class: "cl-row" },
          pictureOf(i.picture),
          el(
            "div",
            { class: "cl-text" },
            checkbox(i.name, !without.has(i.name), (on) => {
              if (on) without.delete(i.name);
              else without.add(i.name);
              update();
            }),
            el("span", { class: "hint" }, `${i.labels ? "Labels, " : ""}${i.size || "reading its size…"}`),
            el("span", { class: "hint" }, sentence([i.moved || "where its file puts it", i.relation].filter(Boolean).join("; "))),
          ),
        ),
      ),
    { class: "cl-list" },
  );
  const left = el("p", { class: "hint" });
  const local = el("p", { class: "hint" });
  let named = false;
  const name = el("input", { class: "text-input", type: "text" });
  name.addEventListener("input", () => (named = name.value.trim() !== ""));
  let unit = "";
  const units = select([["", "As in the images"], ...Object.keys(UNITS).map((u): [string, string] => [u, u])], unit, (u) => (unit = u));
  const chosen = () => new Set(c.sceneImages().images.map((i) => i.name).filter((n) => !without.has(n)));
  const make = button("Make the collection", () => run(() => c.fromScene(name.value.trim() || name.placeholder, unit || undefined, chosen())), undefined, "btn primary");
  const element = el(
    "div",
    { class: "stack" },
    list,
    left,
    local,
    el("div", { class: "row" }, field("Name", name), field("Lengths written in", units)),
    el("div", { class: "row" }, make),
    el("p", { class: "hint" }, "It opens in a tab of its own, each image where it lies now. This scene stays as it is."),
  );
  const update = () => {
    const { images, left: out } = c.sceneImages();
    if (element.isConnected) list.update(images.map((i) => ({ ...i, picture: c.pictures.now(i.url) })));
    else list.update(images);
    left.hidden = out.length === 0;
    left.textContent = `Left out, as only OME-Zarr images can be in a collection: ${out.map((l) => (l.why === "" ? l.name : `${l.name} (${l.why})`)).join(", ")}.`;
    const here = images.filter((i) => i.local);
    local.hidden = here.length === 0;
    local.textContent = `On this computer, so a saved collection will not find ${here.length === 1 ? "it" : "them"} again: ${here.map((i) => i.name).join(", ")}.`;
    name.placeholder = `${c.activeScene()?.name ?? "Scene"} collection`;
    if (!named) name.value = name.placeholder;
    const n = images.filter((i) => !without.has(i.name)).length;
    make.disabled = n === 0;
    make.textContent = n === images.length ? "Make the collection" : `Make the collection of ${n}`;
    return images.length > 0;
  };
  return { element, update };
}

/** The Add collection sheet: of this scene, found, by address, from a file, the example. */
export function showAddSheet(c: Collections): void {
  c.ctx.ui.sheet(
    "Add a collection",
    (body, close) => {
      const said = statusLine();
      const attempt = async (work: () => Promise<boolean>) => {
        said.progress("Opening…");
        if (await work()) return close();
        said.error(c.error || "That could not be opened.");
      };
      const section = (title: string, ...children: (Node | null)[]) => el("section", { class: "stack" }, el("h3", { class: "section-title" }, title), ...children);

      const ordinary = c.activeScene() !== undefined && !c.inCollectionScene();
      const scene = sceneSection(c, (work) => void attempt(work));
      const none = el("p", { class: "hint" }, ordinary ? "This scene has no OME-Zarr images." : "Switch to a scene of images to make a collection of them.");

      const found = c.foundHere();
      const url = el("input", { class: "text-input mono", type: "text", placeholder: "https://…/collection.json, or a Zarr group", "aria-label": "Collection address", spellcheck: "false", value: c.typed });
      url.addEventListener("input", () => (c.typed = url.value));
      const openTyped = () => void attempt(() => c.openUrl(url.value.trim(), false));
      url.addEventListener("keydown", (e) => {
        if (e.key === "Enter") openTyped();
      });
      const file = el("input", { type: "file", accept: ".json,application/json", hidden: true });
      file.addEventListener("change", () => {
        const f = file.files?.[0];
        if (f !== undefined) void attempt(() => c.openFile(f));
        file.value = "";
      });

      body.append(
        el(
          "div",
          { class: "cl-sheet" },
          section("Of this scene's images", scene.element, none),
          found.length ? section("Found, holding this workspace's images", ...found.map((f) => el("div", { class: "row" }, el("strong", { class: "cl-grow" }, f.name), button("Open", () => void attempt(() => c.openUrl(f.url, false)))))) : null,
          section("Open one", el("div", { class: "cl-open" }, url, button("Open", openTyped)), el("div", { class: "row" }, button("A .json file on this computer…", () => file.click()), file)),
          section(
            "Example",
            el(
              "div",
              { class: "example" },
              el("span", { class: "title" }, "SRB 2026a gallery"),
              el("span", { class: "desc" }, "The synchrotron reference brain three times in one space: as it is, moved, and mirrored left to right. Read from the web."),
              button("Open", () => void attempt(() => c.openUrl(EXAMPLE_URL, false)), undefined, "btn outline"),
            ),
          ),
          said,
        ),
      );
      const sync = () => {
        const any = ordinary && scene.update();
        scene.element.hidden = !any;
        none.hidden = any;
      };
      sync();
      return c.onChanged(sync);
    },
    { wide: true },
  );
}
