/**
 * Values along bundles as tables: written and read as pyAFQ writes them
 * (a row for each point along each bundle of each person: `tractID`,
 * `nodeID`, a column a measure, `subjectID`), and people's profiles
 * brought together by group.
 */
import { csv } from "@ngplatform/sdk/format";
import { cellText, parseTable, type TableColumn } from "@ngplatform/sdk/table";

export interface PersonProfile {
  tract: string;
  person: string;
  measure: string;
  /** By point along the bundle, from its start. */
  values: Float64Array;
  /** The spread of the bundle's own streamlines there, where it was measured here. */
  sd?: Float64Array;
  /** The people it is counted with, where the file says. */
  group?: string;
}

const plain = (title: string) => title.toLowerCase().replace(/[\s_-]+/g, "");
/** Columns that are not measures ("column 1": one without a title, as pandas writes its row numbers). */
const OTHER = new Set(["column1", "unnamed:0", "index", "sessionid", "session", "run", "site"]);

export function profileCsv(profiles: PersonProfile[]): string {
  const measures = [...new Set(profiles.map((p) => p.measure))];
  const groups = profiles.some((p) => p.group);
  const people = new Map<string, PersonProfile[]>();
  for (const p of profiles) {
    const key = JSON.stringify([p.tract, p.person]);
    people.set(key, [...(people.get(key) ?? []), p]);
  }
  const rows: (string | number)[][] = [["tractID", "nodeID", ...measures, "subjectID", ...(groups ? ["group"] : [])]];
  for (const all of people.values()) {
    const of = measures.map((m) => all.find((p) => p.measure === m));
    const n = Math.max(...all.map((p) => p.values.length));
    for (let k = 0; k < n; ++k) {
      rows.push([all[0].tract, k, ...of.map((p) => (p !== undefined && Number.isFinite(p.values[k]) ? p.values[k] : "")), all[0].person, ...(groups ? [all.find((p) => p.group)?.group ?? ""] : [])]);
    }
  }
  return csv(rows);
}

/** The profiles in a table; an error says what it lacks. `name`: the person, where the table names none. */
export function readProfiles(name: string, text: string): PersonProfile[] {
  const table = parseTable(name, text);
  const find = (...names: string[]) => table.columns.find((c) => names.includes(plain(c.title)));
  const [tract, node, person, group] = [find("tractid", "tract", "bundle"), find("nodeid", "node"), find("subjectid", "subject", "participantid", "person"), find("group")];
  if (tract === undefined || node === undefined || node.kind === "text") throw new Error("it needs the columns tractID and nodeID, and one for each measure");
  const measures = table.columns.filter((c): c is Extract<TableColumn, { kind: "number" }> => c.kind === "number" && ![tract, node, person, group].includes(c) && !OTHER.has(plain(c.title)));
  if (measures.length === 0) throw new Error("it has no column of numbers besides the bundles, points and people");
  const found = new Map<string, { tract: string; person: string; group?: string; rows: [node: number, row: number][] }>();
  for (let r = 0; r < table.rows; ++r) {
    const who = person === undefined ? name : cellText(person, r);
    const at = Number(cellText(node, r));
    if (!Number.isInteger(at) || at < 0 || at > 100_000) throw new Error(`row ${r + 1}: nodeID has to be a whole number from 0`);
    const key = JSON.stringify([cellText(tract, r), who]);
    let p = found.get(key);
    if (p === undefined) found.set(key, (p = { tract: cellText(tract, r), person: who, ...(group === undefined ? {} : { group: cellText(group, r) }), rows: [] }));
    p.rows.push([at, r]);
  }
  return [...found.values()].flatMap(({ rows, ...who }) => {
    const nodes = rows.reduce((m, [k]) => Math.max(m, k + 1), 0);
    if (new Set(rows.map(([k]) => k)).size !== rows.length) throw new Error(`${who.tract} of ${who.person} has a point twice: keep one session a person`);
    return measures.map((c) => {
      const values = new Float64Array(nodes).fill(NaN);
      for (const [k, r] of rows) values[k] = c.values[r];
      return { ...who, measure: c.title, values };
    });
  });
}

export interface GroupProfile {
  mean: Float64Array;
  /** Between the people (n - 1); NaN for one. */
  sd: Float64Array;
  people: number;
}

/** People's profiles as one: each point's mean over those who have a value there. */
export function together(profiles: PersonProfile[]): GroupProfile {
  const n = Math.max(0, ...profiles.map((p) => p.values.length));
  const [mean, sd] = [new Float64Array(n), new Float64Array(n)];
  for (let k = 0; k < n; ++k) {
    const all = profiles.map((p) => p.values[k]).filter(Number.isFinite);
    mean[k] = all.length === 0 ? NaN : all.reduce((a, b) => a + b, 0) / all.length;
    sd[k] = all.length < 2 ? NaN : Math.sqrt(all.reduce((s, v) => s + (v - mean[k]) ** 2, 0) / (all.length - 1));
  }
  return { mean, sd, people: new Set(profiles.map((p) => p.person)).size };
}
