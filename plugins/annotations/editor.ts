/**
 * What an annotation has beside its shape, to edit: its group, its values
 * and its comments.  In the Annotations panel, below the shape selected,
 * and in the annotation table's editor.
 */
import type { PlatformContext } from "@ngplatform/sdk";
import { button, el, iconButton, select } from "@ngplatform/sdk/dom";
import type { Annotate, Selected } from "./annotate.js";
import { addGroup, groupOf, groupsOf, groupTree, setGroup, writeGroups } from "./groups.js";
import { findTerm, searchTerms, termLabel } from "./ontology.js";
import type { TableLayer } from "./table.js";
import { type Field, fieldsOf, readValue, setValue, valueText } from "./values.js";

/** Its group and the layer's fields; none for a layer another plugin keeps.  `redraw` puts the controls back as the annotation is. */
export function valueControls(ctx: PlatformContext, model: Annotate, selected: Selected, redraw: () => void): HTMLElement[] {
  const l = model.layer(selected.layer);
  const a = l?.spec.annotations.find((x) => x.id === selected.id);
  if (l === undefined || a === undefined || l.managed) return [];
  const edit = (change: (layer: TableLayer) => [TableLayer["spec"], TableLayer["meta"]]) => {
    const now = model.layer(selected.layer);
    if (now === undefined) return;
    const [spec, meta] = change(now);
    model.write(selected.layer, spec, meta);
  };
  const group = select(
    [["0", "No group"], ...groupTree(groupsOf(l.spec, l.meta)).map(({ group: g, depth }) => [String(g.value), `${"\u2003".repeat(depth)}${g.name}`] as [string, string]), ["new", "New group…"]],
    String(groupOf(l.spec, a)),
    async (v) => {
      if (v !== "new") return edit(({ spec, meta }) => [setGroup(spec, [a.id], Number(v)), meta]);
      const answer = await ctx.ui.form<{ name: string }>("New group", { type: "object", properties: { name: { type: "string", title: "Name" } }, required: ["name"] });
      if (!answer?.name.trim()) return redraw();
      edit(({ spec, meta }) => {
        const { groups: next, value } = addGroup(groupsOf(spec, meta), answer.name);
        const [s, m] = writeGroups(spec, meta, next);
        return [setGroup(s, [a.id], value), m];
      });
    },
    "Group",
  );
  return [
    el("label", { class: "field" }, el("span", {}, "Group"), group),
    ...fieldsOf(l.spec, l.meta).map((f) => fieldControl(ctx, model, f, l, a.id, (value) => edit(({ spec, meta }) => setValue(spec, meta, [a.id], fieldsOf(spec, meta).find((x) => x.id === f.id)!, value)))),
  ];
}

/** Its comments, each with its time, and a box to add one. */
export function commentControls(model: Annotate, selected: Selected): HTMLElement[] {
  const comments = model.layer(selected.layer)?.meta.comments[selected.id] ?? [];
  const text = el("textarea", { class: "text-input an-textarea", rows: 1, placeholder: "Add a comment", "aria-label": "Comment" }) as HTMLTextAreaElement;
  const add = () => {
    if (!text.value.trim()) return;
    model.addComment(selected, text.value);
    text.value = "";
  };
  text.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      add();
    }
  });
  return [
    ...comments.map((c, i) =>
      el(
        "div",
        { class: "an-comment" },
        el("div", { class: "faint", title: c.time }, localTime(c.time), iconButton("close", "Remove the comment", () => model.removeComment(selected, i))),
        el("div", {}, c.text),
      ),
    ),
    el("div", { class: "an-comment-add" }, text, button("Add", add, "Add the comment (Ctrl+Enter)")),
  ];
}

/** The control setting one field's value. */
function fieldControl(ctx: PlatformContext, model: Annotate, f: Field, l: TableLayer, id: string, set: (value: string | number | { id: string; name: string } | undefined) => void): HTMLElement {
  const a = l.spec.annotations.find((x) => x.id === id)!;
  const value = readValue(f, a, l.spec, l.meta);
  const where = f.storage === "property" ? "A Neuroglancer annotation property" : "Kept in this plugin's state";
  let control: HTMLElement;
  if (f.kind === "list") {
    control = select([["", "–"], ...f.options!.map((o) => [o, o] as [string, string])], typeof value === "string" ? value : "", (v) => set(v), f.title);
  } else if (f.kind === "number") {
    const input = el("input", { class: "text-input", type: "number", step: "any", value: valueText(value), "aria-label": f.title }) as HTMLInputElement;
    input.addEventListener("change", () => set(input.value === "" ? undefined : Number(input.value)));
    control = input;
  } else if (f.kind === "text") {
    const input = el("input", { class: "text-input", value: valueText(value), "aria-label": f.title }) as HTMLInputElement;
    input.addEventListener("change", () => set(input.value));
    control = input;
  } else if (f.kind === "ontology") {
    const list = model.termList(f);
    const listId = `an-terms-${Math.random().toString(36).slice(2)}`;
    const options = el("datalist", { id: listId });
    const input = el("input", { class: "text-input", value: valueText(value), placeholder: typeof list === "string" ? list : `Search ${list.length} terms`, list: listId, "aria-label": f.title }) as HTMLInputElement;
    const suggest = () => {
      const terms = model.termList(f);
      if (typeof terms === "string") return;
      options.replaceChildren(...searchTerms(terms, input.value, 40).map((t) => el("option", { value: termLabel(t) })));
    };
    input.addEventListener("focus", suggest);
    input.addEventListener("input", suggest);
    input.addEventListener("change", () => {
      const terms = model.termList(f);
      if (input.value.trim() === "") return set(undefined);
      const t = typeof terms === "string" ? undefined : findTerm(terms, input.value);
      if (t === undefined) {
        ctx.ui.toast(`No term “${input.value}” in ${f.ontology?.title ?? "the list"}.`, "error");
        input.value = valueText(value);
        return;
      }
      set({ id: t.id, name: t.name });
    });
    control = el("span", { class: "an-inline-wide" }, input, options);
  } else {
    // The colour, shown (it is set in the layer's own controls).
    const colour = /^#[0-9a-f]{6}/i.exec(String(value ?? ""))?.[0];
    control = el("span", { class: "an-inline" }, colour ? el("input", { type: "color", class: "colour-input", value: colour, disabled: true, "aria-label": f.title }) : null, String(value ?? ""));
  }
  return el("label", { class: "field", title: where }, el("span", {}, f.title), control);
}

/** A comment's time (kept in UTC) as this computer's local time, to the minute. */
function localTime(iso: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return iso.slice(0, 16).replace("T", " ");
  const p = (n: number) => String(n).padStart(2, "0");
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`;
}
