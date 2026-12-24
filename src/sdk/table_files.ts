/**
 * Tables of objects read from files on this computer: CSV (commas, tabs or
 * semicolons) and Parquet.
 *
 *     import { readTable, TABLE_FILES } from "@ngplatform/sdk/table_files";
 */
import { type ObjectTable, parseTable, tableOf } from "./table.js";

/** For a file chooser's `accept`. */
export const TABLE_FILES = ".csv,.tsv,.txt,.parquet,text/csv";

/** A text longer than this is more than a browser holds as one. */
const MOST_TEXT = 500e6;

export async function readTable(file: File): Promise<ObjectTable> {
  const name = file.name.replace(/\.(csv|tsv|txt|parquet)$/i, "");
  if (/\.parquet$/i.test(file.name)) return readParquet(name, file);
  if (file.size > MOST_TEXT) throw new Error(`it is ${Math.round(file.size / 1e6)} MB of text, more than the browser reads at once: save it as Parquet, which is smaller and quicker`);
  return parseTable(name, await file.text());
}

async function readParquet(name: string, file: Blob): Promise<ObjectTable> {
  const [{ parquetMetadataAsync, parquetRead, parquetSchema }, { compressors }] = await Promise.all([import("hyparquet/src/index.js"), import("hyparquet-compressors")]);
  const buffer = { byteLength: file.size, slice: (start: number, end?: number) => file.slice(start, end).arrayBuffer() };
  const metadata = await parquetMetadataAsync(buffer);
  const rows = Number(metadata.num_rows);
  const titles: string[] = parquetSchema(metadata).children.map((c: { element: { name: string } }) => c.element.name);
  const values = new Map<string, unknown[]>(titles.map((t) => [t, new Array<unknown>(rows).fill(null)]));
  await parquetRead({
    file: buffer,
    metadata,
    compressors,
    onChunk: ({ columnName, columnData, rowStart }: { columnName: string; columnData: ArrayLike<unknown>; rowStart: number }) => {
      const column = values.get(columnName);
      if (column !== undefined) for (let i = 0; i < columnData.length; ++i) column[rowStart + i] = columnData[i];
    },
  });
  // The index pandas writes when it has no name is a count of the rows, not a column of theirs.
  return tableOf(name, rows, titles.filter((t) => !/^__index_level_\d+__$/.test(t)).map((title) => ({ title, values: values.get(title)! })));
}
