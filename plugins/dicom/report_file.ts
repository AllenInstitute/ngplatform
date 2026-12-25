/**
 * Measures of a segmentation's segments as a DICOM structured report: an
 * Imaging Measurement Report (PS3.16, template 1500), a group of measures
 * for each segment, which it names in the segmentation file.
 */
import type { DicomSource } from "@ngplatform/sdk/dicom";
import { type MadeFile, madeFrom } from "./made_from.js";
import { referenced, SEGMENTATION_CLASS } from "./segmentation_file.js";
import { type Code, coded, dicomFile, type Elements, newUid } from "./write.js";

export const REPORT_CLASS = "1.2.840.10008.5.1.4.1.1.88.22";

export interface SegmentMeasures {
  /** The segment's number in the segmentation file. */
  segment: number;
  name: string;
  /** mm³. */
  volume: number;
  /** Of the scan's values in it, where the scan was read. */
  values?: { mean: number; sd: number; min: number; max: number };
}

const dcm = (value: string, meaning: string): Code => ({ value, scheme: "DCM", meaning });
const sct = (value: string, meaning: string): Code => ({ value, scheme: "SCT", meaning });

type Item = Elements;
const item = (relation: string, type: string, name: Code, rest: Elements): Item => [[0x0040a010, "CS", relation === "" ? undefined : relation], [0x0040a040, "CS", type], [0x0040a043, "SQ", coded(name)], ...rest];
const container = (relation: string, name: Code, inside: Item[], template?: string): Item =>
  item(relation, "CONTAINER", name, [[0x0040a050, "CS", "SEPARATE"], [0x0040a504, "SQ", template === undefined ? undefined : [[[0x00080105, "CS", "DCMR"], [0x0040db00, "CS", template]]]], [0x0040a730, "SQ", inside.length === 0 ? undefined : inside]]);
const code = (relation: string, name: Code, value: Code, inside?: Item[]) => item(relation, "CODE", name, [[0x0040a168, "SQ", coded(value)], [0x0040a730, "SQ", inside]]);
const words = (relation: string, name: Code, value: string) => item(relation, "TEXT", name, [[0x0040a160, "UT", value]]);
const uid = (relation: string, name: Code, value: string) => item(relation, "UIDREF", name, [[0x0040a124, "UI", value]]);
const number = (name: Code, value: number, unit: Code, derivation?: Code) =>
  item("CONTAINS", "NUM", name, [
    [0x0040a300, "SQ", [[[0x004008ea, "SQ", coded(unit)], [0x0040a30a, "DS", value]]]],
    [0x0040a730, "SQ", derivation === undefined ? undefined : [code("HAS CONCEPT MOD", dcm("121401", "Derivation"), derivation)]],
  ]);

/** What a scan's values are, and their unit. */
function valuesOf(modality: string): [Code, Code] {
  if (modality === "CT") return [dcm("112031", "Attenuation Coefficient"), { value: "[hnsf'U]", scheme: "UCUM", meaning: "Hounsfield unit" }];
  const none: Code = { value: "1", scheme: "UCUM", meaning: "no units" };
  return [modality === "MR" ? dcm("110852", "MR signal intensity") : { value: "VALUE", scheme: "99NGP", meaning: "Image value" }, none];
}

export function reportFile(source: DicomSource, segmentation: MadeFile, measures: SegmentMeasures[], description: string): MadeFile {
  const { elements, sopInstance, series } = madeFrom(source, REPORT_CLASS, "SR", description, 302);
  const study = elements.find((e) => e[0] === 0x0020000d)![2] as string;
  const [quantity, unit] = valuesOf(source.modality);
  const scan = [...new Map(source.slices.flatMap((s) => (s === undefined ? [] : [[s.sopInstance, s] as const]))).values()];
  const root = container("", dcm("126000", "Imaging Measurement Report"), [
    code("HAS CONCEPT MOD", dcm("121049", "Language of Content Item and Descendants"), { value: "en", scheme: "RFC5646", meaning: "English" }),
    code("HAS OBS CONTEXT", dcm("121005", "Observer Type"), dcm("121007", "Device")),
    uid("HAS OBS CONTEXT", dcm("121012", "Device Observer UID"), newUid()),
    words("HAS OBS CONTEXT", dcm("121013", "Device Observer Name"), "ngplatform"),
    code("HAS CONCEPT MOD", dcm("121058", "Procedure reported"), sct("363679005", "Imaging procedure")),
    container("CONTAINS", dcm("111028", "Image Library"), []),
    container("CONTAINS", dcm("126010", "Imaging Measurements"), measures.map((m) => container("CONTAINS", dcm("125007", "Measurement Group"), [
      words("HAS OBS CONTEXT", dcm("112039", "Tracking Identifier"), m.name),
      uid("HAS OBS CONTEXT", dcm("112040", "Tracking Unique Identifier"), newUid()),
      code("CONTAINS", dcm("121071", "Finding"), sct("85756007", "Tissue")),
      item("CONTAINS", "IMAGE", dcm("121191", "Referenced Segment"), [[0x00081199, "SQ", [[[0x00081150, "UI", SEGMENTATION_CLASS], [0x00081155, "UI", segmentation.sopInstance], [0x0062000b, "US", m.segment]]]]]),
      uid("CONTAINS", dcm("121232", "Source series for segmentation"), source.series),
      number(sct("118565006", "Volume"), m.volume, { value: "mm3", scheme: "UCUM", meaning: "cubic millimeter" }),
      ...(m.values === undefined ? [] : [
        number(quantity, m.values.mean, unit, sct("373098007", "Mean")),
        number(quantity, m.values.sd, unit, sct("386136009", "Standard Deviation")),
        number(quantity, m.values.min, unit, sct("255605001", "Minimum")),
        number(quantity, m.values.max, unit, sct("56851009", "Maximum")),
      ]),
    ], "1411"))),
  ], "1500");
  const file = dicomFile([
    ...elements,
    [0x00081111, "SQ", []], [0x0040a372, "SQ", []],
    [0x0040a491, "CS", "COMPLETE"], [0x0040a493, "CS", "UNVERIFIED"],
    [0x0040a375, "SQ", [[[0x0020000d, "UI", study], [0x00081115, "SQ", [
      [[0x0020000e, "UI", segmentation.series], [0x00081199, "SQ", referenced([segmentation])]],
      ...(scan.length === 0 ? [] : [[[0x0020000e, "UI", source.series], [0x00081199, "SQ", referenced(scan)]] as Elements]),
    ]]]]],
    ...root,
  ]);
  return { sopClass: REPORT_CLASS, sopInstance, series, file };
}
