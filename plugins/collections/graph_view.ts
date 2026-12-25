/**
 * The Collections panel's drawing of how its images are joined, laid out for
 * a narrow column: for each space (coordinate system) the images joined to
 * it, one a row, a line from each to a trunk on the right that runs down
 * into the space's box below them, and what the transform does written on the
 * line ("moved 12.1 mm" above it, "turned 12.0°, scaled 0.95" below).  A
 * space joined to another has that link in a row under it, with an arrow in
 * the gutter to the other.  Images joined to no space come last.  A space
 * with more than `SHOWN` images shows the first few and a "+N more" box that
 * opens it; the Members list has every one.
 *
 * Each image, link and space is a box that can be pressed; `nextBox` moves
 * the keyboard's focus between them.  Pure functions, no DOM: the panel
 * draws them.  Tested in ./tests.
 */

/** What the graph shows: the spaces, the images (by the ids, names and own systems a transform may name them by) and the transforms. */
export interface GraphInput {
  systems: { id: string; name?: string; note?: string }[];
  members: { name: string; keys: string[]; warped?: boolean; hidden?: boolean }[];
  /** `key` names the link; `words`: what it does, a few words each (none: nothing). */
  links: { key: string; input: string; output: string; words: string[] }[];
}

export interface GraphBox {
  /** Unique in the layout, and kept across redraws (the focus follows it). */
  key: string;
  kind: "system" | "member" | "link" | "more";
  x: number;
  y: number;
  w: number;
  h: number;
  /** The text shown: a name (or a link's first words), and a second line. */
  lines: [string, string?];
  /** The accessible name: "image brain.ome.zarr, in MNI". */
  label: string;
  /** The full text, for the hover title. */
  title: string;
  /** The space (a space's box; the one a row belongs to), the image, or the link's key. */
  system?: string;
  member?: string;
  link?: string;
  /** The group a "more" box opens or closes. */
  group?: string;
  warped?: boolean;
  hidden?: boolean;
}

export interface GraphLayout {
  width: number;
  height: number;
  boxes: GraphBox[];
  /** The links' lines, by the link they are of (none: the trunk they share); `arrow`: it ends in one. */
  lines: { d: string; link?: string; arrow?: boolean; hidden?: boolean }[];
}

/** The layout's measures, in CSS pixels at the panel's usual width. */
export const GRAPH = {
  width: 296,
  pad: 2,
  /** On the right of the spaces' boxes, for the arrows between them. */
  gutter: 14,
  /** An image's box. */
  member: 108,
  row: 30,
  gap: 7,
  groupGap: 12,
  line: 13,
  /** A caption character's width, near enough, for cutting text to its box. */
  char: 5.7,
};

/** The members a group shows before the rest are folded into "+N more". */
export const SHOWN = 12;

/** `text` cut to `chars` characters with an ellipsis. */
export function fit(text: string, chars: number): string {
  return text.length <= chars ? text : `${text.slice(0, Math.max(1, chars - 1))}…`;
}

/** A member's name for its box: without its .ome.zarr or .zarr when the whole does not fit (the rest tells members apart). */
export function shortName(name: string, chars: number): string {
  return name.length <= chars ? name : name.replace(/\.ome\.zarr$|\.zarr$/i, "");
}

/** The characters that fit a box `w` wide. */
const charsIn = (w: number) => Math.max(4, Math.floor((w - 8) / GRAPH.char));

/** A link's words on two lines of `chars`: as many as fit on the first, the rest on the second. */
export function twoLines(words: string[], chars: number): [string, string?] {
  let n = words.length;
  while (n > 1 && words.slice(0, n).join(", ").length > chars) --n;
  const rest = words.slice(n).join(", ");
  return [fit(words.slice(0, n).join(", "), chars), rest === "" ? undefined : fit(rest, chars)];
}

/** Spaces with each before those it leads to, where they do not go round. */
function inOrder(systems: GraphInput["systems"], between: Map<string, { to: string }[]>): GraphInput["systems"] {
  const out: GraphInput["systems"] = [];
  const seen = new Set<string>();
  const byId = new Map(systems.map((s) => [s.id, s]));
  const visit = (s: GraphInput["systems"][number]) => {
    if (seen.has(s.id)) return;
    seen.add(s.id);
    for (const { to } of between.get(s.id) ?? []) if (byId.has(to)) visit(byId.get(to)!);
    out.unshift(s);
  };
  for (const s of [...systems].reverse()) visit(s);
  return out;
}

/**
 * The graph's boxes, lines and size.  `open` holds the groups shown in full;
 * `chosen` is the space the images are shown in (said in its name).
 */
