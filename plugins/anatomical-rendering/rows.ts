/**
 * Which rows of a picture the path tracer takes next.  A pass traces one row
 * in every `rows`, and `rows` changes as passes turn out slow or quick, so
 * the rows are taken by the samples they have had: the one with the fewest
 * is always in the next pass, and a picture is done when every row has had
 * its samples.
 */

/** The first row of the next pass, which takes every `rows`-th from it. */
export function nextRow(counts: ArrayLike<number>, rows: number): number {
  let least = 0;
  for (let y = 1; y < counts.length; ++y) if (counts[y] < counts[least]) least = y;
  return least % rows;
}

/** The samples every row has had, and the share of the rows that have had more. */
export function samplesHad(counts: ArrayLike<number>): number {
  let least = Infinity;
  let more = 0;
  for (let y = 0; y < counts.length; ++y) {
    if (counts[y] < least) {
      least = counts[y];
      more = y;
    } else if (counts[y] > least) ++more;
  }
  return counts.length === 0 ? 0 : least + more / counts.length;
}
