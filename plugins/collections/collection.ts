/**
 * OME-Zarr collections as RFC-8 drafts them ("Collections and
 * Extensibility", under review): a tree of nodes, each a `collection`
 * (holding `nodes`, or pointing at another document with `path`), a
 * `multiscale` (an image; its `singlescale` children are its levels) or a
 * node of another type, with coordinate systems and the transforms between
 * them (RFC-5) in `attributes`, a collection's in `attributes.scene`.
 *
 * Read here: the tree, every member's resolved location, every coordinate
 * system and transform; and, for a member whose system a scene transform
 * maps into the collection's, where the collection places it (a 4 × 4 on
 * x, y, z), so a scene can show the members together.  The RFC is a draft;
 * this follows its text of October 2026 (version 1) and reads what it can.
 * Its version 3 (18 December 2026) lays documents out differently (an
 * envelope with `content`, `ref` locators, `traits`); one is recognised and
 * refused by name.
 *
 * Numbers in a transform are in its two systems' own units, as OME-NGFF has
 * them.  A member whose own system the document does not name has no unit
 * there: its coordinates are read in the unit of the system it is placed in
 * (`endUnits`), as this app wrote its documents before it named them.
 */

export type Mat4 = number[];

export interface CollectionNode {
  type: string;
  name: string;
  id?: string;
  /** Where it is, resolved against the document's URL ("zarr": a Zarr group; "json": another document). */
  location?: { type: string; url: string };
  nodes: CollectionNode[];
  /** A label image by its node's own metadata (the RFC's `labels`, or `image-label`, in its attributes). */
  label?: boolean;
  /** Coordinate systems, with each axis's name and unit ("" when none). */
  systems: { id: string; name?: string; axes: string[]; units: string[] }[];
  transforms: Transform[];
}

export interface Transform {
  type: string;
  input: string;
  output: string;
  /** The transform as written, for showing and composing. */
  raw: any;
  /** The URL of the document it is written in, which a displacement field's `path` is relative to. */
  document: string;
}

export const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

const refId = (r: unknown): string => (typeof r === "string" ? r : r && typeof r === "object" ? String((r as any).id ?? (r as any).name ?? "") : "");

/** A reference as read: what it names here, and, for one into another document (`path`), that document. */
const refUrl = (r: any, documentUrl: string): string | undefined => {
  const path = r !== null && typeof r === "object" ? r.path : undefined;
  return path === undefined || path === null ? undefined : resolvePath(String(path.path ?? path), documentUrl);
};

/** Resolves a node's path (relative, http(s) or file) against the document it is in. */
export function resolvePath(path: string, documentUrl: string): string {
  try {
    return new URL(path, documentUrl).href.replace(/\/$/, "");
  } catch {
    return path;
  }
}

/** The tree in a collection document (its `ome` object, or the document itself). */
export function readCollection(document: any, documentUrl: string): CollectionNode {
  const root = document?.ome ?? document?.attributes?.ome ?? document;
  if (root === null || typeof root !== "object") throw new Error("not a collection document");
  if (root.type === undefined && root.nodes === undefined && root.content !== null && typeof root.content === "object")
    throw new Error("it is written as version 3 of the collections proposal (RFC-8, December 2026) has it, and only version 1 (October 2026) is read here");
  if (root.type === undefined && root.nodes === undefined) throw new Error("not an OME collection (no type or nodes)");
  const tree = readNode(root, documentUrl);
  // A transform may name an image's own system by the image's address (`input: {path, id}`, the RFC's example):
  // it is then the member at that address, whatever its system is called there.
  const at = new Map<string, string>();
  const visit = (n: CollectionNode, run: (n: CollectionNode) => void) => {
    run(n);
    n.nodes.forEach((c) => visit(c, run));
  };
  visit(tree, (n) => n.location !== undefined && !at.has(n.location.url) && at.set(n.location.url, n.id ?? n.name));
  visit(tree, (n) =>
    n.transforms.forEach((t) => {
      const [i, o] = [refUrl(t.raw?.input, documentUrl), refUrl(t.raw?.output, documentUrl)];
      if (i !== undefined) t.input = at.get(i) ?? t.input;
      if (o !== undefined) t.output = at.get(o) ?? t.output;
    }),
  );
  return tree;
}

/** The names a transform may give a member: its id, its name, its own systems. */
export function keysOf(node: CollectionNode): string[] {
  return [node.id, node.name, ...node.systems.map((s) => s.id)].filter((k): k is string => !!k);
}

/** A coordinate system as written: its id (its name, when it has none), its axes and their units. */
function readSystem(c: any): { id: string; name?: string; axes: string[]; units: string[] } {
  return {
    id: String(c.id ?? c.name ?? ""),
    name: c.name,
    axes: (c.axes ?? []).map((a: any) => (typeof a === "string" ? a : String(a.name))),
    units: (c.axes ?? []).map((a: any) => (typeof a === "string" ? "" : String(a.unit ?? ""))),
  };
}

function readNode(n: any, documentUrl: string): CollectionNode {
  const attributes = n.attributes ?? {};
  const scene = attributes.scene ?? attributes;
  const systems = (scene.coordinateSystems ?? attributes.coordinateSystems ?? []).map(readSystem);
  const transforms = (scene.coordinateTransformations ?? attributes.coordinateTransformations ?? []).map((t: any) => ({
    type: String(t.type),
    input: refId(t.input),
    output: refId(t.output),
    raw: t,
    document: documentUrl,
  }));
  const path = n.path;
  return {
    type: String(n.type ?? "collection"),
    name: String(n.name ?? n.id ?? "(unnamed)"),
    id: n.id,
    location: path === undefined ? undefined : { type: String(path.type ?? "zarr"), url: resolvePath(String(path.path ?? path), documentUrl) },
    ...(attributes["image-label"] !== undefined || attributes.labels !== undefined || attributes.ome?.["image-label"] !== undefined ? { label: true } : {}),
    nodes: Array.isArray(n.nodes) ? n.nodes.map((c: any) => readNode(c, documentUrl)) : [],
    systems,
    transforms,
  };
}

