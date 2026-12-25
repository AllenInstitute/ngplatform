/**
 * The Collections panel.  In an ordinary scene: what a collection of its
 * images would hold, and the button that makes it.  In a collection's tab:
 * its name and saving it; the space its images are shown in; the images;
 * how they are joined, drawn (laid out by ./graph_view.ts), with the numbers
 * of the link or space pressed below the drawing; and what can be added.
 *
 * Drawn once and brought up to date in place, so a change never loses what
 * is being typed or chosen.
 */
import { append, button, card, el, emptyState, field, iconButton, numberInput, region, select, type Settable, statusLine, svgEl } from "@ngplatform/sdk/dom";
import { describeTransform } from "@ngplatform/sdk/ome";
import { IDENTITY, type Mat4, sceneSystems, UNITS, unitOf, zarrGroupUrl } from "./collection.js";
import { type GraphBox, layoutGraph, looseHeading, nextBox } from "./graph_view.js";
import { ADD_COLLECTION } from "./manifest.js";
import type { Picture } from "./pictures.js";
import type { Collections, LinkInfo, MemberInfo, TreeRow } from "./plugin.js";
import { count, pictureOf, sceneSection, sentence } from "./sheet.js";
import { matrixOf, moveOf, type Numbers } from "./words.js";

export const STYLE = `
.cl-name { font-weight: 600; font-size: var(--fs-control); }
.cl-grow { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.cl-list { display: grid; }
.cl-row { display: grid; grid-template-columns: 40px minmax(0, 1fr); gap: var(--sp-2) var(--sp-4); align-items: start; padding: var(--sp-3) 0; }
.cl-row + .cl-row, .cl-heading + .cl-row, .cl-row + .cl-heading { border-top: 1px solid var(--line); }
.cl-row.off .cl-pic img, .cl-row.off .cl-title { opacity: 0.5; }
.cl-pic { display: block; width: 40px; height: 40px; background: #000; border: 1px solid var(--line); box-sizing: border-box; overflow: hidden; }
.cl-pic img { display: block; width: 100%; height: 100%; }
.cl-text { display: grid; min-width: 0; }
.cl-text > .choice { min-height: 0; align-items: start; }
.cl-title { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.cl-head { display: flex; align-items: start; }
.cl-head > .btn.icon { margin-top: calc(-1 * var(--sp-2)); }
.cl-heading { display: flex; align-items: center; gap: var(--sp-3); min-height: var(--ctl-h); padding: var(--sp-3) 0; color: var(--muted); }
.cl-problem { grid-column: 2; display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-2) var(--sp-3); font-size: var(--fs-body); }
.cl-problem > span { flex: 0 0 100%; min-width: 0; overflow-wrap: anywhere; }
.cl-problem.failed > span { color: var(--err); }
.cl-url { color: var(--faint); font: var(--fs-caption) var(--mono); overflow-wrap: anywhere; }
.cl-open { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--sp-3); align-items: center; }
.cl-graph { width: 100%; height: auto; display: block; }
.cl-graph .cl-node { cursor: pointer; outline: none; }
.cl-graph .cl-node rect { fill: var(--surface-card-head); stroke: var(--line-strong); }
.cl-graph .cl-node.cl-system rect { stroke: var(--muted); }
.cl-graph .cl-node.shown text { font-weight: 600; }
.cl-graph .cl-node.cl-link rect { fill: transparent; stroke: none; }
.cl-graph .cl-node:hover rect { fill: var(--hover); }
.cl-graph .cl-node.on rect { stroke: var(--select); stroke-width: 1.5; }
.cl-graph .cl-node.on.cl-link rect { fill: var(--select-soft); }
.cl-graph .cl-more rect { stroke-dasharray: 2 2; }
.cl-graph .cl-node.warped rect { stroke-dasharray: 4 2; }
.cl-graph .cl-node.hidden text { fill: var(--faint); }
.cl-graph .cl-node:focus-visible rect { stroke: var(--focus); stroke-width: 2; }
.cl-graph text { fill: var(--text); font-family: var(--ui); font-size: var(--fs-caption); }
.cl-graph text.cl-how { fill: var(--muted); }
.cl-graph path { stroke: var(--muted); fill: none; }
.cl-graph path.hidden { stroke-dasharray: 2 3; }
.cl-graph marker path { fill: var(--muted); stroke: none; }
.cl-edit { display: grid; gap: var(--sp-4); padding-top: var(--sp-4); border-top: 1px solid var(--line); }
.cl-numbers { display: grid; grid-template-columns: auto repeat(3, minmax(0, 1fr)); gap: var(--sp-2) var(--sp-3); align-items: center; font-size: var(--fs-body); }
.cl-matrix { grid-template-columns: auto repeat(4, minmax(0, 1fr)); }
.cl-numbers > .num-input { width: 100%; }
.cl-numbers > .cl-axis { text-align: center; }
.cl-numbers > span { color: var(--muted); }
.cl-fold > summary { cursor: pointer; color: var(--muted); font-size: var(--fs-body); min-height: var(--ctl-h); line-height: var(--ctl-h); }
.cl-fold > summary:hover { color: var(--text); }
.cl-fold > .stack { padding-top: var(--sp-2); }
.cl-sheet { display: grid; gap: var(--sp-6); }
`;

