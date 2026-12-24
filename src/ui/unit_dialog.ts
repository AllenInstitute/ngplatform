/**
 * The question asked of an image whose file states no unit of length
 * (src/platform/image_units.ts): its unit, and the size of a voxel when the
 * file gives none.  Nothing is filled in beforehand, so no guess becomes a
 * length by pressing Enter.  Loaded the first time it is needed.
 */
import type { GivenUnit } from "../core/image_units.js";
import type { UnitQuestion } from "../platform/image_units.js";
import { h } from "./dom.js";
import { sheet, showSheet } from "./overlays.js";

/** The units offered, as OME-NGFF names them and as people write them. */
export const UNITS: [string, string][] = [
  ["nanometer", "nm"],
  ["micrometer", "µm"],
  ["millimeter", "mm"],
  ["centimeter", "cm"],
  ["meter", "m"],
];

const named = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** Asks; undefined when it is closed without an answer. */
export function askUnit(about: UnitQuestion): Promise<GivenUnit | undefined> {
  return new Promise((resolve) => {
    let answered = false;
    let close = () => {};
    const answer = (given: GivenUnit | undefined) => {
      if (answered) return;
      answered = true;
      close();
      resolve(given);
    };
    const { layer, voxel, given, n5, others } = about;
    const unit = h("select", { class: "text-input", "aria-label": "Unit" }, h("option", { value: "" }, "Choose…"), ...UNITS.map(([value, text]) => h("option", { value }, text)));
    if (given !== undefined) unit.value = given.unit;
    const sizes = voxel !== undefined ? [] : ["x", "y", "z"].map((axis, k) => {
      const input = h("input", { class: "text-input", type: "number", min: "0", step: "any", "aria-label": `Voxel size along ${axis}`, placeholder: k === 0 ? "" : "as x" });
      if (given?.voxel !== undefined) input.value = String(given.voxel[k]);
      return input;
    });
    const errors = h("p", { class: "form-errors", role: "alert" });
    const submit = () => {
      if (unit.value === "") return void (errors.textContent = "Choose a unit.");
      if (sizes.length === 0) return answer({ unit: unit.value });
      // An axis left empty is as long as x.
      const read = sizes.map((s) => (s.value.trim() === "" ? Number(sizes[0].value) : Number(s.value)));
      if (!read.every((v) => Number.isFinite(v) && v > 0)) return void (errors.textContent = "Give the size of a voxel, more than 0.");
      answer({ unit: unit.value, voxel: read as [number, number, number] });
    };
    const body = h(
      "form",
      { class: "stack" },
      h("p", { class: "empty" }, "Its file does not say, so no length in it can be shown. Your answer is remembered for this image in this browser. Change it later under the layer's data source."),
      h("p", { class: "empty" }, voxel !== undefined ? `The file gives voxels of ${voxel.join(" × ")}, with no unit.` : "It gives no voxel size either.", n5 ? " Neuroglancer reads an N5 image without a unit in nanometres." : ""),
      others.length > 0 ? h("p", { class: "empty" }, `Also for ${named(others)}: ${others.length === 1 ? "it has" : "they have"} no unit either, and ${others.length === 1 ? "lies" : "lie"} on it.`) : null,
      h("label", { class: "field" }, h("span", {}, "Unit"), unit),
      sizes.length > 0 ? h("div", { class: "field" }, h("span", {}, "Voxel size along x, y, z"), h("div", { class: "row unit-sizes" }, ...sizes)) : null,
      errors,
    );
    body.addEventListener("submit", (e) => {
      e.preventDefault();
      submit();
    });
    // Enter in a number answers.
    body.append(h("button", { type: "submit", hidden: true }));
    close = showSheet(
      sheet(`What unit is ${layer} in?`, [body], [
        h("button", { class: "btn", type: "button", onclick: () => answer(undefined) }, "Not now"),
        h("button", { class: "btn primary", type: "button", onclick: submit }, "Use it"),
      ]),
      () => answer(undefined),
    );
    unit.focus();
  });
}