export const multiply = (a: Mat4, b: Mat4): Mat4 => {
  const out = new Array(16).fill(0);
  for (let r = 0; r < 4; ++r) for (let c = 0; c < 4; ++c) for (let k = 0; k < 4; ++k) out[4 * r + c] += a[4 * r + k] * b[4 * k + c];
  return out;
};

/**
 * A transform as a 4 × 4 on x, y, z (the axes in `axes` order, as the
 * output system names them): identity, scale, translation, rotation,
 * mapAxis, affine and sequences of them; undefined for kinds this cannot
 * compose (displacement fields, by-coordinate maps, by-dimension ones).
 */
export function transformMatrix(t: any, axes: string[] = ["x", "y", "z"]): Mat4 | undefined {
  const at = ["x", "y", "z"].map((n) => axes.indexOf(n));
  if (at.some((i) => i === -1)) return undefined;
  switch (t?.type) {
    case "identity":
      return [...IDENTITY];
    case "scale": {
      if (!Array.isArray(t.scale)) return undefined;
      const m = [...IDENTITY];
      at.forEach((i, k) => (m[5 * k] = t.scale[i]));
      return m;
    }
    case "translation": {
      if (!Array.isArray(t.translation)) return undefined;
      const m = [...IDENTITY];
      at.forEach((i, k) => (m[4 * k + 3] = t.translation[i]));
      return m;
    }
    case "rotation": {
      // An N × N matrix on the axes (nested rows, or flat row by row), no translation.
      const n = axes.length;
      const r = Array.isArray(t.rotation) && Array.isArray(t.rotation[0]) ? t.rotation : Array.isArray(t.rotation) && t.rotation.length === n * n ? Array.from({ length: n }, (_, i) => t.rotation.slice(n * i, n * i + n)) : undefined;
      if (r === undefined) return undefined;
      const m = [...IDENTITY];
      at.forEach((row, i) => at.forEach((col, j) => (m[4 * i + j] = r[row]?.[col])));
      return m.every(Number.isFinite) ? m : undefined;
    }
    case "mapAxis": {
      // Output axis k is input axis mapAxis[k] (0.6: indices, the input taken to be ordered as the output;
      // the RFC-5 draft: output name to input name).  Only x, y and z can be composed.
      const map = t.mapAxis;
      const m = new Array(16).fill(0);
      m[15] = 1;
      for (let k = 0; k < 3; ++k) {
        const from = Array.isArray(map) ? axes[map[at[k]]] : map && typeof map === "object" ? map[axes[at[k]]] : undefined;
        const col = ["x", "y", "z"].indexOf(String(from));
        if (col === -1) return undefined;
        m[4 * k + col] = 1;
      }
      return m;
    }
    case "affine": {
      const a = t.affine;
      if (!Array.isArray(a) || !Array.isArray(a[0])) return undefined;
      const n = axes.length;
      const m = [...IDENTITY];
      at.forEach((row, r) => {
        at.forEach((col, c) => (m[4 * r + c] = a[row][col]));
        m[4 * r + 3] = a[row][n];
      });
      return m;
    }
    case "sequence": {
      let m = [...IDENTITY];
      for (const inner of t.transformations ?? []) {
        const step = transformMatrix(inner, axes);
        if (step === undefined) return undefined;
        m = multiply(step, m);
      }
      return m;
    }
    case "bijection":
      // Its forward side; walked backwards, that inverted (an affine's stated inverse is its inverse).
      return transformMatrix(t.forward, axes);
    default:
      return undefined;
  }
}

export interface Member {
  node: CollectionNode;
  /** Its place in the tree, for lists ("gallery / left"). */
  trail: string;
  /** Where the collection puts it, when a scene transform says (x, y, z in the scene system's units). */
  placement?: Mat4;
}

/**
 * Every image in the tree (multiscale nodes, and nodes pointing at a Zarr
 * group), with where its collection's scene transforms put it: a transform
 * whose input is the member (its id, or one of its coordinate systems) and
 * whose output is a system of the collection holding it.
 */
export function members(root: CollectionNode): Member[] {
  const out: Member[] = [];
  const visit = (node: CollectionNode, trail: string[], scene: CollectionNode | undefined) => {
    const here = [...trail, node.name];
    const holder = node.type === "collection" ? node : scene;
    const image = node.type === "multiscale" || (node.location?.type === "zarr" && node.type !== "collection");
    if (image && node.location !== undefined) {
      const keys = new Set(keysOf(node));
      const t = holder?.transforms.find((x) => keys.has(x.input));
      const axes = holder?.systems.find((s) => s.id === t?.output)?.axes ?? ["x", "y", "z"];
      out.push({ node, trail: here.join(" / "), placement: t === undefined ? undefined : transformMatrix(t.raw, axes) });
    }
    for (const child of node.nodes) visit(child, here, holder);
  };
  visit(root, [], undefined);
  return out;
}

/** `work` on a tree, done once for each (a tree is not changed once read). */
function oncePerTree<T>(work: (root: CollectionNode) => T): (root: CollectionNode) => T {
  const done = new WeakMap<CollectionNode, T>();
  return (root) => {
    if (!done.has(root)) done.set(root, work(root));
    return done.get(root)!;
  };
}

/** Every coordinate system and transform in the tree, with the node each belongs to. */
export const graph = oncePerTree(readGraph);
function readGraph(root: CollectionNode): { systems: { node: string; id: string; axes: string[] }[]; transforms: { node: string; input: string; output: string; type: string; raw: any; document: string }[] } {
  const systems: { node: string; id: string; axes: string[] }[] = [];
  const transforms: { node: string; input: string; output: string; type: string; raw: any; document: string }[] = [];
  const visit = (n: CollectionNode) => {
    for (const s of n.systems) systems.push({ node: n.name, id: s.id, axes: s.axes });
    for (const t of n.transforms) transforms.push({ node: n.name, input: t.input, output: t.output, type: t.type, raw: t.raw, document: t.document });
    n.nodes.forEach(visit);
  };
  visit(root);
  return { systems, transforms };
}