const UNIT_NAMES: Record<string, string> = { meter: "m", millimeter: "mm", micrometer: "µm", nanometer: "nm" };

/** Twelve numbers, rows x, y, z, each a b c t, from text (spaces, commas, semicolons or brackets between); undefined when it is not that. */
export function twelveNumbers(text: string): number[] | undefined {
  const numbers = text.split(/[\s,;[\]]+/).filter(Boolean).map(Number);
  return numbers.length === 12 && numbers.every(Number.isFinite) ? numbers : undefined;
}

/** Puts a number in its box, to the five figures there is room for; pointed at, the box says it in full.  Only a typed number is kept, so nothing is rounded by looking. */
function showNumber(input: Settable<HTMLInputElement, number>, v: number): void {
  const plain = Math.abs(v) < 1e-9 ? 0 : v;
  input.set(Number(plain.toPrecision(5)));
  input.title = String(Number(plain.toPrecision(12)));
}

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>, ...children: (SVGElement | string)[]): SVGElementTagNameMap[K] {
  const e = svgEl(tag, attrs);
  append(e, children);
  return e;
}

/** A folded part of a card. */
const fold = (title: string, ...children: (Node | null)[]) => el("details", { class: "cl-fold" }, el("summary", {}, title), el("div", { class: "stack" }, ...children));

/** An editor for what is pressed in the drawing: kept while the same thing is, its values brought up to date. */
interface Editor<T> {
  element: HTMLElement;
  update(value: T): void;
}