export function layoutGraph(input: GraphInput, open: ReadonlySet<string> = new Set(), chosen?: string): GraphLayout {
  const { width: W, pad, gutter, member: memberW, row, gap, groupGap, line } = GRAPH;
  const systemName = new Map(input.systems.map((s) => [s.id, s.name ?? s.id]));
  const memberOf = new Map<string, string>();
  for (const m of input.members) for (const k of m.keys) if (!memberOf.has(k)) memberOf.set(k, m.name);
  const byName = new Map(input.members.map((m) => [m.name, m]));

  // Each link where it is drawn: a member's to a space (either way round) in the space's group; between spaces, under the
  // one it leaves; the rest (between two images, or to something not here) with the images joined to nothing.
  type Entry = { member?: string; link?: GraphInput["links"][number]; to?: string };
  const joined = new Map<string, Entry[]>(input.systems.map((s) => [s.id, []]));
  const between = new Map<string, { to: string; link: GraphInput["links"][number] }[]>();
  const elsewhere: Entry[] = [];
  const placed = new Set<string>();
  for (const l of input.links) {
    const [a, b] = [memberOf.get(l.input), memberOf.get(l.output)];
    const [sa, sb] = [systemName.has(l.input) ? l.input : undefined, systemName.has(l.output) ? l.output : undefined];
    const member = a ?? b;
    const system = a !== undefined ? sb : sa;
    if (member !== undefined && system !== undefined) {
      joined.get(system)!.push({ member, link: l });
      placed.add(member);
    } else if (sa !== undefined && sb !== undefined) between.set(sa, [...(between.get(sa) ?? []), { to: sb, link: l }]);
    else {
      elsewhere.push({ member: a, link: l, to: b ?? systemName.get(l.output) ?? l.output });
      if (a !== undefined) placed.add(a);
    }
  }
  for (const m of input.members) if (!placed.has(m.name)) elsewhere.push({ member: m.name });

  const boxes: GraphBox[] = [];
  const lines: GraphLayout["lines"] = [];
  const headW = W - 2 * pad - gutter;
  const trunk = pad + headW - 10;
  const linkX = pad + memberW + 2;
  const linkW = trunk - linkX - 4;
  const heads = new Map<string, GraphBox>();
  let y = pad;

  /** A group's rows, folded past SHOWN unless open; the trunk's top, when any row is joined to it. */
  const rows = (group: string, entries: Entry[], system: string | undefined): number | undefined => {
    const folded = entries.length > SHOWN && !open.has(group);
    const shown = folded ? entries.slice(0, SHOWN - 1) : entries;
    let first: number | undefined;
    let last: string | undefined;
    for (const e of shown) {
      const m = e.member === undefined ? undefined : byName.get(e.member)!;
      const mid = y + row / 2;
      const where = system === undefined ? "" : `, in ${systemName.get(system)}`;
      const state = m?.warped ? ", warped through a displacement field" : m?.hidden ? ", hidden" : "";
      // An image with several links in a row has its box once.
      if (m !== undefined && last !== m.name)
        boxes.push({
          key: `m:${group}:${m.name}`,
          kind: "member",
          x: pad,
          y: mid - 10,
          w: memberW,
          h: 20,
          lines: [fit(shortName(m.name, charsIn(memberW)), charsIn(memberW))],
          label: `image ${m.name}${where || ", joined to nothing"}${state}`,
          title: `${m.name}${state}`,
          member: m.name,
          system,
          warped: m.warped,
          hidden: m.hidden,
        });
      last = m?.name;
      if (e.link !== undefined) {
        const from = m?.name ?? systemName.get(e.link.input) ?? e.link.input;
        const to = system === undefined ? e.to! : systemName.get(system)!;
        const said = e.link.words.length ? e.link.words : [system === undefined ? "the same place" : "where its file puts it"];
        const words = system === undefined ? [`${m === undefined ? `${from} ` : ""}→ ${to}`, ...said] : said;
        boxes.push({
          key: `l:${e.link.key}`,
          kind: "link",
          x: linkX,
          y,
          w: linkW,
          h: row,
          lines: system === undefined ? [fit(words[0], charsIn(linkW)), fit(said.join(", "), charsIn(linkW))] : twoLines(words, charsIn(linkW)),
          label: `link ${from} to ${to}: ${said.join(", ")}`,
          title: `${from} → ${to}: ${said.join(", ")}`,
          link: e.link.key,
          system,
        });
        if (system !== undefined) {
          first ??= mid;
          lines.push({ d: `M${pad + memberW},${mid} H${trunk}`, link: e.link.key, hidden: m?.hidden });
        }
      }
      y += row + gap;
    }
    if (entries.length > SHOWN) {
      const where = system === undefined ? "joined to no space" : `in ${systemName.get(system)}`;
      boxes.push({
        key: `more:${group}`,
        kind: "more",
        x: pad,
        y,
        w: memberW,
        h: 20,
        lines: [folded ? `+${entries.length - shown.length} more` : "Show fewer"],
        label: folded ? `${entries.length - shown.length} more, ${where}` : `Show fewer, ${where}`,
        title: folded ? `Show all ${entries.length}` : `Show the first ${SHOWN - 1}`,
        group,
      });
      y += 20 + gap;
    }
    return first;
  };

  for (const s of inOrder(input.systems, between)) {
    const name = systemName.get(s.id)!;
    const entries = joined.get(s.id)!;
    const top = rows(`s:${s.id}`, entries, s.id);
    if (top !== undefined) {
      y += 6;
      lines.push({ d: `M${trunk},${top} V${y}`, arrow: true });
    }
    const n = new Set(entries.map((e) => e.member)).size;
    const note = s.note ?? "";
    const head: GraphBox = {
      key: `s:${s.id}`,
      kind: "system",
      x: pad,
      y,
      w: headW,
      h: 24,
      lines: [fit(name, charsIn(headW) - note.length - 2), note || undefined],
      label: `space ${name}${s.id === chosen ? ", shown" : ""}, ${n} image${n === 1 ? "" : "s"}`,
      title: `${name}${note ? ` (${note})` : ""}`,
      system: s.id,
    };
    boxes.push(head);
    heads.set(s.id, head);
    y += head.h + gap;
    for (const { to, link } of between.get(s.id) ?? []) {
      const said = link.words.length ? link.words.join(", ") : "the same place";
      const text = `→ ${systemName.get(to)}: ${said}`;
      const w = headW - 14;
      lines.push({ d: `M${pad + 7},${head.y + head.h} V${y + 10} H${pad + 14}`, link: link.key });
      boxes.push({
        key: `l:${link.key}`,
        kind: "link",
        x: pad + 14,
        y,
        w,
        h: 20,
        lines: [fit(text, charsIn(w))],
        label: `link ${name} to ${systemName.get(to)}: ${said}`,
        title: `${name} ${text}`,
        link: link.key,
        system: s.id,
      });
      y += 20 + gap;
    }
    y += groupGap - gap;
  }
  if (elsewhere.length) {
    y += line + 5;
    rows("loose", elsewhere, undefined);
    y += groupGap - gap;
  }

  // Between spaces: from the link's row to the other's box, in the gutter.
  for (const list of between.values()) {
    for (const { to, link } of list) {
      const a = boxes.find((b) => b.key === `l:${link.key}`)!;
      const b = heads.get(to)!;
      const x = a.x + a.w;
      const [ay, by] = [a.y + a.h / 2, b.y + b.h / 2];
      lines.push({ d: `M${x},${ay} H${x + gutter - 5} V${by} H${x + 1}`, link: link.key, arrow: true });
    }
  }
  return { width: W, height: Math.max(y - groupGap + pad, 2 * pad + line), boxes, lines };
}

