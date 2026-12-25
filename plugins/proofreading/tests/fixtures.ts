/** A context with what the plugin uses, and a proofreading service that lives in the test. */
import { vi } from "vitest";
import type { Json, PlatformContext } from "@ngplatform/sdk";
import { fakeJobs, fakeViewTools } from "@ngplatform/sdk/testing";
import type { Edit, Kind, SkeletonData, Step, Task, Synapse } from "../client.js";

export const URL_ = "http://localhost:8767";

/** A scene in 8 x 8 x 40 nm voxels, and time. */
export function fakeContext(state?: unknown) {
  const ng = {
    dimensions: { x: [8e-9, "m"], y: [8e-9, "m"], z: [40e-9, "m"], t: [1, "s"] },
    position: [100, 100, 10, 3],
    layers: [] as Json[],
  };
  let cursor: { active: boolean; position: number[]; values: Record<string, unknown> } = { active: false, position: [], values: {} };
  const state_ = { value: state };
  const stateListeners = new Set<() => void>();
  const savedListeners = new Set<() => void>();
  const panels = new Map<string, (host: HTMLElement) => (() => void) | void>();
  const commands = new Map<string, () => unknown>();
  const settings = new Map<string, unknown>();
  const steps: { undo?: { label: string; time: number }; redo?: { label: string; time: number } } = {};
  const context = new Map<string, unknown>();
  const subscriptions: (() => void)[] = [];
  const views = fakeViewTools({ centre: () => ng.position });
  // One section, 1000 pixels square, a pixel a voxel.
  const panel = {
    kind: "2d",
    element: { clientWidth: 1000, clientHeight: 1000 },
    project: ([x, y, z]: number[]) => ({ x, y, depth: z - ng.position[2] }),
  };
  const raw = {
    views,
    viewer: {
      layers: () => ng.layers.map((l) => ({ name: l.name as string, type: l.type, visible: true, sources: [l.source as string] })),
      layerSpec: (name: string) => ng.layers.find((l) => l.name === name),
      getState: () => ng,
      statePart: (key: string) => (ng as unknown as Json)[key],
      patchState: (edit: (s: Json) => void) => edit(ng as unknown as Json),
      onStateChanged: (f: () => void) => (stateListeners.add(f), () => stateListeners.delete(f)),
      onLayersChanged: () => () => {},
      cursor: () => ({ names: [], units: [], ...cursor }),
      setPosition: vi.fn((p: number[]) => void (ng.position = [...p])),
      visibleSegments: () => undefined,
      reloadData: vi.fn(),
      panels: () => [panel],
      onRendered: () => () => {},
    },
    workspace: {
      undoSteps: () => steps,
      addDataset: vi.fn((d: { source: string; name: string; kind: string }) => void ng.layers.push({ name: d.name, type: d.kind, source: d.source })),
    },
    state: {
      get: () => state_.value,
      set(v: unknown) {
        state_.value = JSON.parse(JSON.stringify(v));
        for (const f of [...savedListeners]) f();
      },
      onChanged: (f: () => void) => (savedListeners.add(f), () => savedListeners.delete(f)),
    },
    settings: { get: (k: string) => settings.get(k), set: (k: string, v: unknown) => void settings.set(k, v) },
    context: { set: (k: string, v: unknown) => void context.set(k, v) },
    jobs: fakeJobs().jobs,
    ui: {
      panel: (id: string, render: (host: HTMLElement) => (() => void) | void) => (panels.set(id, render), () => panels.delete(id)),
      showPanel: vi.fn(),
      toast: vi.fn(),
      overlay: () => ({ element: document.createElement("div"), dispose: () => {} }),
    },
    commands: { register: (id: string, run: () => unknown) => (commands.set(id, run), () => commands.delete(id)), invoke: vi.fn(async (id: string) => id) },
    hosts: { list: () => [], get: () => undefined, onChanged: () => () => {} },
    log: { error: vi.fn(), info: vi.fn() },
    subscriptions,
  };
  return {
    ctx: raw as unknown as PlatformContext,
    raw,
    /** The ends of the workspace's own undo history. */
    steps,
    ng,
    views,
    panels,
    commands,
    context,
    state: () => state_.value,
    toasts: () => raw.ui.toast.mock.calls.map((c) => c[0] as string),
    /** The mouse over a view at a global position, over `values` in its layers. */
    point: (position: number[], values: Record<string, unknown> = {}) => void (cursor = { active: true, position, values }),
  };
}

