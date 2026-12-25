/** Networks from files on this computer: tables (CSV, TSV, Parquet, Arrow), JSON, JSON lines and GraphML. */
import { type ObjectTable, tableOf } from "@ngplatform/sdk/table";
import { readTable } from "@ngplatform/sdk/table_files";
import { readFeather } from "@ngplatform/sdk/feather";
import { guessId, guessLinks, isLinks, type NetworkData, network, pointsOnly } from "./network.js";

export const NETWORK_FILES = ".csv,.tsv,.txt,.parquet,.arrow,.feather,.ipc,.json,.ndjson,.jsonl,.graphml,.xml";

/** What a file holds: tables, not yet said which column is what. */
export interface Tables {
  links?: ObjectTable;
  points?: ObjectTable;
  /** Taken for links only because it has two columns or more: beside a table of links, it is one of points. */
  unsure?: boolean;
}

const MOST_TEXT = 500e6;

type Row = Record<string, unknown>;

/** Rows of named values as a table; a value one row lacks is empty there. */
export function rowsTable(name: string, rows: Row[]): ObjectTable {
  const titles = new Set<string>();
  for (const r of rows) for (const k in r) titles.add(k);
  return tableOf(name, rows.length, [...titles].map((title) => ({ title, values: rows.map((r) => r[title] ?? null) })));
}

const isRows = (v: unknown): v is Row[] => Array.isArray(v) && v.length > 0 && v.every((r) => typeof r === "object" && r !== null && !Array.isArray(r));

/** `{nodes, links}` as d3, networkx, Cytoscape and Gephi's JSON write it, or rows alone. */
export function jsonTables(name: string, value: unknown): Tables {
  if (isRows(value)) return oneTable(rowsTable(name, value));
  if (typeof value !== "object" || value === null) throw new Error("it holds no list of links or points");
  let o = value as Row;
  if (typeof o.elements === "object" && o.elements !== null) o = o.elements as Row;
  if (typeof o.graph === "object" && o.graph !== null && !("nodes" in o)) o = o.graph as Row;
  // Cytoscape keeps an element's values in `data`.
  const flat = (rows: unknown): Row[] | undefined => (isRows(rows) ? rows.map((r) => (typeof r.data === "object" && r.data !== null ? { ...(r.data as Row) } : r)) : undefined);
  const nodes = flat(o.nodes ?? o.points ?? o.vertices);
  const links = flat(o.links ?? o.edges ?? o.relationships);
  if (nodes === undefined && links === undefined) throw new Error("it has no nodes or links");
  let points = nodes && rowsTable(name, nodes);
  // d3 may give a link's ends as the nodes' places in the list.
  if (points !== undefined && links !== undefined && !points.columns.some((c) => c.title === "id")) {
    const ends = links.flatMap((l) => [l.source, l.target]);
    const names = new Set(nodes!.map((n) => String(n[points!.column(guessId(points!))!.title])));
    if (ends.every((e) => Number.isInteger(e)) && !ends.every((e) => names.has(String(e)))) points = tableOf(name, points.rows, [{ title: "id", values: nodes!.map((_, i) => i) }, ...points.columns.map((c) => ({ title: c.title, values: nodes!.map((n) => n[c.title] ?? null) }))]);
  }
  return { ...(points && { points }), ...(links && { links: rowsTable(`${name} links`, links) }) };
}

const entity = (s: string) =>
  s.replace(/&(lt|gt|amp|quot|apos|#(\d+)|#x([0-9a-f]+));/gi, (_, n: string, dec?: string, hex?: string) =>
    dec ? String.fromCodePoint(Number(dec)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : ({ lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" } as Record<string, string>)[n.toLowerCase()],
  );

/** A GraphML file's first graph, with every value of its nodes and edges; places are not needed. */
export function graphmlTables(name: string, text: string): Tables {
  const attrs = (tag: string) => new Map([...tag.matchAll(/([\w.:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)].map((m) => [m[1], entity(m[3] ?? m[4])]));
  const titles = new Map([...text.matchAll(/<key\b([^>]*)>/g)].map((m) => attrs(m[1])).map((a) => [a.get("id") ?? "", a.get("attr.name") ?? a.get("id") ?? ""]));
  const all = (what: string, first: (a: Map<string, string>) => Row) =>
    [...text.matchAll(new RegExp(`<${what}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${what}>)`, "g"))].map((m) => {
      const row = first(attrs(m[1]));
      for (const d of (m[2] ?? "").matchAll(/<data\b([^>]*)>([\s\S]*?)<\/data>/g)) row[titles.get(attrs(d[1]).get("key") ?? "") ?? ""] = entity(d[2].trim());
      return row;
    });
  const nodes = all("node", (a) => ({ id: a.get("id") }));
  if (nodes.length === 0) throw new Error("it has no nodes");
  const edges = all("edge", (a) => ({ source: a.get("source"), target: a.get("target") }));
  return { points: rowsTable(name, nodes), ...(edges.length > 0 && { links: rowsTable(`${name} links`, edges) }) };
}

/** A table alone: of links when its columns say so, or when it has no place of its own and two columns that could be. */
function oneTable(table: ObjectTable): Tables {
  if (isLinks(table)) return { links: table };
  return table.place !== undefined || table.columns.length < 2 ? { points: table } : { links: table, unsure: true };
}

export async function readTables(file: File): Promise<Tables> {
  const name = file.name.replace(/\.[^.]+$/, "");
  const kind = /\.([^.]+)$/.exec(file.name)?.[1].toLowerCase() ?? "";
  if (["arrow", "feather", "ipc"].includes(kind)) {
    const { columns, rows } = readFeather(new Uint8Array(await file.arrayBuffer()));
    return oneTable(tableOf(name, rows, columns.map((c) => ({ title: c.name, values: c.names === undefined ? c.values : Array.from(c.values, (v) => c.names![v] ?? null) }))));
  }
  if (["json", "ndjson", "jsonl", "graphml", "xml"].includes(kind)) {
    if (file.size > MOST_TEXT) throw new Error(`it is ${Math.round(file.size / 1e6)} MB of text, more than the browser reads at once: save it as Parquet or Arrow`);
    const text = await file.text();
    if (kind === "graphml" || kind === "xml") return graphmlTables(name, text);
    if (kind !== "json") return jsonTables(name, text.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l)));
    return jsonTables(name, JSON.parse(text));
  }
  return oneTable(await readTable(file));
}

/** Several files as one network's tables: at most one of links and one of points. */
export function together(found: Tables[]): Tables {
  const out: Tables = {};
  const sure = found.some((t) => t.links !== undefined && t.unsure !== true);
  for (const one of found) {
    const t: Tables = sure && one.unsure === true ? { points: one.links } : one;
    for (const k of ["links", "points"] as const) {
      if (t[k] === undefined) continue;
      if (out[k] !== undefined) throw new Error(k === "links" ? "two of the files are tables of links: choose one, and one of points" : "two of the files are tables of points: choose one, and one of links");
      out[k] = t[k];
    }
    if (t.unsure === true) out.unsure = true;
  }
  return out;
}

/** The network the tables most likely mean. */
export function guess({ links, points }: Tables): NetworkData {
  if (links === undefined) {
    if (points === undefined) throw new Error("there is no table in it");
    return pointsOnly(points);
  }
  const ends = guessLinks(links);
  if (ends === undefined) throw new Error("a table of links needs two columns, for the two ends");
  return network(points?.name ?? links.name, links, { ...ends, ...(points && { id: guessId(points) }) }, points);
}