/** Where the heading of the images joined to nothing goes, when there are any: just above the first. */
export function looseHeading(layout: GraphLayout): { x: number; y: number } | undefined {
  const first = layout.boxes.findIndex((b) => b.key.startsWith("m:loose:") || b.key === "more:loose" || (b.kind === "link" && b.system === undefined));
  return first === -1 ? undefined : { x: GRAPH.pad, y: Math.min(...layout.boxes.slice(first).map((b) => b.y)) - 4 };
}

/**
 * The box the keyboard moves to from box `i`: Left and Right the one before
 * and after in reading order, Up and Down the nearest in the row above or
 * below (closest across), Home and End the first and last.  Undefined for
 * any other key, or at an edge.
 */
export function nextBox(boxes: readonly GraphBox[], i: number, key: string): number | undefined {
  const n = boxes.length;
  if (n === 0) return undefined;
  switch (key) {
    case "Home":
      return 0;
    case "End":
      return n - 1;
    case "ArrowRight":
      return i + 1 < n ? i + 1 : undefined;
    case "ArrowLeft":
      return i > 0 ? i - 1 : undefined;
    case "ArrowDown":
    case "ArrowUp": {
      const here = boxes[i];
      const down = key === "ArrowDown";
      const middle = (b: GraphBox) => b.y + b.h / 2;
      const cx = here.x + here.w / 2;
      let best: number | undefined;
      let bestRow = down ? Infinity : -Infinity;
      let bestAcross = Infinity;
      boxes.forEach((b, j) => {
        const y = middle(b);
        if (down ? y <= middle(here) : y >= middle(here)) return;
        const across = Math.abs(b.x + b.w / 2 - cx);
        const nearer = down ? y < bestRow : y > bestRow;
        if (nearer || (y === bestRow && across < bestAcross)) {
          best = j;
          bestRow = y;
          bestAcross = across;
        }
      });
      return best;
    }
  }
  return undefined;
}
