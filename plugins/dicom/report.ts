/** DICOM structured reports read as an indented list: each item's name and what it says. */
import type { DicomSet } from "@ngplatform/sdk/dicom";

export interface ReportLine {
  depth: number;
  name: string;
  value: string;
  /** How a measure was made from others ("Mean"), or another word about the item. */
  about: string[];
}

const meaning = (s: DicomSet | undefined, tag: number, top: DicomSet) => {
  const c = s?.items(tag)[0];
  return c === undefined ? "" : c.words(0x00080104, top) || c.text(0x00080100);
};
const date = (v: string) => v.replace(/^(\d{4})(\d\d)(\d\d)$/, "$1-$2-$3");
const time = (v: string) => v.replace(/^(\d\d)(\d\d)(\d\d)?.*$/, (_m, h, m, s) => [h, m, s].filter(Boolean).join(":"));

function valueOf(s: DicomSet, top: DicomSet): string {
  switch (s.text(0x0040a040)) {
    case "TEXT": return s.words(0x0040a160, top);
    case "CODE": return meaning(s, 0x0040a168, top);
    case "NUM": {
      const m = s.items(0x0040a300)[0];
      if (m === undefined) return meaning(s, 0x0040a301, top) || "not measured";
      const unit = m.items(0x004008ea)[0];
      const said = unit?.text(0x00080100) ?? "";
      return `${Number(m.number(0x0040a30a, "DS")?.toPrecision(6))}${said === "" || said === "1" ? "" : ` ${said === "[hnsf'U]" ? "HU" : said.replace(/^mm3$/, "mm³").replace(/^mm2$/, "mm²")}`}`;
    }
    case "PNAME": return s.words(0x0040a123, top).replace(/\^+/g, " ").trim();
    case "DATE": return date(s.text(0x0040a121));
    case "TIME": return time(s.text(0x0040a122));
    case "DATETIME": return `${date(s.text(0x0040a120).slice(0, 8))} ${time(s.text(0x0040a120).slice(8))}`.trim();
    case "UIDREF": return s.text(0x0040a124);
    case "SCOORD": case "SCOORD3D": return `${s.text(0x00700023).toLowerCase()} on the image, ${s.numbers(0x00700022, "FL").length / (s.text(0x0040a040) === "SCOORD3D" ? 3 : 2)} points`;
    case "IMAGE": case "COMPOSITE": case "WAVEFORM": {
      const r = s.items(0x00081199)[0];
      const segments = r?.numbers(0x0062000b, "US") ?? [];
      return segments.length > 0 ? `segment ${segments.join(", ")} of a segmentation file` : "an image";
    }
    default: return "";
  }
}

/** A report's items in order, those that only say of another ("mean", "left") beside it. */
export function readReport(top: DicomSet): ReportLine[] {
  const out: ReportLine[] = [];
  const walk = (s: DicomSet, depth: number): void => {
    const inside = s.items(0x0040a730);
    const about = inside.filter((x) => /^HAS (CONCEPT MOD|PROPERTIES)$/.test(x.text(0x0040a010)) && x.text(0x0040a040) === "CODE");
    // (A report about itself: what language it is in and who wrote it are lines of their own.)
    const own = depth === 0 ? [] : about;
    out.push({ depth, name: meaning(s, 0x0040a043, top) || (depth === 0 ? "Report" : ""), value: valueOf(s, top), about: own.map((x) => valueOf(x, top)).filter((v) => v !== "") });
    for (const x of inside) if (!own.includes(x)) walk(x, depth + 1);
  };
  walk(top, 0);
  return out;
}