/** A link's numbers, its matrix, and what else can be done with it. */
function linkEditor(c: Collections, first: LinkInfo): Editor<LinkInfo> {
  let link = first;
  const title = el("strong", { class: "cl-grow" });
  const said = el("p", { class: "hint" });
  const written = el("p", { class: "cl-url" });
  const own = first.index !== -1;
  const parts: (Node | null)[] = [el("div", { class: "row" }, title), said];
  const updates: ((l: LinkInfo) => void)[] = [];
  if (!own) parts.push(el("p", { class: "hint" }, `It is part of the collection “${first.node}” inside this one, and is changed there.`));

  if (own && first.matrix !== undefined) {
    // Moved, turned and sized, about the image's middle (a space's zero).
    let numbers: Numbers | undefined;
    const small = first.small;
    const boxes: { set: (n: Numbers) => void }[] = [];
    const cells: Node[] = [el("span"), ...["x", "y", "z"].map((a) => el("span", { class: "cl-axis" }, a))];
    const line = (key: keyof Numbers, label: string, scale: number) => {
      cells.push(el("span", {}, label));
      for (let k = 0; k < 3; ++k) {
        const input = numberInput(0, (v) => {
          if (numbers === undefined || (key === "size" && v === 0)) return c.ctx.ui.toast("A size of 0 would flatten the image.", "error");
          const next = structuredClone(numbers);
          next[key][k] = v / scale;
          void c.setLink(link, matrixOf(next, link.centre));
        }, { step: "any", "aria-label": `${label}, ${"xyz"[k]}` });
        boxes.push({ set: (n) => showNumber(input, n[key][k] * scale) });
        cells.push(input);
      }
    };
    line("moved", small ? "Moved, µm" : "Moved, mm", small ? 1000 : 1);
    line("turned", "Turned, °", 1);
    line("size", "Size, ×", 1);
    const grid = el("div", { class: "cl-numbers", role: "group", "aria-label": "Moved, turned and sized" }, ...cells);
    const about = el("p", { class: "hint" });
    const sheared = el("p", { class: "hint" }, "It is sheared as well, which only its matrix says.");

    // The same as a matrix.
    let matrix: Mat4 = first.matrix;
    const entries = Array.from({ length: 12 }, (_, i) =>
      numberInput(0, (v) => {
        const m = [...matrix];
        m[i] = v;
        void c.setLink(link, m);
      }, { step: "any", "aria-label": `Row ${"xyz"[Math.floor(i / 4)]}, ${["x", "y", "z", "mm added"][i % 4]}` }),
    ) as Settable<HTMLInputElement, number>[];
    const paste = el("input", { class: "text-input mono", type: "text", spellcheck: "false", placeholder: "or paste 12 numbers, row by row", "aria-label": "Paste twelve numbers" });
    paste.addEventListener("change", () => {
      if (paste.value.trim() === "") return;
      const typed = twelveNumbers(paste.value);
      if (typed === undefined) return c.ctx.ui.toast("Paste twelve numbers: rows x, y and z, each of four, the last in mm.", "error");
      paste.value = "";
      void c.setLink(link, [...typed, 0, 0, 0, 1]);
    });
    const as = fold(
      "As a matrix",
      el("div", { class: "cl-numbers cl-matrix", role: "group", "aria-label": "Matrix, rows x, y, z" }, el("span"), ...["x", "y", "z", "+ mm"].map((h) => el("span", { class: "cl-axis" }, h)), ...[0, 1, 2].flatMap((r) => [el("span", {}, "xyz"[r]), ...entries.slice(4 * r, 4 * r + 4)])),
      paste,
      el("p", { class: "hint" }, "In the file:"),
      written,
    );
    parts.push(grid, sheared, about, as);
    updates.push((l) => {
      matrix = l.matrix!;
      numbers = moveOf(matrix, l.centre)?.numbers;
      grid.hidden = numbers === undefined;
      sheared.hidden = numbers !== undefined;
      if (numbers) for (const b of boxes) b.set(numbers);
      entries.forEach((e, i) => showNumber(e, matrix[i]));
      about.textContent = l.member
        ? `About ${l.centre ? "the image's middle" : "the zero of its own space, until its middle is known"}, turned about x, then y, then z. A negative size mirrors it. Moved in the views instead (with Registration, say), it can be kept from its row above.`
        : `About the zero of ${l.from}, turned about x, then y, then z. A negative size mirrors.`;
    });
  } else if (own && first.raw?.type === "displacements") {
    const address = el("input", { class: "text-input mono", type: "text", spellcheck: "false" });
    address.addEventListener("change", () => {
      const path = address.value.trim();
      if (path !== "" && path !== link.raw.path) void c.edit({ op: "setTransform", index: link.index, transform: { ...link.raw, path } });
    });
    updates.push((l) => {
      if (document.activeElement !== address) address.value = String(l.raw.path ?? "");
    });
    parts.push(field("The field's address", address));
  } else parts.push(el("p", { class: "hint" }, "In the file:"), written);

  if (own)
    parts.push(
      el(
        "div",
        { class: "row" },
        button(first.member ? "Put it where its file does" : "The same place", () => void c.setLink(link, IDENTITY), "Undo every move, turn and change of size of this link"),
        button("Remove the link", () => void c.edit({ op: "removeTransform", index: link.index })),
      ),
    );
  const update = (l: LinkInfo) => {
    link = l;
    title.textContent = `${l.from} → ${l.to}`;
    said.textContent = l.words.length ? `${sentence(l.words.join(", "))}.` : l.member ? "Where its own file puts it." : "The same place.";
    written.textContent = describeTransform(l.raw);
    for (const u of updates) u(l);
  };
  update(first);
  return { element: el("div", { class: "cl-edit" }, ...parts), update };
}

