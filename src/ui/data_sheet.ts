/**
 * An image's data, checked: what is wrong with it, in words; how it is read,
 * to be changed; and a check of more of its files.  Opened by the mark on
 * its row, its menu, and the line in the Activity log; loaded then.
 */
import { cleanAddress } from "../core/clean_address.js";
import type { ImageProblems } from "../platform/image_problems.js";
import type { Choices } from "../sdk/choices.js";
import { type Problem, sentence, told } from "../sdk/data_problems.js";
import type { Surveyed } from "../sdk/examine.js";
import { h } from "./dom.js";
import { copyText, sheet, showSheet } from "./overlays.js";

/** What an axis can be, and in words. */
const AXES: [string, string][] = [
  ["x", "x (left to right)"],
  ["y", "y"],
  ["z", "z"],
  ["c", "Numbers of each voxel"],
  ["t", "Time"],
];
const TYPES = ["uint8", "int8", "uint16", "int16", "uint32", "int32", "uint64", "float32", "float64"];
const WIDE = /16|32|64/;

const HEADINGS = { stopped: "Cannot be read", missing: "Parts are missing", unsure: "Look at this", changed: "Put right", note: "Good to know" } as const;

/** Files of each level looked at by the check. */
const FILES_A_LEVEL = 60;

/** The report, as text to send to whoever keeps the data. */
export function dataReport(name: string, address: string, problems: readonly Problem[], how: string[], surveyed?: Surveyed): string {
  return [
    `Image: ${name}`,
    `Address: ${cleanAddress(address)}`,
    ...how,
    "",
    ...(problems.length === 0 ? ["Nothing wrong was found in its description."] : problems.map((p) => `- ${sentence(p)} [${p.code}]`)),
    ...(surveyed === undefined ? [] : ["", surveyText(surveyed), ...surveyed.damaged.map((p) => `- ${told(p).what} [${p.code}]`)]),
  ].join("\n");
}

const count = (n: number, what: string) => `${n.toLocaleString("en-GB")} ${what}${n === 1 ? "" : "s"}`;

function surveyText({ looked, gone, unread, damaged }: Surveyed): string {
  const parts = [damaged.length === 0 ? "none is damaged" : `${damaged.length.toLocaleString("en-GB")} ${damaged.length === 1 ? "is" : "are"} damaged`];
  if (gone > 0) parts.push(`${gone.toLocaleString("en-GB")} ${gone === 1 ? "is" : "are"} not there, which these formats allow for empty parts`);
  if (unread > 0) parts.push(`${unread.toLocaleString("en-GB")} could not be fetched`);
  return `Of the ${count(looked, "file")} looked at, ${parts.join("; ")}.`;
}