/** The inverse of an affine 4 × 4 (row-major), or undefined when it is singular. */
export function invert(m: Mat4): Mat4 | undefined {
  const [a, b, c, d, e, f, g, h, i, j, k, l] = m;
  const det = a * (f * k - g * j) - b * (e * k - g * i) + c * (e * j - f * i);
  if (Math.abs(det) < 1e-12) return undefined;
  const r = [
    (f * k - g * j) / det, (c * j - b * k) / det, (b * g - c * f) / det,
    (g * i - e * k) / det, (a * k - c * i) / det, (c * e - a * g) / det,
    (e * j - f * i) / det, (b * i - a * j) / det, (a * f - b * e) / det,
  ];
  return [
    r[0], r[1], r[2], -(r[0] * d + r[1] * h + r[2] * l),
    r[3], r[4], r[5], -(r[3] * d + r[4] * h + r[5] * l),
    r[6], r[7], r[8], -(r[6] * d + r[7] * h + r[8] * l),
    0, 0, 0, 1,
  ];
}

/** Each named system's axes. */
const axesAt = oncePerTree((root) => {
  const out = new Map<string, string[]>();
  for (const s of graph(root).systems) if (!out.has(s.id)) out.set(s.id, s.axes);
  return out;
});

/**
 * The axes a transform's numbers are on: its output's, as the tree names
 * them; for an output it does not name (an image's own space), its input's;
 * for neither, z, y, x, as an image's are.
 */
export function axesOf(root: CollectionNode, t: { input: string; output: string }): string[] {
  const axes = axesAt(root);
  return axes.get(t.output) ?? axes.get(t.input) ?? ["z", "y", "x"];
}

/** A system's unit in millimetres by its id (a collection's or a member's own); undefined when the tree names no such system. */
const unitAt = oncePerTree((root: CollectionNode): ((id: string) => number | undefined) => {
  const units = new Map<string, number>();
  const visit = (n: CollectionNode) => {
    for (const s of n.systems) if (!units.has(s.id)) units.set(s.id, unitOf(s).mm);
    n.nodes.forEach(visit);
  };
  visit(root);
  // A member named by its id or its name: its own (first) system's unit, when the document gives it one.
  const own = (n: CollectionNode) => {
    if (n.type !== "collection" && n.systems.length) for (const k of [n.id, n.name]) if (k && !units.has(k)) units.set(k, unitOf(n.systems[0]).mm);
    n.nodes.forEach(own);
  };
  own(root);
  return (id) => units.get(id);
});

/** The units (mm) of a transform's two ends: an end the document gives none has the other's; neither, millimetres. */
export function endUnits(root: CollectionNode, input: string, output: string): [number, number] {
  const unit = unitAt(root);
  const [a, b] = [unit(input), unit(output)];
  return [a ?? b ?? 1, b ?? a ?? 1];
}

/** A matrix in its ends' units (`from`, `to`, mm each) as one between places in millimetres. */
export const toPhysical = (m: Mat4, from: number, to: number): Mat4 => m.map((v, i) => (i >= 12 ? v : i % 4 === 3 ? v * to : (v * to) / from));

/** The opposite of `toPhysical`: a matrix between places in millimetres as a transform's numbers. */
export const toNumbers = (m: Mat4, from: number, to: number): Mat4 => m.map((v, i) => (i >= 12 ? v : i % 4 === 3 ? v / to : (v * from) / to));

/** What a transform does between places in millimetres (x, y, z); undefined when it is not an affine this composes. */
export function linkMatrix(root: CollectionNode, t: { input: string; output: string; raw: any }): Mat4 | undefined {
  const m = transformMatrix(t.raw, axesOf(root, t));
  return m && toPhysical(m, ...endUnits(root, t.input, t.output));
}

/** The affine transforms walked either way, by the end each leaves, as matrices between places in millimetres. */
const affineEdges = oncePerTree((root) => {
  const out = new Map<string, { to: string; m: Mat4 }[]>();
  const add = (from: string, to: string, m: Mat4 | undefined) => {
    if (m === undefined) return;
    if (!out.has(from)) out.set(from, []);
    out.get(from)!.push({ to, m });
  };
  for (const t of graph(root).transforms) {
    const m = linkMatrix(root, t);
    add(t.input, t.output, m);
    add(t.output, t.input, m && invert(m));
  }
  return out;
});

/**
 * Where `member` sits in coordinate system `system`: the transforms of the
 * tree from the member (its id, name or one of its systems) to `system`,
 * walked either way (a transform walked backwards is inverted) and
 * composed, shortest first.  Undefined when no chain of transforms this can
 * compose (affine ones) joins them.  In the system's units, the linear part
 * between places in millimetres (as a layer's placement is).
 */
export function placeInto(root: CollectionNode, member: CollectionNode, system: string): Mat4 | undefined {
  const edges = affineEdges(root);
  const starts = keysOf(member);
  const seen = new Map<string, Mat4>(starts.map((s) => [s, [...IDENTITY]]));
  const queue = [...starts];
  while (queue.length > 0) {
    const at = queue.shift()!;
    const here = seen.get(at)!;
    if (at === system) return inUnits(here, unitAt(root)(system) ?? 1);
    for (const e of edges.get(at) ?? []) {
      if (seen.has(e.to)) continue;
      seen.set(e.to, multiply(e.m, here));
      queue.push(e.to);
    }
  }
  return undefined;
}