type Space = ReturnType<typeof sceneSystems>[number];

/** A space's name and unit, and what else can be done with it. */
function spaceEditor(c: Collections, first: Space, joined: () => number): Editor<Space> {
  const own = c.root?.systems.some((s) => s.id === first.id) === true;
  const name = el("input", { class: "text-input", type: "text" });
  name.addEventListener("change", () => {
    const v = name.value.trim();
    if (v !== "") void c.edit({ op: "renameSystem", id: first.id, name: v });
  });
  const about = el("p", { class: "hint" });
  const show = button("Show the images in it", () => void c.choose(first.id));
  const join = button("", () => void c.join(first.id), "Say the two are the same place, until numbers are set");
  const update = (s: Space) => {
    if (document.activeElement !== name) name.value = s.name ?? s.id;
    const { unknown } = unitOf(s);
    const units = [...new Set(s.units.filter(Boolean))].map((u) => UNIT_NAMES[u] ?? u);
    const shown = c.shownIn();
    const n = joined();
    about.textContent = `Axes ${s.axes.join(", ")}${units.length ? `, in ${units.join(", ")}` : ", with no unit, so read as mm"}${unknown !== undefined ? " (a unit not known here, read as mm)" : ""}. ${n === 0 ? "Nothing is joined to it." : `${count(n, "image is", "images are")} joined to it, straight or by way of another space.`}`;
    show.hidden = shown?.id === s.id;
    join.hidden = shown === undefined || shown.id === s.id || n > 0;
    join.textContent = `Join it to ${shown?.name ?? shown?.id}`;
  };
  update(first);
  const element = el(
    "div",
    { class: "cl-edit" },
    own ? field("Space", name) : el("strong", {}, first.name ?? first.id),
    about,
    el("div", { class: "row" }, show, join, own ? button("Remove the space", () => void c.edit({ op: "removeSystem", id: first.id }), "Its links go with it") : null),
  );
  return { element, update };
}