/** Opens the sheet for an image. */
export function showData(problems: ImageProblems, name: string, source: string, plain: typeof fetch): void {
  let surveyed: Surveyed | undefined;
  const stop = new AbortController();
  const list = h("div", { class: "data-problems" });
  const reading = h("div", { class: "data-reading" });
  const drawProblems = () => {
    const found = problems.of(source);
    const items = found.map((problem) => {
      const { level, what, done, todo } = told(problem);
      const { offer } = problem;
      return h(
        "div",
        { class: `data-problem ${level}` },
        h("h3", {}, HEADINGS[level]),
        h("p", { class: "what" }, what),
        done === undefined ? null : h("p", {}, done),
        todo === undefined ? null : h("p", {}, todo),
        offer === undefined
          ? null
          : h(
              "div",
              { class: "row-actions" },
              h("button", { class: "btn primary small", type: "button", onclick: () => choose({ ...problems.choices(source), ...offer }) }, "Read it the other way"),
              h("button", { class: "btn outline small", type: "button", onclick: () => (problems.leave(source, problem.code), drawProblems()) }, "It is right as it is"),
            ),
      );
    });
    const { asDescribed } = problems.choices(source);
    list.replaceChildren(
      ...(items.length > 0
        ? items
        : [h("p", { class: "empty" }, asDescribed ? "It is read exactly as its description says, unchecked." : problems.seen(source) === undefined ? "This image is made by the app, or in a format that is not checked here." : "Nothing wrong was found.")]),
    );
  };

  const choose = (choices: Choices | undefined) => {
    surveyed = undefined;
    void problems.choose(source, choices);
    list.replaceChildren(h("p", { class: "empty" }, "Opening the image again…"));
  };

  const how = (): string[] => {
    const read = problems.seen(source)?.how;
    if (read === undefined) return [];
    return [
      `Axes, as stored: ${read.axes.map((a) => `${a.name || "?"} ${a.size.toLocaleString("en-GB")}`).join(", ")}`,
      `Numbers: ${read.type}${WIDE.test(read.type) ? `, ${read.bytes === "big" ? "high" : "low"} byte first` : ""}`,
      `Compression: ${read.packing}`,
      `Levels: ${read.levels}`,
    ];
  };

  const drawReading = () => {
    const seen = problems.seen(source);
    const read = seen?.how;
    if (read === undefined || seen!.made) return reading.replaceChildren();
    const chosen = problems.choices(source);
    const fixed = seen!.kind !== "zarr";
    /** Nothing about it can be set here. */
    const allFixed = seen!.kind === "precomputed";
    const options = (list: [string, string][], value: string) => [...(list.some(([v]) => v === value) ? [] : [[value, value || "Not known"] as [string, string]]), ...list].map(([v, text]) => h("option", { value: v, selected: v === value }, text));
    const axes = read.axes.map((a, i) => h("select", { class: "text-input", "aria-label": `Dimension ${i + 1}, ${a.size} long` }, ...options(AXES, a.name)));
    const type = h("select", { class: "text-input", "aria-label": "Number type" }, ...options(TYPES.map((t) => [t, t]), read.type));
    const bytes = h("select", { class: "text-input", "aria-label": "Order of bytes" }, ...options([["little", "Low byte first (usual)"], ["big", "High byte first"]], read.bytes));
    for (const c of fixed ? [...axes, bytes, ...(allFixed ? [type] : [])] : []) c.disabled = true;
    const errors = h("p", { class: "form-errors", role: "alert" });
    const apply = () => {
      const names = axes.map((a) => a.value);
      if (new Set(names).size !== names.length) return void (errors.textContent = "Two dimensions cannot be the same axis.");
      const next: Choices = { ...chosen };
      delete next.asDescribed;
      if (names.join() !== read.axes.map((a) => a.name).join()) next.axes = names;
      if (type.value !== read.type) next.type = type.value;
      if (bytes.value !== read.bytes) next.bytes = bytes.value as "little" | "big";
      if (JSON.stringify(next) !== JSON.stringify(chosen)) choose(next);
    };
    const row = (label: string, control: Node) => h("label", { class: "field" }, h("span", {}, label), control);
    reading.replaceChildren(
      h("h3", {}, "How it is read"),
      h("p", { class: "empty" }, allFixed ? "This format says it itself, so it is not set here. The image's files are never changed." : Object.keys(chosen).length === 0 ? "Change this if the picture is wrong. The image's files are never changed, and your choice is remembered in this browser." : "This is your choice, remembered in this browser. The image's files are not changed."),
      ...axes.map((a, i) => row(`Dimension ${i + 1}: ${read.axes[i].size.toLocaleString("en-GB")}`, a)),
      row("Number type", type),
      WIDE.test(read.type) ? row("Order of bytes", bytes) : "",
      h("p", { class: "empty" }, `Compression: ${read.packing}. Levels: ${read.levels}.`),
      errors,
      h(
        "div",
        { class: "row-actions" },
        allFixed ? "" : h("button", { class: "btn outline small", type: "button", onclick: apply }, "Read it this way"),
        chosen.asDescribed ? "" : h("button", { class: "btn outline small", type: "button", title: "Use the description as it is written, with nothing put right", onclick: () => choose({ asDescribed: true }) }, "Exactly as described"),
        Object.keys(chosen).length === 0 ? "" : h("button", { class: "btn outline small", type: "button", onclick: () => choose(undefined) }, "Forget my choice"),
      ),
    );
  };

  const result = h("p", { class: "empty", "aria-live": "polite" });
  const damaged = h("ul", { class: "data-files" });
  const check = h("button", { class: "btn outline small", type: "button", onclick: () => void run() }, "Check more of its files");
  const run = async () => {
    const seen = problems.seen(source);
    const base = problems.baseOf(source);
    if (seen?.pieces === undefined || seen.made || base === undefined) return void (result.textContent = "The files of this image are not checked here.");
    check.disabled = true;
    damaged.replaceChildren();
    try {
      const [{ survey }, { storeFiles }] = await Promise.all([import("../sdk/examine.js"), import("../sdk/examined.js")]);
      surveyed = await survey(storeFiles(base, plain), seen, FILES_A_LEVEL, stop.signal, (done, all) => (result.textContent = `Checked ${done.toLocaleString("en-GB")} of ${all.toLocaleString("en-GB")} files.`));
      result.textContent = surveyText(surveyed);
      damaged.replaceChildren(...surveyed.damaged.slice(0, 50).map((p) => h("li", {}, told(p).what)));
    } catch (error) {
      if (!stop.signal.aborted) result.textContent = `The check stopped: ${(error as Error).message}`;
    }
    check.disabled = false;
  };

  const draw = () => {
    drawProblems();
    drawReading();
  };
  draw();
  const off = problems.onChange(draw);
  const report = () => copyText(dataReport(name, problems.baseOf(source) ?? source, problems.of(source), how(), surveyed), "The report");
  const close = showSheet(
    sheet(`Data of ${name}`, [list, reading, h("div", {}, h("h3", {}, "Its files"), h("div", { class: "row-actions" }, check), result, damaged)], [
      h("button", { class: "btn", type: "button", onclick: () => void report() }, "Copy a report"),
      h("button", { class: "btn primary", type: "button", onclick: () => close() }, "Done"),
    ]),
    () => {
      off();
      stop.abort();
    },
  );
}