/**
 * A step of a chain of transforms on x, y, z: an affine, or a displacement
 * field (RFC-5's `displacements`: x → x + D(x), D the field at `url`;
 * `inverse`: the inverse of that).  `components`: the axes of the field's
 * vector components in order (its transform's output system's), when the
 * tree names that system.
 */
export type Step = { kind: "affine"; m: Mat4 } | { kind: "field"; url: string; inverse: boolean; components?: string[]; absolute?: boolean };

/**
 * A transform as steps on x, y, z (the axes in `axes` order, its output
 * system's when known): affines, and displacement fields alone or in a
 * sequence; a field's `path` resolved against `document`.  Undefined for
 * kinds this cannot apply (coordinate maps, among others).
 */
export function transformSteps(t: any, axes: string[] | undefined, document: string): Step[] | undefined {
  // A bijection forwards is its `forward`; walked backwards (see `inverseOf`) its `inverse` as written.
  if (t?.type === "bijection") return transformSteps(t.forward, axes, document);
  if (t?.type === INVERSE) {
    const inner = transformSteps(t.of, axes, document);
    return inner && invertSteps(inner);
  }
  if (t?.type === "coordinates") {
    // The field's values are the output places themselves; walked backwards only as a bijection's stated inverse.
    if (typeof t.path !== "string") return undefined;
    return [{ kind: "field", url: resolvePath(t.path, document), inverse: false, absolute: true, ...(axes ? { components: axes } : {}) }];
  }
  if (t?.type === "displacements") {
    if (typeof t.path !== "string") return undefined;
    return [{ kind: "field", url: resolvePath(t.path, document), inverse: false, ...(axes ? { components: axes } : {}) }];
  }
  if (t?.type === "sequence") {
    const out: Step[] = [];
    for (const inner of t.transformations ?? []) {
      const steps = transformSteps(inner, axes, document);
      if (steps === undefined) return undefined;
      out.push(...steps);
    }
    return out;
  }
  const m = transformMatrix(t, axes);
  return m === undefined ? undefined : [{ kind: "affine", m }];
}

/** A transform walked backwards, the steps of which are its parts' inverses in reverse order (`transformSteps` reads it). */
const INVERSE = "ngplatform:inverse";

/**
 * A transform walked backwards, as a transform: a sequence reversed with
 * each part inverted, a bijection with its two sides swapped (so its stated
 * inverse is used, wherever it sits), anything else marked to be inverted.
 */
export function inverseOf(t: any): any {
  if (t?.type === "sequence") return { ...t, transformations: [...(t.transformations ?? [])].reverse().map(inverseOf) };
  if (t?.type === "bijection") return { ...t, forward: t.inverse, inverse: t.forward };
  if (t?.type === INVERSE) return t.of;
  return { type: INVERSE, of: t };
}

/** Steps walked backwards: in reverse order, each inverted (undefined when an affine is singular). */
export function invertSteps(steps: Step[]): Step[] | undefined {
  const out: Step[] = [];
  for (const s of [...steps].reverse()) {
    // A coordinate map's inverse is only marked: it can be undone again, not applied (see `fieldWarp`).
    if (s.kind === "field") out.push({ ...s, inverse: !s.inverse });
    else {
      const m = invert(s.m);
      if (m === undefined) return undefined;
      out.push({ kind: "affine", m });
    }
  }
  return out;
}

/** The most displacement fields a chain may go through (each read box by box as the image is viewed). */
export const MAX_FIELDS = 3;

/**
 * The chain of steps taking `member` into `system`, as `placeInto` finds
 * it but through displacement fields too (at most MAX_FIELDS in the chain; a
 * field walked backwards is its inverse; a `bijection` walked backwards is
 * its `inverse` as written), shortest first, every step in the system's
 * units.  Undefined when none joins them.
 */
export function chainInto(root: CollectionNode, member: CollectionNode, system: string): Step[] | undefined {
  const known = (id: string) => axesAt(root).get(id);
  const target = unitAt(root)(system) ?? 1;
  // A transform's steps with their lengths in the target's units: its numbers are in its input's (`a` mm) and its output's (`b`).
  const inTarget = (steps: Step[] | undefined, a: number, b: number): Step[] | undefined => {
    if (steps === undefined || (a === b && b === target)) return steps;
    const start: Step[] = a === b ? [] : [{ kind: "affine", m: IDENTITY.map((v, i) => (i < 12 ? (v * b) / a : v)) }];
    return [...start, ...steps.map((s) => (s.kind === "affine" ? { ...s, m: s.m.map((v, i) => (i % 4 === 3 && i < 12 ? (v * b) / target : v)) } : s))];
  };
  const edges = graph(root).transforms.flatMap((t) => {
    const [a, b] = endUnits(root, t.input, t.output);
    // A system the tree does not name (a member's own) has the axes of the other side.
    const output = known(t.output) ?? known(t.input);
    const input = known(t.input) ?? known(t.output);
    const there = inTarget(transformSteps(t.raw, output, t.document), a, b);
    // Backwards: a bijection's stated inverse wherever it sits (alone or in a sequence); the rest inverted.
    const back = inTarget(transformSteps(inverseOf(t.raw), input, t.document), b, a);
    return [...(there ? [{ from: t.input, to: t.output, steps: there }] : []), ...(back ? [{ from: t.output, to: t.input, steps: back }] : [])];
  });
  const fields = (steps: Step[]) => steps.filter((s) => s.kind === "field").length;
  const starts = keysOf(member);
  // States: a system and how many fields the chain to it has (0 or 1).
  const seen = new Map<string, Step[]>(starts.map((s) => [`0:${s}`, []]));
  const queue = starts.map((s) => ({ at: s, steps: [] as Step[] }));
  while (queue.length > 0) {
    const { at, steps } = queue.shift()!;
    if (at === system) return steps;
    for (const e of edges) {
      if (e.from !== at) continue;
      const next = [...steps, ...e.steps];
      const n = fields(next);
      if (n > MAX_FIELDS || seen.has(`${n}:${e.to}`)) continue;
      seen.set(`${n}:${e.to}`, next);
      queue.push({ at: e.to, steps: next });
    }
  }
  return undefined;
}