export const storage = () => {
  const kept = new Map<string, string>();
  return { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
};

/** The browser's windows: one sign-in window at a time, which the test answers for. */
export function fakeWindows(blocked = false) {
  const listeners = new Set<(e: { origin: string; source: unknown; data: unknown }) => void>();
  const opened: { url: string; closed: boolean; close(): void }[] = [];
  return {
    opened,
    listeners,
    open: (url: string) => {
      if (blocked) return null;
      const w = { url, closed: false, close: () => void (w.closed = true) };
      opened.push(w);
      return w;
    },
    onMessage: (f: (e: { origin: string; source: unknown; data: unknown }) => void) => (listeners.add(f), () => void listeners.delete(f)),
    say: (data: unknown, from: { origin?: string; source?: unknown } = {}) => [...listeners].forEach((f) => f({ origin: new URL(URL_).origin, source: opened.at(-1), data, ...from })),
  };
}

export const skeletonData = (id: string, rows: [number, number, number, number, number][], last_op = 0): SkeletonData => ({
  id,
  last_op,
  nodes: rows.map((r) => r[0]),
  parents: rows.map((r) => r[1]),
  positions: rows.flatMap((r) => r.slice(2)),
  radii: rows.map(() => 50),
  confidence: rows.map(() => 5),
  tags: {},
  reviewed: {},
});

/** A service with one project; the skeleton one makes the simple edits, the segments one answers as told. */
export function fakeService(kind: Kind, o: { token?: string; account?: string; role?: "view" | "edit"; public?: boolean; surfaces?: string; layered?: boolean; older?: boolean } = {}) {
  const log: Edit[] = [];
  const tasks: Task[] = [];
  const names: Record<string, string> = {};
  const asked: { method: string; path: string; body: Json }[] = [];
  /** Skeleton "1": 1 - 2 - 3, with 4 on 2; skeleton "9": 90 - 91. */
  const held: Record<string, SkeletonData> = {
    "1": skeletonData("1", [[1, 0, 800, 800, 400], [2, 1, 1600, 800, 400], [3, 2, 2400, 800, 400], [4, 2, 1600, 1600, 400]]),
    "9": skeletonData("9", [[90, 0, 4000, 4000, 400], [91, 90, 4800, 4000, 400]]),
  };
  /** Answers for the calls a test cares about: a value, or an error's text. */
  const answers: Record<string, unknown> = {};
  let next = 100;
  const entry = (user: string, what: string, extra: Partial<Edit> = {}): number => {
    log.unshift({ op: (log[0]?.op ?? 0) + 1, time: Date.now() / 1000, user, kind: what, detail: {}, undone: false, objects: [], ...extra });
    return log[0].op;
  };
  const edit = (what: string, steps: Step[]) => {
    const op = entry("me", what, { objects: ["1"] });
    held["1"].last_op = op;
    let last = 0;
    return steps.reduce((_, step) => {
      const made = one(op, step, last);
      last = made.node ?? last;
      return made;
    }, {} as { op: number; node?: number });
  };
  let synapse: Synapse | undefined;
  const one = (op: number, step: Step, last: number): { op: number; node?: number; synapse?: number } => {
    const s = held["1"];
    if (step.do === "synapse") return { op, synapse: (synapse = { id: next++, xyz: step.xyz, user: "me", links: [] }).id };
    if (step.do === "link") {
      synapse!.links.push({ node: step.node, relation: step.relation, skeleton: s.nodes.includes(step.node) ? "1" : "9" });
      if (s.nodes.includes(step.node)) s.synapses = [...(s.synapses ?? []), { synapse: synapse!.id, node: step.node, relation: step.relation, confidence: 5, xyz: synapse!.xyz }];
      return { op, node: step.node, synapse: synapse!.id };
    }
    if (step.do === "set") s.radii[s.nodes.indexOf(step.id)] = step.radius ?? 0;
    if (step.do === "tag" && step.on) (s.tags[step.label] ??= []).push(step.id);
    if (step.do === "create" || step.do === "insert") {
      const node = next++;
      s.nodes.push(node);
      s.parents.push(step.parent === "last" ? last : (step.parent ?? 0));
      s.positions.push(...step.xyz);
      s.radii.push(step.radius ?? 0);
      s.confidence.push(5);
      if (step.do === "insert") for (const c of step.children) s.parents[s.nodes.indexOf(c)] = node;
      return { op, node, skeleton: "1" } as { op: number; node?: number };
    }
    return { op, ...(step.do === "delete" ? { parent: s.parents[s.nodes.indexOf(step.id)] } : {}) };
  };
  const service = {
    log,
    tasks,
    asked,
    held,
    answers,
    entry,
    /** What was asked at a path, bodies only. */
    bodies: (path: string) => asked.filter((a) => a.path === path).map((a) => a.body),
    fetch: (async (input: string, init: RequestInit = {}) => {
      const url = new URL(input);
      const path = url.pathname.slice(1);
      const body = init.body === undefined ? {} : (JSON.parse(init.body as string) as Json);
      asked.push({ method: init.method ?? "GET", path, body });
      const answer = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
      if (path === "auth_info") return answer({ login_url: `${URL_}/login`, ...(o.account === undefined ? {} : { sign_in: o.account }) });
      const given = (init.headers as Record<string, string>)?.Authorization;
      const known = o.token === undefined || given === `Bearer ${o.token}`;
      // Where anybody may look, one does without a token; one that is not known is still refused.
      if (!known && !(o.public === true && given === undefined)) return answer({ error: "Sign in" }, 401);
      const role = known ? (o.role ?? "edit") : "view";
      const project = { name: "trial", kind, links: { store: `${URL_}/store/trial/`, image: `${URL_}/image/trial/`, ...(kind === "segments" ? { graphene: `${URL_}/segmentation/table/trial` } : {}), ...(o.surfaces ? { surfaces: o.surfaces, changes: `${URL_}/v1/trial/` } : {}) } };
      if (path === "v1") return answer({ service: "proofread", version: 1, public: o.public ?? o.token === undefined, user: "me", role, projects: [project] });
      const call = path.replace(/^v1\/trial\//, "");
      if (call in answers) return answers[call] instanceof Error ? answer({ error: (answers[call] as Error).message }, 409) : answer(answers[call]);
      if (call === "info") return answer({ ...project, last_op: log[0]?.op ?? 0, bounds_nm: [[0, 0, 0], [1, 1, 1]], chunk_nm: [1, 1, 1], read_only: false, layered: o.layered ?? false, user: "me", role, image: null, attributes: ["radius", "confidence"], ...(o.older ? {} : { synapses: 0 }) });
      if (call.startsWith("synapse/")) return answer(synapse);
      if (call === "log") return answer(log.filter((e) => e.op > Number(url.searchParams.get("after") ?? 0)));
      if (call === "tasks") return answer(tasks);
      if (call === "tasks/next") {
        const t = tasks.find((x) => x.status === "open");
        if (t) Object.assign(t, { status: "assigned", assignee: "me" });
        return answer({ task: t ?? null });
      }
      if (call.startsWith("tasks/")) return answer(Object.assign(tasks.find((t) => String(t.id) === call.slice(6))!, body, body.status === "open" ? { assignee: null } : {}));
      if (call === "skeletons") return answer({ ids: Object.keys(held), names });
      if (call.startsWith("skeleton/")) return held[call.slice(9)] ? answer(held[call.slice(9)]) : answer({ error: "no such skeleton" }, 404);
      if (call.startsWith("object/")) return answer({ id: call.split("/")[1], name: names[call.split("/")[1]] ?? null, notes: {}, supervoxels: 3 });
      if (call === "edit") return answer(edit(body.kind as string, body.steps as Step[]));
      return answer({ error: `not in this test: ${call}` }, 404);
    }) as typeof fetch,
  };
  return service;
}

/** Lets the calls on their way come back. */
export const settle = async () => {
  for (let i = 0; i < 12; ++i) await new Promise((r) => setTimeout(r, 0));
};
