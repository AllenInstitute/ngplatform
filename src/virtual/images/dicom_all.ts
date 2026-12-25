/** Everything in some DICOM files that opens as a volume: scans, segmentations and radiotherapy outlines; and the reports among them. */
import type { DicomFile } from "./dicom_file.js";
import { LABEL_MAP, OUTLINES, readOutlines, readSegmentation, SEGMENTATION } from "./dicom_labels.js";
import { type DicomVolume, readSeries, shortId } from "./dicom_series.js";

export interface AllDicom {
  volumes: DicomVolume[];
  refused: string[];
  /** Structured reports: the path of each, and what it calls itself. */
  reports: { path: string; name: string }[];
}

/** `only`: the one volume with this id. */
export async function readAll(files: Iterable<[string, Blob]>, only?: string): Promise<AllDicom> {
  const list = [...files];
  const { volumes: scans, refused, others } = await readSeries(list);
  const volumes = [...scans];
  const reports: AllDicom["reports"] = [];
  const nameOf = ({ set: s }: DicomFile, other: string) => [s.number(0x00200011, "IS"), s.words(0x30060002) || s.words(0x0008103e) || s.words(0x00700080) || other].filter((v) => v !== undefined).join(" ");
  others.sort((a, b) => (a.path < b.path ? -1 : 1));
  for (const { file, path } of others) {
    const kind = file.set.text(0x00080016);
    const id = (i: number) => shortId(`${file.set.text(0x00080018) || path}|${i}`);
    try {
      if (kind === SEGMENTATION || kind === LABEL_MAP) volumes.push(...(await readSegmentation(file, path, id, nameOf(file, "Segmentation"))));
      else if (kind === OUTLINES) volumes.push(...readOutlines(file, path, scans, id, nameOf(file, "Outlines")));
      else if (file.set.text(0x00080060) === "SR") reports.push({ path, name: nameOf(file, "Report") });
    } catch (e) {
      refused.push(`${path}: ${(e as Error).message}`);
    }
  }
  return { volumes: only === undefined ? volumes : volumes.filter((v) => v.id === only), refused, reports };
}