/** Steps that are affines alone, composed (first step first); undefined when one is a field. */
export function stepsMatrix(steps: Step[]): Mat4 | undefined {
  if (steps.some((s) => s.kind !== "affine")) return undefined;
  return steps.reduce((m, s) => multiply((s as Extract<Step, { kind: "affine" }>).m, m), [...IDENTITY]);
}

/** The kinds inside a transform that cannot be applied here (a sequence's parts, a bijection's forward side). */
function kindsNotApplied(t: any, axes: string[] | undefined): string[] {
  if (t?.type === "sequence") return (t.transformations ?? []).flatMap((x: any) => kindsNotApplied(x, axes));
  if (t?.type === "bijection") return kindsNotApplied(t.forward, axes);
  return transformSteps(t, axes, "") === undefined ? [String(t?.type ?? "untyped")] : [];
}

/**
 * The kinds of transform (by-dimension maps, those on axes other than x, y
 * and z…) on the paths leading from `member` that cannot be applied, so a
 * member hidden for want of them can say which; none when it is hidden only
 * because nothing joins it to the system.
 */
export function unappliedKinds(root: CollectionNode, member: CollectionNode): string[] {
  const g = graph(root);
  const known = (id: string) => g.systems.find((s) => s.id === id)?.axes;
  const reached = new Set(keysOf(member));
  const out = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const t of g.transforms) {
      if (!reached.has(t.input) && !reached.has(t.output)) continue;
      for (const k of kindsNotApplied(t.raw, known(t.output) ?? known(t.input))) out.add(k);
      for (const end of [t.input, t.output])
        if (!reached.has(end)) {
          reached.add(end);
          grew = true;
        }
    }
  }
  return [...out];
}

/** A matrix in system units (its translation) as millimetres, `unit` mm a unit (no −0s, for a tidy link). */
const inMm = (m: Mat4, unit: number): Mat4 => m.map((v, i) => (i % 4 === 3 && i < 12 ? v * unit : v) + 0);

/**
 * How a member whose chain into a system holds a displacement field is
 * shown: its layer placed by `placement` (the chain's affines, the field
 * left out: a 4 × 4 in the system's units), and resampled through a
 * computed warp that takes each place of the placed layer back through the
 * chain to the member (the Platform's `{kind: "field"}` warp: affines in
 * mm `before` the field, the field, inverted when the chain walks it
 * forwards, and affines `after`).  Undefined when the chain has no field.
 */
export function fieldWarp(steps: Step[], unit: number): { placement: Mat4; warp: FieldPart | { kind: "fields"; parts: FieldPart[] } } | undefined {
  if (!steps.some((s) => s.kind === "field")) return undefined;
  const placement = steps.filter((s): s is Extract<Step, { kind: "affine" }> => s.kind === "affine").reduce((m, step) => multiply(step.m, m), [...IDENTITY]);
  // From the placed layer back to the member: the placement, then each step undone, last first;
  // cut at each field into parts (its affines before it, the field; the last part's after them).
  const back = invertSteps(steps);
  if (back === undefined) return undefined;
  const parts: FieldPart[] = [];
  let pending: Mat4[] = [placement];
  for (const s of back) {
    if (s.kind === "affine") {
      pending.push(s.m);
      continue;
    }
    // Undoing x → x + D(x) is the field's inverse (invertSteps has turned the flag); undoing its inverse is the field.
    parts.push({ kind: "field", url: s.url, before: pending.map((m) => inMm(m, unit)), after: [], invert: s.inverse, ...(s.components ? { components: s.components } : {}), ...(s.absolute ? { absolute: true } : {}) });
    pending = [];
  }
  parts[parts.length - 1].after = pending.map((m) => inMm(m, unit));
  // A coordinate map is applied only as written (its inverse is not computed here).
  if (parts.some((p) => p.absolute && p.invert)) return undefined;
  return { placement, warp: parts.length === 1 ? parts[0] : { kind: "fields", parts } };
}

/** One displacement field between affines (mm), as the platform's warps take it. */
export interface FieldPart {
  kind: "field";
  url: string;
  before: Mat4[];
  after: Mat4[];
  invert: boolean;
  components?: string[];
  absolute?: boolean;
}

const DTYPE_RANGE: Record<string, [number, number]> = {
  uint8: [0, 255],
  int8: [-128, 127],
  uint16: [0, 65535],
  int16: [-32768, 32767],
  uint32: [0, 4294967295],
  int32: [-2147483648, 2147483647],
};
const V2_DTYPE: Record<string, string> = { u1: "uint8", i1: "int8", u2: "uint16", i2: "int16", u4: "uint32", i4: "int32" };

/**
 * The contrast range an image is shown with by default, from its group's
 * metadata (`group`: zarr.json or .zattrs) and its first level's (`array`:
 * zarr.json or .zarray): OME's omero window, else its integer type's whole
 * range (Neuroglancer's default for it); undefined for floats, which a
 * warped copy (float32 too) shows the same way by default.
 */
export function displayRangeOf(group: any, array: any): [number, number] | undefined {
  const window = omeroWindow(group);
  if (window !== undefined) return window;
  const dtype = typeof array?.data_type === "string" ? array.data_type : V2_DTYPE[String(array?.dtype ?? "").replace(/^[<>|=]/, "")];
  return dtype === undefined ? undefined : DTYPE_RANGE[dtype];
}

/** The contrast range an image's own metadata asks for (OME's omero window). */
export function omeroWindow(group: any): [number, number] | undefined {
  const w = (group?.attributes?.ome ?? group?.ome ?? group?.attributes ?? group)?.omero?.channels?.[0]?.window;
  return Number.isFinite(w?.start) && Number.isFinite(w?.end) && w.end > w.start ? [w.start, w.end] : undefined;
}

