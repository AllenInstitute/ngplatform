/** The DICOM panel: an archive to search, and reports to read. */
import type { PlatformContext } from "@ngplatform/sdk";
import { isDicom, readDicom } from "@ngplatform/sdk/dicom";
import { button, card, downloadBlob, el, emptyState, field, region, safeFileName, select, statusLine } from "@ngplatform/sdk/dom";
import { makeRecord, saveRecord } from "@ngplatform/sdk/record";
import type { Series, Study } from "./archive.js";
import { readReport, type ReportLine } from "./report.js";
import { type ArchiveSession, archiveUrl } from "./session.js";

const STACK = { class: "stack" };
const KINDS: [string, string][] = [["", "Any kind"], ["CT", "CT"], ["MR", "MR"], ["PT", "PET"], ["NM", "Nuclear medicine"], ["US", "Ultrasound"], ["SEG", "Segmentation"], ["RTSTRUCT", "Radiotherapy outlines"], ["SR", "Report"]];

const input = (type: string, label: string, value: string, attrs: Record<string, unknown> = {}) => el("input", { type, value, "aria-label": label, spellcheck: "false", ...attrs });
const enter = (inputs: HTMLElement[], run: () => void) => inputs.forEach((i) => i.addEventListener("keydown", (e) => (e as KeyboardEvent).key === "Enter" && run()));

/** Asks for files with the system's picker. */
function pick(multiple: boolean, then: (files: File[]) => void): void {
  const i = el("input", { type: "file", multiple });
  i.addEventListener("change", () => i.files !== null && i.files.length > 0 && then([...i.files]));
  i.click();
}

export function renderPanel(ctx: PlatformContext, session: ArchiveSession, host: HTMLElement): () => void {
  const status = statusLine();
  const where = region(() => wherePart(session), STACK);
  const search = region(() => searchPart(session), STACK);
  const found = region(() => foundPart(session), STACK);
  const stop = button("Stop", () => session.stop());
  const archive = card("dicom.archive", "Archive", { open: true, info: "A hospital's or lab's store of scans that answers over DICOMweb, such as Orthanc or dcm4chee. What is read from it stays in this browser, for this visit." }, where, search, el("div", { class: "row" }, status, stop), found);
  const reports = new Reports(ctx);
  session.onReports = (files) => void reports.add(files);
  host.append(el("div", STACK, archive, card("dicom.reports", "Reports", { open: true, info: "DICOM structured reports: findings and measures as a list. Those in a folder you opened are here by themselves." }, reports.element)));

  const sync = () => {
    where.update([session.place, session.hosts(), session.wantsSignIn, session.signedIn()]);
    search.update([session.place === undefined]);
    search.hidden = session.place === undefined;
    found.update([session.found, session.more, session.found?.length]);
    for (const e of found.querySelectorAll<HTMLElement & { renew?(): void }>("[data-study]")) e.renew?.();
    stop.hidden = session.busy === undefined;
    if (session.busy !== undefined) status.progress(session.busy);
    else if (session.problem !== undefined) status.error(session.problem);
    else if (session.said !== undefined) status.progress(session.said);
    else status.clear();
  };
  sync();
  const offs = [session.onChanged(sync), ctx.hosts.onChanged(sync), ctx.viewer.onLayersChanged(() => void reports.look())];
  void reports.look();
  return () => {
    offs.forEach((off) => off());
    session.onReports = undefined;
  };
}

// -------------------------------------------------------------- archive