/** The panel, in `host`; returns what stops it. */
export function renderPanel(c: Collections, host: HTMLElement): () => void {
  const { ctx } = c;
  const status = statusLine();
  const addSheet = () => void ctx.commands.invoke(ADD_COLLECTION);

  // ---------------------------------------------------- an ordinary scene
  const found = region(
    (key: { list: { url: string; name: string }[]; busy: boolean }) =>
      key.list.length
        ? [
            el("p", { class: "hint" }, "This workspace's images are in a collection already:"),
            ...key.list.map((f) => el("div", { class: "row" }, el("strong", { class: "cl-grow" }, f.name), Object.assign(button("Open it", () => void c.openUrl(f.url)), { disabled: key.busy }))),
          ]
        : null,
    { class: "stack" },
  );
  const scene = sceneSection(c, (work) => void work().then(() => sync()));
  const about = el("p", { class: "hint" }, "A collection keeps images and labels together with where each one lies, as one small file to save, share and open again.");
  const none = emptyState("No OME-Zarr images in this scene to make a collection of.");
  const closed = el("div", { class: "stack" }, found, about, scene.element, none, el("div", { class: "row" }, button("Open a collection…", addSheet)));

  // ------------------------------------------------------ a collection open
  const name = el("input", { class: "text-input cl-name", type: "text", "aria-label": "Collection name" });
  name.addEventListener("change", () => {
    const v = name.value.trim();
    if (v !== "" && v !== c.root?.name) void c.edit({ op: "rename", name: v });
  });
  const copy = () =>
    void navigator.clipboard.writeText(c.json()).then(
      () => ctx.ui.toast("Copied the collection, as its file would hold it."),
      () => ctx.ui.toast("Could not copy.", "error"),
    );
  const kept = el("p", { class: "hint cl-grow" });
  const local = el("p", { class: "hint" });

  // The space the images are shown in.
  const spaceShown = region((key: { spaces: { id: string; name: string }[]; shown: string | undefined }) =>
    key.spaces.length > 1 ? field("Shown in the space", select(key.spaces.map((s) => [s.id, s.name]), key.shown ?? "", (id) => void c.choose(id))) : null,
  );
  const spaceSaid = el("p", { class: "hint" });

  // The images.
  const remove = (label: string, id: string) => iconButton("close", `Take ${label} out of the collection`, () => void c.edit({ op: "removeMember", id }));
  const memberRow = (m: MemberInfo, depth: number, picture: Picture | undefined) =>
    el(
      "div",
      { class: `cl-row${m.visible === true ? "" : " off"}`, style: depth ? `margin-left: calc(${depth} * var(--sp-5))` : undefined, "data-layer": m.layer },
      pictureOf(picture),
      el(
        "div",
        { class: "cl-text" },
        el(
          "div",
          { class: "cl-head" },
          el("span", { class: "cl-title", title: m.url }, m.name),
          m.visible === undefined ? null : iconButton(m.visible ? "eye" : "eye-off", `${m.visible ? "Hide" : "Show"} ${m.name}`, () => ctx.viewer.setLayerVisible(m.layer, !m.visible)),
          m.visible === undefined ? null : iconButton("target", `Go to ${m.name}`, () => c.goTo(m.layer)),
          m.own ? remove(m.name, m.id) : null,
        ),
        el("span", { class: "hint" }, `${m.labels ? "Labels, " : ""}${m.size || (m.problem ? "size not known" : "reading its size…")}`),
        m.lies ? el("span", { class: "hint" }, sentence(m.lies)) : null,
      ),
      m.problem
        ? el(
            "div",
            { class: `cl-problem${m.problem.failed ? " failed" : ""}` },
            el("span", {}, m.problem.text),
            ...m.problem.actions.map((a, i) => button(a.label, () => c.members().find((x) => x.layer === m.layer)?.problem?.actions[i]?.run())),
          )
        : null,
    );
  const rows = region(
    (key: { rows: (TreeRow & { picture?: Picture })[] }) =>
      key.rows.length
        ? key.rows.map((r) =>
            r.member
              ? memberRow(r.member, r.depth, r.picture)
              : el(
                  "div",
                  { class: "cl-heading", style: r.depth ? `margin-left: calc(${r.depth} * var(--sp-5))` : undefined },
                  el("span", { class: "cl-grow", title: r.url }, r.type === "collection" ? r.name : `${r.name} (${r.type}, not shown here)`),
                  r.type === "collection" && r.url !== undefined ? button("Open it", () => void c.openUrl(r.url!), "A collection in a file of its own: it opens in its own tab") : null,
                  r.own ? remove(r.name, r.id) : null,
                ),
          )
        : el("p", { class: "hint" }, "No images yet."),
    { class: "cl-list" },
  );
  let choices: { name: string; url: string }[] = [];
  let picked: HTMLSelectElement | undefined;
  const pick = region((key: { name: string; url: string }[]) => {
    choices = key;
    picked = undefined;
    return key.length ? (picked = select([["", "One of the workspace's…"], ...key.map((d, i): [string, string] => [String(i), d.name])], "", () => {}, "Image of the workspace to add")) : null;
  });
  const address = el("input", { class: "text-input mono", type: "text", placeholder: "https://…/image.ome.zarr", "aria-label": "Image address", spellcheck: "false" });
  const addImage = () => {
    const chosen = picked?.value ? choices[Number(picked.value)] : undefined;
    const typed = address.value.trim();
    const url = chosen?.url ?? zarrGroupUrl(typed) ?? (/^https?:\/\//.test(typed) ? typed.replace(/\/+$/, "") : undefined);
    if (url === undefined) return ctx.ui.toast("Choose an image of the workspace, or enter an OME-Zarr image's address.", "error");
    address.value = "";
    if (picked) picked.value = "";
    void c.addImage(chosen?.name ?? url.split("/").pop()!.replace(/\.ome\.zarr$|\.zarr$/, ""), url);
  };
  address.addEventListener("keydown", (e) => {
    if (e.key === "Enter") addImage();
  });
  const addFold = fold("Add an image", pick, el("div", { class: "cl-open" }, address, button("Add", addImage)), el("p", { class: "hint" }, "It goes where its own file puts it."));
  const imagesCard = card("collections.images", "Images", { open: true, badge: "0" }, rows, addFold);

  // How they are joined: the drawing, and what is pressed in it.
  let pressed = "";
  const opened = new Set<string>();
  let focused = "";
  let drawing: SVGSVGElement | undefined;
  const press = (key: string) => {
    pressed = pressed === key ? "" : key;
    sync();
  };
  const act = (b: GraphBox) => {
    if (b.kind === "more") {
      if (!opened.delete(b.group!)) opened.add(b.group!);
      return sync();
    }
    if (b.kind === "member") {
      ctx.workspace.selectLayer(b.member);
      const far = (l: LinkInfo) => (l.reversed ? l.input : l.output);
      const link = c.links().find((l) => l.member !== undefined && c.layerOf(l.member) === b.member && (b.system === undefined || far(l) === b.system));
      return press(link ? `l:${link.key}` : b.key);
    }
    press(b.key);
  };
  const draw = () => {
    const root = c.root;
    if (root === undefined) return null;
    const shown = c.shownIn()?.id;
    const layout = layoutGraph(
      {
        systems: sceneSystems(root).map((s) => ({ id: s.id, name: s.name, note: s.id === shown && sceneSystems(root).length > 1 ? "shown" : undefined })),
        members: c.members().map((m) => ({ name: m.layer, keys: m.keys, warped: m.warped, hidden: m.visible === undefined })),
        links: c.links().map((l) => ({ key: l.key, input: l.input, output: l.output, words: l.words })),
      },
      opened,
      shown,
    );
    const { boxes } = layout;
    // The box that takes the focus: the one last focused, if it is still drawn.
    let current = Math.max(0, boxes.findIndex((b) => b.key === focused));
    const nodes = boxes.map((b, i) => {
      const cls = ["cl-node", `cl-${b.kind}`, b.key === pressed ? "on" : "", b.kind === "system" && b.system === shown ? "shown" : "", b.warped ? "warped" : "", b.hidden ? "hidden" : ""].filter(Boolean).join(" ");
      const texts =
        b.kind === "system"
          ? [svg("text", { x: b.x + 6, y: b.y + 16 }, b.lines[0]), ...(b.lines[1] ? [svg("text", { class: "cl-how", x: b.x + b.w - 6, y: b.y + 16, "text-anchor": "end" }, b.lines[1])] : [])]
          : b.kind === "link" && b.h > 20
            ? b.lines.flatMap((l, k) => (l ? [svg("text", { class: "cl-how", x: b.x + 4, y: b.y + b.h / 2 + (k === 0 ? -4 : 12) }, l)] : []))
            : [svg("text", { class: b.kind === "link" ? "cl-how" : "", x: b.x + 6, y: b.y + 14 }, b.lines[0])];
      const g = svg("g", { class: cls, role: "button", tabindex: i === current ? 0 : -1, "aria-label": b.label, "data-key": b.key, ...(b.kind === "more" ? {} : { "aria-pressed": String(b.key === pressed) }) }, svg("title", {}, b.title), svg("rect", { x: b.x, y: b.y, width: b.w, height: b.h }), ...texts);
      g.addEventListener("click", () => {
        focused = b.key;
        act(b);
      });
      g.addEventListener("focus", () => {
        current = i;
        focused = b.key;
      });
      return g;
    });
    const loose = looseHeading(layout);
    const view = svg(
      "svg",
      { class: "cl-graph", viewBox: `0 0 ${layout.width} ${layout.height}`, role: "group", "aria-label": "How the images are joined: arrow keys move, Enter shows the numbers" },
      svg("defs", {}, svg("marker", { id: "cl-arrow", viewBox: "0 0 8 8", refX: 8, refY: 4, markerWidth: 7, markerHeight: 7, orient: "auto" }, svg("path", { d: "M0,0 L8,4 L0,8 z" }))),
      ...layout.lines.map((l) => svg("path", { d: l.d, class: l.hidden ? "hidden" : "", ...(l.arrow ? { "marker-end": "url(#cl-arrow)" } : {}) })),
      ...(loose ? [svg("text", { class: "cl-how", x: loose.x, y: loose.y }, "Joined to no space")] : []),
      ...nodes,
    );
    view.addEventListener("keydown", (e) => {
      const b = boxes[current];
      if (b === undefined) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        return act(b);
      }
      const to = nextBox(boxes, current, e.key);
      if (to === undefined) return;
      e.preventDefault();
      nodes[current].setAttribute("tabindex", "-1");
      nodes[to].setAttribute("tabindex", "0");
      current = to;
      focused = boxes[to].key;
      nodes[to].focus();
    });
    // Drawn again (something pressed, a group opened) while a box had the focus: the same box takes it back.
    const had = drawing !== undefined && drawing.contains(document.activeElement);
    drawing = view;
    if (had && nodes[current]) queueMicrotask(() => nodes[current].focus());
    return view;
  };
  const graph = region((_key: unknown) => draw());
  const pressHint = el("p", { class: "hint" }, "Press a link or a space for its numbers.");

  // What is pressed: its editor kept, and brought up to date, while it is.
  let editor: { of: string; editor: Editor<any> } | undefined;
  const editorHost = el("div");
  const edit = () => {
    const root = c.root!;
    const set = <T>(of: string, value: T, make: () => Editor<T>) => {
      if (editor?.of !== of) {
        editor = { of, editor: make() };
        editorHost.replaceChildren(editor.editor.element);
      }
      editor.editor.update(value);
    };
    const link = pressed.startsWith("l:") ? c.links().find((l) => `l:${l.key}` === pressed) : undefined;
    const space = pressed.startsWith("s:") ? sceneSystems(root).find((s) => `s:${s.id}` === pressed) : undefined;
    const member = pressed.startsWith("m:") ? c.members().find((m) => pressed.endsWith(`:${m.layer}`)) : undefined;
    if (link) set(`${pressed} ${link.index} ${link.matrix !== undefined} ${link.raw?.type === "displacements"} ${link.small}`, link, () => linkEditor(c, link));
    else if (space) set(pressed, space, () => spaceEditor(c, space, () => c.joinedTo(space.id)));
    else if (member) set(pressed, member, () => ({ element: el("div", { class: "cl-edit" }, el("p", { class: "hint" }, `Nothing joins ${member.name} to a space. The Images list above can place it.`)), update: () => {} }));
    else {
      pressed = "";
      editor = undefined;
      editorHost.replaceChildren();
    }
    pressHint.hidden = pressed !== "";
  };
  // A space to add, and a link.
  const spaceName = el("input", { class: "text-input", type: "text", placeholder: "Atlas" });
  let spaceUnit = "millimeter";
  const unit = select(Object.keys(UNITS).map((u) => [u, u]), spaceUnit, (u) => (spaceUnit = u));
  const addSpace = () => {
    const v = spaceName.value.trim();
    if (v === "") return ctx.ui.toast("Name the space.", "error");
    spaceName.value = "";
    // The first space there is has every image in it, each where its own file puts it.
    void c.edit({ op: "addSystem", name: v, unit: spaceUnit, join: c.root !== undefined && sceneSystems(c.root).length === 0 });
    const added = c.root?.systems.at(-1);
    if (added) pressed = `s:${added.id}`;
    sync();
  };
  const spaceFold = fold("Add a space", el("div", { class: "row" }, field("Name", spaceName), field("Lengths in", unit)), el("div", { class: "row" }, button("Add the space", addSpace)));

  let ends: { id: string; label: string; space: boolean }[] = [];
  let from: HTMLSelectElement | undefined;
  let to: HTMLSelectElement | undefined;
  const endsRegion = region(
    (key: { id: string; label: string; space: boolean }[]) => {
      ends = key;
      const options = key.map((e, i): [string, string] => [String(i), e.space ? `${e.label} (space)` : e.label]);
      from = select(options, "0", () => {});
      to = select(options, String(Math.max(0, key.findIndex((e) => e.space))), () => {});
      return [field("From", from), field("To", to)];
    },
    { class: "row" },
  );
  const fieldAddress = el("input", { class: "text-input mono", type: "text", spellcheck: "false", placeholder: "https://… (leave empty for numbers)" });
  const addLink = () => {
    const [a, b] = [ends[Number(from?.value)], ends[Number(to?.value)]];
    if (a === undefined || b === undefined || a.id === b.id) return ctx.ui.toast("Choose two different ends.", "error");
    const path = fieldAddress.value.trim();
    if (path !== "" && !/^https?:\/\//.test(path)) return ctx.ui.toast("A displacement field is given by its Zarr group's address (https://…).", "error");
    fieldAddress.value = "";
    void c.addLink(a.id, b.id, path || undefined);
    const added = c.links().find((l) => l.index === c.root!.transforms.length - 1);
    if (added) pressed = `l:${added.key}`;
    sync();
  };
  const linkFold = fold("Add a link", endsRegion, field("Through a displacement field", fieldAddress), el("div", { class: "row" }, button("Add the link", addLink)), el("p", { class: "hint" }, "The two are the same place until its numbers are set."));
  const joinsCard = card("collections.joins", "How they are joined", { open: true }, graph, pressHint, editorHost, spaceFold, linkFold);

  const open = el(
    "div",
    { class: "stack" },
    name,
    el("div", { class: "row" }, button("Save as a file", () => c.save(), undefined, "btn primary small"), button("Copy its text", copy)),
    kept,
    local,
    spaceShown,
    spaceSaid,
    imagesCard,
    joinsCard,
    el("div", { class: "row" }, button("Open another collection…", addSheet)),
  );
  host.append(closed, open, status);

  const sync = () => {
    const tab = c.inCollectionScene();
    const root = tab ? c.root : undefined;
    if (c.busy) status.progress("Reading the collection…");
    else if (c.error) status.error(c.error, tab && root === undefined ? { label: "Try again", run: () => c.retry() } : undefined);
    else status.clear();
    closed.hidden = tab;
    open.hidden = root === undefined;
    if (!tab) {
      found.update({ list: c.foundHere(), busy: c.busy });
      const any = scene.update();
      scene.element.hidden = !any;
      about.hidden = !any;
      none.hidden = any;
    }
    if (root === undefined) return;
    if (document.activeElement !== name && name.value !== root.name) name.value = root.name;
    const url = c.documentUrl;
    kept.textContent = `${url === "" ? "Kept in this page's link until you save it as a file." : c.changedHere() ? `Changed here since it was read from ${url}, where the file is as it was.` : `Read from ${url}.`} The file holds the images' names and addresses, the spaces and the links; the images stay where they are.`;
    const members = c.members();
    const here = members.filter((m) => ctx.workspace.local.locate(m.url) !== undefined);
    local.hidden = here.length === 0;
    local.textContent = `On this computer, so the file will not find ${here.length === 1 ? "it" : "them"} again: ${here.map((m) => m.name).join(", ")}.`;

    const spaces = sceneSystems(root);
    const shown = c.shownIn();
    spaceShown.update({ spaces: spaces.map((s) => ({ id: s.id, name: s.name ?? s.id })), shown: shown?.id });
    const joined = shown ? c.joinedTo(shown.id) : 0;
    const all = joined === members.length ? "" : joined === 0 ? " No image is joined to it." : ` ${joined} of ${count(members.length, "image")} ${joined === 1 ? "is" : "are"} joined to it.`;
    spaceSaid.textContent =
      shown === undefined
        ? "It names no space its images share, so each is shown where its own file puts it. Add a space below to place them in."
        : spaces.length > 1
          ? `Each image is shown where it lies in this space; another space shows them where they lie there.${all}`
          : `The images are placed in one space, ${shown.name ?? shown.id}.${all}`;

    rows.update({ rows: c.tree(members).map((r) => (r.member ? { ...r, picture: c.pictures.now(r.member.url) } : r)) });
    const inside = new Set(members.map((m) => m.url));
    pick.update(ctx.workspace.datasets().map((d) => ({ name: d.name, url: zarrGroupUrl(d.source) })).filter((d): d is { name: string; url: string } => d.url !== undefined && !inside.has(d.url)));
    const badge = imagesCard.querySelector(".card-badge");
    if (badge !== null) badge.textContent = String(members.length);

    edit();
    graph.update({ doc: c.doc, url, shown: shown?.id, pressed, opened: [...opened], links: c.links().map((l) => l.words), members: members.map((m) => [m.layer, m.warped, m.visible === undefined]) });
    endsRegion.update([...c.ends(), ...spaces.map((s) => ({ id: s.id, label: s.name ?? s.id, space: true }))]);
  };
  const stop = c.onChanged(sync);
  sync();
  return stop;
}