/** The path of an image's first (finest) level, from its group's metadata. */
export function firstLevel(group: any): string | undefined {
  const ome = group?.attributes?.ome ?? group?.ome ?? group?.attributes ?? group;
  const path = ome?.multiscales?.[0]?.datasets?.[0]?.path;
  return typeof path === "string" ? path : undefined;
}

/** The coordinate systems of the tree members can be placed in: a collection's own (its scene's). */
export function sceneSystems(root: CollectionNode): { id: string; name?: string; axes: string[]; units: string[]; node: string }[] {
  const out: { id: string; name?: string; axes: string[]; units: string[]; node: string }[] = [];
  const visit = (n: CollectionNode) => {
    if (n.type === "collection") for (const s of n.systems) out.push({ ...s, node: n.name });
    n.nodes.forEach(visit);
  };
  visit(root);
  return out;
}

/**
 * The folders above an image's URL where a collection holding it may be:
 * its parent Zarr groups, nearest first, up to `depth` of them, below the
 * bucket or host.
 */
export function parentGroups(url: string, depth = 6): string[] {
  const clean = url.replace(/\|.*$/, "").replace(/^(zarr3?|zarr2|n5|ome-zarr):\/\//, "").replace(/\/+$/, "");
  let u: URL;
  try {
    u = new URL(clean.replace(/^gs:\/\/([^/]+)/, "https://storage.googleapis.com/$1").replace(/^s3:\/\/([^/]+)/, "https://$1.s3.amazonaws.com"));
  } catch {
    return [];
  }
  if (!/^https?:$/.test(u.protocol)) return [];
  const parts = u.pathname.split("/").filter(Boolean);
  // Below the bucket on Cloud Storage; below the host elsewhere.
  const floor = u.hostname === "storage.googleapis.com" ? 1 : 0;
  const out: string[] = [];
  for (let n = parts.length - 1; n > floor && out.length < depth; --n) out.push(`${u.origin}/${parts.slice(0, n).join("/")}`);
  return out;
}

/** Whether a Zarr group's metadata (its zarr.json) is an OME collection. */
export function isCollection(document: any): boolean {
  const ome = document?.attributes?.ome ?? document?.ome;
  return ome !== undefined && ome !== null && (ome.type === "collection" || Array.isArray(ome.nodes));
}

// ------------------------------------------------------------------ building

/**
 * The Zarr group a layer's source reads (an https URL; gs:// and s3://
 * buckets as their https addresses), or undefined for a source that is not
 * an OME-Zarr image (precomputed, annotations, local data…).
 */
export function zarrGroupUrl(source: unknown): string | undefined {
  const text = typeof source === "string" ? source : typeof (source as { url?: unknown })?.url === "string" ? (source as { url: string }).url : "";
  const zarr = /^(zarr3?|zarr2|ome-zarr):\/\//.test(text) || /\|zarr[23]?:?$/.test(text) || /\.zarr\/?(\|.*)?$/.test(text);
  if (!zarr) return undefined;
  const clean = text
    .replace(/\|.*$/, "")
    // "./" is no other address (see askedAnew in ./plugin.ts).
    .replace(/\/(\.\/)+/g, "/")
    .replace(/^(zarr3?|zarr2|ome-zarr):\/\//, "")
    .replace(/\/+$/, "")
    .replace(/^gs:\/\/([^/]+)/, "https://storage.googleapis.com/$1")
    .replace(/^s3:\/\/([^/]+)/, "https://$1.s3.amazonaws.com");
  return /^https?:\/\//.test(clean) ? clean : undefined;
}

/** An id from `text` (letters, digits and dashes) that `taken` does not hold, added to it. */
export function freshId(text: string, taken: Set<string>): string {
  const base = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "item";
  let id = base;
  for (let n = 2; taken.has(id); ++n) id = `${base}-${n}`;
  taken.add(id);
  return id;
}

/** Rounding noise off (1e-9 of a unit), and no −0s. */
const tidy = (v: number): number => Math.round(v * 1e9) / 1e9 + 0;

/**
 * A 4 × 4 on x, y, z as an OME transform on `axes` (the output system's,
 * in its order): identity, translation, scale, a scale then a translation,
 * or an affine, whichever is the simplest that says it.
 */
export function transformJson(m: Mat4, axes: string[] = ["z", "y", "x"]): any {
  const at = axes.map((n) => ["x", "y", "z"].indexOf(n));
  if (at.some((i) => i === -1)) throw new Error(`a transform on x, y and z cannot be written for axes ${axes.join(", ")}`);
  const v = m.map(tidy);
  const diagonal = [0, 1, 2].every((r) => [0, 1, 2].every((c) => r === c || v[4 * r + c] === 0));
  const scale = at.map((i) => v[5 * i]);
  const translation = at.map((i) => v[4 * i + 3]);
  const moved = translation.some((t) => t !== 0);
  if (diagonal && scale.every((s) => s === 1)) return moved ? { type: "translation", translation } : { type: "identity" };
  if (diagonal) return moved ? { type: "sequence", transformations: [{ type: "scale", scale }, { type: "translation", translation }] } : { type: "scale", scale };
  return { type: "affine", affine: at.map((r) => [...at.map((c) => v[4 * r + c]), v[4 * r + 3]]) };
}

/** Units the panel offers for a new coordinate system, with their size in millimetres. */
export const UNITS: Record<string, number> = { meter: 1000, millimeter: 1, micrometer: 1e-3, nanometer: 1e-6 };

/** Every space unit OME-NGFF names (UDUNITS-2), in millimetres. */
const SPACE_UNITS: Record<string, number> = {
  ...UNITS,
  angstrom: 1e-7,
  attometer: 1e-15,
  centimeter: 10,
  decimeter: 100,
  exameter: 1e21,
  femtometer: 1e-12,
  foot: 304.8,
  gigameter: 1e12,
  hectometer: 1e5,
  inch: 25.4,
  kilometer: 1e6,
  megameter: 1e9,
  mile: 1609344,
  parsec: 30856775814913670000,
  petameter: 1e18,
  picometer: 1e-9,
  terameter: 1e15,
  yard: 914.4,
  yoctometer: 1e-21,
  yottameter: 1e27,
  zeptometer: 1e-18,
  zettameter: 1e24,
};

/**
 * A coordinate system's unit (the first of its axes that has one) in
 * millimetres, and the unit when it is not one OME-NGFF names, which is
 * then read as a millimetre.  No unit at all is a millimetre too.
 */
export function unitOf(system: { units: string[] } | undefined): { mm: number; unknown?: string } {
  const unit = system?.units.find((u) => u !== "");
  if (unit === undefined) return { mm: 1 };
  const mm = SPACE_UNITS[unit.toLowerCase()];
  return mm === undefined ? { mm: 1, unknown: unit } : { mm };
}

/** The unit an image's own metadata (a group's zarr.json or .zattrs) places it in, when OME-NGFF names it. */
export function imageUnit(group: any): string | undefined {
  const ms = (group?.attributes?.ome ?? group?.ome ?? group?.attributes ?? group)?.multiscales?.[0];
  const axes: any[] = ms?.axes ?? ms?.coordinateSystems?.[0]?.axes ?? [];
  const unit = axes.find((a) => a?.type === "space" || ["x", "y", "z"].includes(a?.name))?.unit;
  return typeof unit === "string" && SPACE_UNITS[unit.toLowerCase()] !== undefined ? unit.toLowerCase() : undefined;
}

/**
 * A document with its addresses in full (its members', its displacement
 * fields', those its transforms name images by), so a copy of it opens from
 * anywhere; the one given is left as it was.
 */
export function withFullAddresses(document: any, documentUrl: string): any {
  const doc = structuredClone(document);
  const full = (holder: any) => {
    if (typeof holder?.path === "string") holder.path = resolvePath(holder.path, documentUrl);
    else if (typeof holder?.path?.path === "string") holder.path.path = resolvePath(holder.path.path, documentUrl);
  };
  const transform = (t: any) => {
    [t, t?.input, t?.output].forEach(full);
    [...(t?.transformations ?? []), t?.forward, t?.inverse].filter(Boolean).forEach(transform);
  };
  const visit = (node: any) => {
    full(node);
    const a = node?.attributes;
    [...(a?.scene?.coordinateTransformations ?? []), ...(a?.coordinateTransformations ?? [])].forEach(transform);
    (node?.nodes ?? []).forEach(visit);
  };
  visit(doc?.ome ?? doc?.attributes?.ome ?? doc);
  return doc;
}

/**
 * Whether an image is a label image: its metadata (a group's zarr.json or
 * .zattrs) has OME's `image-label`, or it sits in an image's `labels`
 * group (…/image.zarr/labels/cells).
 */
export function isLabelImage(group: any, url = ""): boolean {
  const ome = group?.attributes?.ome ?? group?.ome ?? group?.attributes ?? group;
  return (ome !== null && typeof ome === "object" && ome["image-label"] !== undefined) || /\/labels\/[^/]+\/?$/.test(url);
}

/**
 * A collection document of images as a scene shows them: each image a
 * member, placed into one coordinate system (`system`, axes z, y, x in
 * `unit`) by where the scene puts it (`placement`, x, y, z in mm, relative
 * to where the image places itself; none: as it places itself).  An image
 * whose own `unit` is given has its own coordinate system named in its node,
 * and its transform starts there, so the document says every unit; labels
 * are marked with the RFC's `labels`.
 */
export function collectionFromScene(name: string, system: { name: string; unit: string }, images: { name: string; url: string; placement?: Mat4; unit?: string; labels?: boolean }[]): any {
  const taken = new Set<string>();
  const systemId = freshId(system.name, taken);
  const mm = SPACE_UNITS[system.unit] ?? 1;
  const nodes = images.map((image) => nodeOf(image, taken));
  const transforms = images.map((image, i) => ({
    ...transformJson(toNumbers(image.placement ?? IDENTITY, (image.unit !== undefined ? SPACE_UNITS[image.unit] : undefined) ?? mm, mm)),
    input: startOf(nodes[i]),
    output: { id: systemId },
  }));
  return {
    ome: {
      version: "0.x",
      type: "collection",
      name,
      attributes: { scene: { coordinateSystems: [systemOf(systemId, system.name, system.unit)], coordinateTransformations: transforms } },
      nodes,
    },
  };
}

/** A member's node: its address, its own coordinate system when its unit is known, and the mark of labels. */
function nodeOf(image: { name: string; url: string; unit?: string; labels?: boolean }, taken: Set<string>): any {
  const id = freshId(image.name, taken);
  const own = image.unit !== undefined && SPACE_UNITS[image.unit] !== undefined ? [systemOf(freshId(`${id}-own`, taken), `${image.name}, as its file places it`, image.unit)] : undefined;
  const attributes = { ...(own ? { coordinateSystems: own } : {}), ...(image.labels ? { labels: {} } : {}) };
  return { type: "multiscale", name: image.name, id, path: { type: "zarr", path: image.url }, ...(Object.keys(attributes).length ? { attributes } : {}) };
}

/** What a transform from a member's node names: its own coordinate system when the document has it, else the node. */
const startOf = (node: { id?: string; name?: string; attributes?: any }) => ({ id: node.attributes?.coordinateSystems?.[0]?.id ?? node.id ?? node.name });

/** A transform putting an image (its node, as written) into a system where its own file puts it. */
function asItsFileSays(node: any, system: ReturnType<typeof readSystem>): any {
  const { mm } = unitOf(system);
  const own = node.attributes?.coordinateSystems?.[0];
  return { ...transformJson(toNumbers(IDENTITY, own === undefined ? mm : unitOf(readSystem(own)).mm, mm), system.axes), input: startOf(node), output: { id: system.id } };
}

/** What a new transform from (or to) a member read from a document names. */
export const refTo = (node: CollectionNode): { id: string } => ({ id: node.systems[0]?.id ?? node.id ?? node.name });

/** A matrix in mm (its translation) as one in units of `mm` millimetres. */
const inUnits = (m: Mat4, mm: number): Mat4 => m.map((v, i) => (i % 4 === 3 && i < 12 ? v / mm : v));

const systemOf = (id: string, name: string, unit: string) => ({
  id,
  name,
  axes: ["z", "y", "x"].map((n) => ({ name: n, type: "space", unit })),
});

/** A change to a collection document: to its top collection (its members, systems and transforms). */
export type Edit =
  | { op: "rename"; name: string }
  /** `join`: the top collection's images are joined to it, each where its own file puts it. */
  | { op: "addSystem"; name: string; unit: string; join?: boolean }
  | { op: "renameSystem"; id: string; name: string }
  | { op: "removeSystem"; id: string }
  /** `into`: the system it is placed in as its own file places it (none: joined to nothing yet). */
  | { op: "addMember"; name: string; url: string; unit?: string; labels?: boolean; into?: string }
  | { op: "removeMember"; id: string }
  | { op: "addTransform"; transform: any }
  | { op: "setTransform"; index: number; transform: any }
  | { op: "removeTransform"; index: number };

/**
 * The top collection's array `key` (coordinateSystems or
 * coordinateTransformations) where `readCollection` reads it: in its
 * scene, or its attributes; made in the scene when there is none.
 */
function listOf(ome: any, key: string): any[] {
  ome.attributes ??= {};
  const a = ome.attributes;
  if (Array.isArray(a.scene?.[key])) return a.scene[key];
  if (Array.isArray(a[key])) return a[key];
  a.scene ??= {};
  a.scene[key] = [];
  return a.scene[key];
}

/** Every id and name in a document's tree (members, systems), so a new one is not a twin. */
function idsIn(ome: any): Set<string> {
  const out = new Set<string>();
  const visit = (n: any) => {
    for (const k of [n?.id, n?.name]) if (typeof k === "string") out.add(k.toLowerCase());
    const scene = n?.attributes?.scene ?? n?.attributes ?? {};
    for (const s of [...(scene.coordinateSystems ?? []), ...(n?.attributes?.coordinateSystems ?? [])]) for (const k of [s?.id, s?.name]) if (typeof k === "string") out.add(k.toLowerCase());
    (n?.nodes ?? []).forEach(visit);
  };
  visit(ome);
  return out;
}

/** The document after `edit`, a copy (the one given is left as it was). */
export function editCollection(document: any, edit: Edit): any {
  const doc = structuredClone(document);
  const ome = doc?.ome ?? doc?.attributes?.ome ?? doc;
  const key = (r: unknown) => refId(r);
  switch (edit.op) {
    case "rename":
      ome.name = edit.name;
      break;
    case "addSystem": {
      const system = systemOf(freshId(edit.name, idsIn(ome)), edit.name, edit.unit);
      listOf(ome, "coordinateSystems").push(system);
      if (edit.join) for (const node of ome.nodes ?? []) if (node.type === "multiscale") listOf(ome, "coordinateTransformations").push(asItsFileSays(node, readSystem(system)));
      break;
    }
    case "renameSystem": {
      const system = listOf(ome, "coordinateSystems").find((s) => String(s.id ?? s.name) === edit.id);
      if (system === undefined) break;
      // A system known only by its name keeps that as its id, which its transforms use.
      system.id ??= system.name;
      system.name = edit.name;
      break;
    }
    case "removeSystem": {
      const systems = listOf(ome, "coordinateSystems");
      systems.splice(0, systems.length, ...systems.filter((s) => String(s.id ?? s.name) !== edit.id));
      const ts = listOf(ome, "coordinateTransformations");
      ts.splice(0, ts.length, ...ts.filter((t) => key(t.input) !== edit.id && key(t.output) !== edit.id));
      break;
    }
    case "addMember": {
      ome.nodes ??= [];
      // Names are unique within a collection.
      const names = new Set(ome.nodes.map((n: any) => String(n.name)));
      let name = edit.name;
      for (let n = 2; names.has(name); ++n) name = `${edit.name} ${n}`;
      const node = nodeOf({ ...edit, name }, idsIn(ome));
      ome.nodes.push(node);
      const into = listOf(ome, "coordinateSystems").find((s) => String(s.id ?? s.name) === edit.into);
      if (into === undefined) break;
      listOf(ome, "coordinateTransformations").push(asItsFileSays(node, readSystem(into)));
      break;
    }
    case "removeMember": {
      const gone = (ome.nodes ?? []).find((n: any) => String(n.id ?? n.name) === edit.id);
      if (gone === undefined) break;
      ome.nodes = ome.nodes.filter((n: any) => n !== gone);
      // Its transforms go with it: those from or to it, or to its own systems.
      const its = new Set([gone.id, gone.name, ...(gone.attributes?.scene?.coordinateSystems ?? gone.coordinateSystems ?? gone.attributes?.coordinateSystems ?? []).map((s: any) => s.id ?? s.name)].filter(Boolean).map(String));
      const ts = listOf(ome, "coordinateTransformations");
      ts.splice(0, ts.length, ...ts.filter((t) => !its.has(key(t.input)) && !its.has(key(t.output))));
      break;
    }
    case "addTransform":
      listOf(ome, "coordinateTransformations").push(edit.transform);
      break;
    case "setTransform":
      listOf(ome, "coordinateTransformations")[edit.index] = edit.transform;
      break;
    case "removeTransform":
      listOf(ome, "coordinateTransformations").splice(edit.index, 1);
      break;
  }
  return doc;
}