function wherePart(session: ArchiveSession): Node[] {
  const { place } = session;
  const out: Node[] = [];
  const hosts = session.hosts();
  if (hosts.length > 0) out.push(el("div", { class: "row" }, ...hosts.map((name) => button(place !== undefined && "host" in place && place.host === name ? `Through ${name} ✓` : `Through ${name}`, () => session.use({ host: name }), `The archive ${name} stands in front of`))));
  const address = input("text", "Address of the archive", place !== undefined && "url" in place ? place.url : "", { placeholder: "https://…/dicom-web" });
  const go = () => {
    const url = archiveUrl(address.value);
    if (url === undefined) session.ctx.ui.toast("That is not an address.", "error");
    else {
      session.use({ url });
      void session.find();
    }
  };
  enter([address], go);
  out.push(field("Address", el("div", { class: "row" }, address, button("Use", go))));
  if (session.wantsSignIn) {
    const name = input("text", "Your name there", "", { autocomplete: "username", placeholder: "Name" });
    const secret = input("password", "Password or token", "", { autocomplete: "current-password", placeholder: "Password or token" });
    const sign = () => {
      session.signIn(name.value.trim(), secret.value);
      void session.find();
    };
    enter([name, secret], sign);
    out.push(field("Sign in", el("div", { class: "row" }, name, secret, button("Sign in", sign)), "Leave the name empty for a token. It is kept until you close this tab."));
  } else if (session.signedIn()) out.push(el("div", { class: "row" }, el("span", { class: "hint" }, "Signed in, until this tab is closed."), el("span", { class: "spacer" }), button("Sign out", () => session.signOut())));
  return out;
}

function searchPart(session: ArchiveSession): Node[] {
  const s = session.search;
  const patient = input("text", "Patient's name", s.patient ?? "", { placeholder: "Any part of the name" });
  const id = input("text", "Patient's number", s.patientId ?? "", { placeholder: "Whole number" });
  const from = input("date", "From", s.from ?? "");
  const to = input("date", "To", s.to ?? "");
  const kind = select(KINDS, s.kind ?? "", () => {}, "Kind of scan");
  const go = () => {
    session.search = { patient: patient.value, patientId: id.value, from: from.value, to: to.value, kind: kind.value };
    void session.find();
  };
  enter([patient, id, from, to], go);
  return [
    field("Patient", el("div", { class: "row" }, patient, id)),
    field("Dates", el("div", { class: "row" }, from, to)),
    field("Kind", el("div", { class: "row" }, kind, button("Search", go, undefined, "btn primary small"))),
    el("div", { class: "row" }, button("Send files…", () => pick(true, (files) => void sendDicom(session, files)), "Sends DICOM files to the archive: a segmentation or report you saved here, say")),
  ];
}

async function sendDicom(session: ArchiveSession, files: File[]): Promise<void> {
  const other = (await Promise.all(files.map(async (f) => ((await isDicom(f)) ? undefined : f.name)))).filter((n) => n !== undefined);
  if (other.length > 0) session.ctx.ui.toast(`Not a DICOM file: ${other.slice(0, 3).join(", ")}${other.length > 3 ? "…" : ""}. Nothing was sent.`, "error");
  else await session.send(files);
}

function foundPart(session: ArchiveSession): Node[] {
  const { found } = session;
  if (found === undefined) return [];
  if (found.length === 0) return [el("p", { class: "hint" }, "Nothing found.")];
  return [
    ...found.map((s) => studyPart(session, s)),
    ...(session.more ? [el("div", { class: "row" }, button("More", () => void session.find(true)))] : []),
  ];
}

function studyPart(session: ArchiveSession, study: Study): HTMLElement {
  const inside = region((key: [Series[] | undefined]) => (key[0] === undefined ? [] : seriesPart(session, study, key[0])), STACK);
  const box = el(
    "details",
    { class: "dicom-study", "data-study": study.uid },
    el("summary", {}, el("span", {}, study.patient || study.patientId || "No name"), " ", el("span", { class: "faint" }, [study.date, study.kinds.join(" "), study.description, study.images === undefined ? "" : `${study.images} images`].filter((v) => v !== "").join(" · "))),
    inside,
  );
  const renew = () => inside.update([session.series.get(study.uid)]);
  box.addEventListener("toggle", () => box.open && void session.list(study.uid));
  renew();
  return Object.assign(box, { renew });
}

function seriesPart(session: ArchiveSession, study: Study, series: Series[]): Node[] {
  const picks = series.map((s) => {
    const tick = el("input", { type: "checkbox" });
    tick.addEventListener("change", () => (open.disabled = !picks.some((p) => p.tick.checked)));
    return { s, tick, row: el("label", { class: "row" }, tick, el("span", {}, `${s.number ?? ""} ${s.description || "No description"}`.trim()), el("span", { class: "spacer" }), el("span", { class: "faint" }, `${s.kind}${s.images === undefined ? "" : `, ${s.images}`}`)) };
  });
  const open = button("Open", () => void session.open(study, picks.filter((p) => p.tick.checked).map((p) => p.s)), "Those ticked. A segmentation is best opened with its scan.");
  open.disabled = true;
  return [...picks.map((p) => p.row), el("div", { class: "row" }, open)];
}

// -------------------------------------------------------------- reports

interface Report {
  name: string;
  from: string;
  lines: ReportLine[];
}

class Reports {
  private readonly added: Report[] = [];
  private inFolders: Report[] = [];
  private seen = "";
  private shown = 0;
  private readonly view = region((key: [string[], number]) => this.draw(key[0], key[1]), STACK);
  readonly element = el("div", STACK, this.view, el("div", { class: "row" }, button("Open a report…", () => pick(true, (files) => void this.add(files)))));

  constructor(private readonly ctx: PlatformContext) {
    this.sync();
  }

  private all = (): Report[] => [...this.added, ...this.inFolders];
  private sync = () => this.view.update([this.all().map((r) => `${r.name}\n${r.from}`), Math.min(this.shown, this.all().length - 1)]);

  async add(files: File[]): Promise<void> {
    for (const f of files) {
      try {
        if (!(await isDicom(f))) throw new Error("it is not a DICOM file");
        const { set } = await readDicom(f);
        if (set.text(0x00080060) !== "SR") throw new Error("it holds no report");
        this.added.unshift({ name: set.words(0x0008103e) || "Report", from: f.name, lines: readReport(set) });
        this.shown = 0;
      } catch (e) {
        this.ctx.ui.toast(`${f.name}: ${(e as Error).message}.`, "error");
      }
    }
    this.sync();
  }

  /** The reports in what is open from this computer. */
  async look(): Promise<void> {
    const found = await this.ctx.workspace.local.dicomReports();
    const key = found.map((r) => `${r.from}/${r.file.name}/${r.file.size}`).join("\n");
    if (key === this.seen) return;
    this.seen = key;
    const read = await Promise.all(found.map(async (r) => ({ name: r.name, from: r.from, lines: await readDicom(r.file).then(({ set }) => readReport(set), () => []) })));
    if (key !== this.seen) return;
    this.inFolders = read.filter((r) => r.lines.length > 0);
    this.sync();
  }

  private draw(names: string[], shown: number): Node[] {
    const report = this.all()[shown];
    if (report === undefined) return [emptyState("No report is open.")];
    const line = (l: ReportLine) =>
      el("div", { class: "dicom-line", style: `padding-left:${l.depth * 10}px` }, el("span", { class: "faint" }, [l.name, ...l.about].filter((v) => v !== "").join(", ")), ...(l.value === "" ? [] : [" ", el("span", {}, l.value)]));
    return [
      ...(names.length > 1 ? [select(names.map((n, i) => [String(i), n.replace("\n", " · ")]), String(shown), (v) => ((this.shown = Number(v)), this.sync()), "Report")] : [el("span", { class: "hint" }, `${report.name} · ${report.from}`)]),
      el("div", { class: "dicom-report", tabindex: "0", role: "region", "aria-label": "The report" }, ...report.lines.map(line)),
      el("div", { class: "row" }, button("Save as text", () => {
        const name = `${safeFileName(report.name, "report")}.txt`;
        downloadBlob(new Blob([reportText(report.lines)], { type: "text/plain" }), name);
        void saveRecord(this.ctx, makeRecord(this.ctx, { tool: "DICOM: report as text", settings: { report: report.name, read_from: report.from } }), name);
      })),
    ];
  }
}

export const reportText = (lines: ReportLine[]): string => lines.map((l) => `${"  ".repeat(l.depth)}${[l.name, ...l.about].filter((v) => v !== "").join(", ")}${l.value === "" ? "" : `: ${l.value}`}\n`).join("");
