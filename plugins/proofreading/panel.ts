/** The Proofreading panel: the project, what is edited, tasks and the history. */
import { button, card, el, field, iconButton, numberInput, readout, region, select, statusLine } from "@ngplatform/sdk/dom";
import type { Edit, Place } from "./client.js";
import { serviceUrl } from "./client.js";
import type { SegmentEditor, Mode as SegmentMode, Side } from "./segment_editor.js";
import { readRelease, releaseUrl, roleText, showRelease, showStore } from "./release.js";
import type { Session } from "./session.js";
import { CLOSED } from "./skeleton.js";
import type { SkeletonEditor, Mode as SkeletonMode } from "./skeleton_editor.js";
import { mmText } from "@ngplatform/sdk/format";

export interface Parts {
  session: Session;
  skeletons: SkeletonEditor;
  segments: SegmentEditor;
}

/** Skeletons and edits listed at most. */
const LISTED = 100;
const HISTORY = 20;
const STACK = { class: "stack" };

const STARTING = "Proofreading works on a service that keeps the edits: zvtools proofread, from zarr-vectors-tools. Try it with `zvtools proofread example FOLDER`, then `zvtools proofread serve FOLDER`, and connect to http://localhost:8767. A computer paired in Settings → Compute can run it too: start its runner with --service proofread='zvtools proofread serve FOLDER'.";

/** A name over several controls: a `field` is a label, whose first control a click on the name would press. */
const titled = (name: string, ...content: Node[]) => el("div", { class: "stack" }, el("span", { class: "faint" }, name), ...content);

/** Buttons of which one is on. */
function choice<T extends string>(label: string, options: [T, string][], current: () => T, choose: (value: T) => void): HTMLElement & { sync(): void } {
  const buttons = options.map(([value, text]) => ({ value, button: button(text, () => choose(value), undefined, "btn small") }));
  const box = el("div", { class: "segmented", role: "group", "aria-label": label }, ...buttons.map((b) => b.button));
  const sync = () => {
    for (const b of buttons) {
      const on = b.value === current();
      b.button.classList.toggle("active", on);
      b.button.setAttribute("aria-pressed", String(on));
    }
  };
  sync();
  return Object.assign(box, { sync });
}

export function renderPanel(host: HTMLElement, parts: Parts): () => void {
  const { session, skeletons, segments } = parts;
  const status = statusLine();
  const project = region(() => projectPart(session), STACK);
  const projectCard = card("proofreading.project", "Project", { open: true, info: STARTING }, project);
  const edit = region((key: [string | undefined]) => (key[0] === "skeletons" ? skeletonPart(session, skeletons) : key[0] === "segments" ? segmentPart(session, segments) : []), STACK);
  const tasks = region(() => taskPart(parts), STACK);
  const history = region(() => historyPart(session), STACK);
  const releases = region(() => releasePart(session, status), STACK);
  const releaseCard = card("proofreading.release", "Releases", { info: "A release is a finished copy of a project at one moment. It is read where it lies, with no service: any web address of its folder will do." }, releases);
  releases.update([]);
  const tasksCard = card("proofreading.tasks", "Tasks", { open: true }, tasks);
  const historyCard = card("proofreading.history", "History", { info: "Every edit is kept, with who made it. An edit can be undone on its own while nothing later changed the same objects." }, history);
  host.append(el("div", { class: "stack" }, projectCard, edit, tasksCard, historyCard, releaseCard, status));

  const sync = () => {
    const open = session.info;
    project.update([session.place, session.connecting, session.about, open?.name, session.wantsToken, session.signInWith, session.hosts()]);
    edit.update([open?.kind]);
    for (const part of edit.querySelectorAll<HTMLElement & { renew?(): void }>("[data-renew]")) part.renew?.();
    tasksCard.hidden = historyCard.hidden = open === undefined;
    tasks.update([open?.name, session.task, session.tasks.filter((t) => t.status === "open").length, session.mayEdit]);
    history.update([open?.name, session.history, session.mayEdit]);
    if (session.problem !== undefined) status.error(session.problem);
    else if (session.pending > 0) status.progress(session.pending === 1 ? "Saving…" : `Saving ${session.pending} edits…`);
    else status.clear();
  };
  sync();
  const offs = [session.onChanged(sync), session.ctx.hosts.onChanged(sync)];
  return () => offs.forEach((off) => off());
}

/** Kept up to date in place: `renew` runs at every change. */
const live = <E extends HTMLElement>(e: E, renew: () => void): E => {
  e.setAttribute("data-renew", "");
  renew();
  return Object.assign(e, { renew });
};

// --------------------------------------------------------------- project

function projectPart(session: Session): Node[] {
  const { about, place } = session;
  const hosts = session.hosts();
  const kept = session.ctx.settings.get<string>("url") ?? "";
  const out: Node[] = [];
  const connect = (to: Place, token?: string) => {
    if ("url" in to) session.ctx.settings.set("url", to.url);
    void session.connectAgain(to, token);
  };
  const address = el("input", { type: "text", value: place !== undefined && "url" in place ? place.url : kept || "http://localhost:8767", "aria-label": "Address of the proofreading service", spellcheck: "false" });
  const go = () => {
    const url = serviceUrl(address.value);
    if (url === undefined) session.ctx.ui.toast("That is not an address.", "error");
    else connect({ url });
  };
  address.addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Enter") go();
  });
  if (hosts.length > 0) {
    out.push(el("div", { class: "row" }, ...hosts.map((name) => button(name, () => connect({ host: name }), `The proofreading service on ${name}`))));
  }
  out.push(field("Service", el("div", { class: "row" }, address, button(session.connecting ? "Connecting…" : "Connect", go))));
  if (session.wantsToken && place !== undefined) {
    const token = el("input", { type: "password", autocomplete: "current-password", "aria-label": "Your token" });
    const sign = () => connect(place, token.value);
    token.addEventListener("keydown", (e) => {
      if ((e as KeyboardEvent).key === "Enter") sign();
    });
    const why = session.info?.role === "edit" ? "Your sign-in has ended. Sign in again to go on." : about === undefined ? "This service asks who you are." : "You can look. Sign in to edit.";
    const account = session.signInWith;
    if (account !== undefined) out.push(titled("Your account", el("div", { class: "row" }, button(`Sign in with ${account}`, () => void session.signIn(), "Opens the service's sign-in page in a window")), el("span", { class: "hint" }, why)));
    out.push(field(account === undefined ? "Your token" : "Or a token you were given", el("div", { class: "row" }, token, button(account === undefined ? "Sign in" : "Use it", sign)), account === undefined ? why : undefined));
  }
  if (about === undefined) return out;
  if (about.projects.length === 0) return [...out, el("div", { class: "hint" }, "This service has no project yet.")];
  const options: [string, string][] = about.projects.map((p) => [p.name, `${p.name} (${p.kind})`]);
  const picked = session.info?.name ?? "";
  out.push(field("Project", select([...(picked === "" ? [["", "Choose…"] as [string, string]] : []), ...options], picked, (name) => name !== "" && void session.open(name), "Project")));
  if (session.info !== undefined) {
    out.push(
      el("div", { class: "row" }, el("span", { class: "hint" }, session.mayEdit ? `Edits are ${session.info.user}'s.` : "Open for looking only."), el("span", { class: "spacer" }), button("Show its layers", () => session.showLayers(), "Adds the project's layers to this scene again")),
      ...(session.hasSurfaces ? [el("div", { class: "row" }, el("span", { class: "hint" }, "Its surfaces were made beforehand."), el("span", { class: "spacer" }), button("Show surfaces", () => session.showSurfaces(), "Adds a layer that reads them from their store, and asks the service only for what edits changed"))] : []),
    );
  }
  if (session.layersShut) {
    out.push(el("p", { class: "hint error" }, "Neuroglancer can sign its layers in over https only. For them to load, serve it over https, or let anyone look without a token (--public)."));
  }
  return out;
}

// -------------------------------------------------------------- release

function releasePart(session: Session, status: ReturnType<typeof statusLine>): Node[] {
  const { ctx } = session;
  const address = el("input", { type: "text", value: ctx.settings.get<string>("release") ?? "", placeholder: "https://…/release/", "aria-label": "Address of a release's folder", spellcheck: "false" });
  const found = el("div", STACK);
  const open = async () => {
    const url = releaseUrl(address.value);
    if (url === undefined) return ctx.ui.toast("Give the web address of a release's folder.", "error");
    status.progress("Reading the release…");
    try {
      const release = await readRelease(url, session.fetchImpl);
      ctx.settings.set("release", url);
      status.clear();
      showRelease(ctx, release);
      found.replaceChildren(
        el("div", {}, `${release.project}, version ${release.version} of ${release.time.slice(0, 10)}: ${release.segments} segments`),
        ...(release.description ? [el("div", { class: "hint" }, release.description)] : []),
        ...release.stores.map((s) => el("div", { class: "row" }, el("span", {}, roleText(s)), el("span", { class: "spacer" }), button("Show", () => showStore(ctx, release, s), `Adds ${roleText(s)} to this scene`, "btn small"))),
      );
    } catch (e) {
      status.error((e as Error).message);
    }
  };
  address.addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Enter") void open();
  });
  return [field("Release", el("div", { class: "row" }, address, button("Open", () => void open()))), found];
}

// ------------------------------------------------------------- skeletons

function skeletonPart(session: Session, e: SkeletonEditor): Node[] {
  const modes: [SkeletonMode, string][] = [
    ["off", "Off"],
    ["select", "Select"],
    ["add", "Add"],
    ["insert", "Insert"],
    ["join", "Join"],
  ];
  const mode = choice("What a click does", modes, () => e.mode, (m) => (e.mode = m));
  const does: Record<SkeletonMode, string> = {
    off: "Clicks are the viewer's.",
    select: "Click a skeleton or one of its nodes. Drag the selected node to move it.",
    add: "Click in a section: a node joined to the selected one. Click a node to go on from it.",
    insert: "Click in a section by a link: a node on it.",
    join: "Click another skeleton: it is joined, at that node, to the selected one.",
  };
  const said = el("div", { class: "hint" });
  const part = (key: () => unknown, render: () => Node[]) => {
    const r = region(render, STACK);
    return live(r, () => r.update(key()));
  };
  const about = part(
    () => [e.skeleton?.id, e.name, e.skeleton?.lastOp, e.skeleton?.nodes.size, e.skeleton?.reviewed.size, session.mayEdit],
    () => aboutSkeleton(session, e),
  );
  const node = part(
    () => [e.node, e.node?.parent, e.node?.radius, e.node?.confidence, e.node?.tags, session.mayEdit],
    () => aboutNode(session, e),
  );
  const list = skeletonList(session, e);
  return [
    card(
      "proofreading.edit",
      "Skeleton",
      { open: true, info: "Keys: Alt+A add a node at the mouse, Alt+I insert one, Alt+G select the nearest, Alt+J join what is under the mouse, Alt+X cut above the node, Alt+Backspace delete it, Alt+E mark an end, Alt+[ and Alt+] go to the last and next branch, Alt+O to the next open end, Alt+C centre on the node. Ctrl+Z undoes and Ctrl+Y redoes, your edits and the workspace's changes as one history." },
      titled("A click", live(mode, () => (mode.sync(), said.replaceChildren(does[e.mode])))),
      said,
      undoRow(session),
      about,
      node,
    ),
    card("proofreading.skeletons", "All skeletons", {}, list),
  ];
}

const undoRow = (session: Session) =>
  el("div", { class: "row" }, button("Undo", () => void session.undo(), "Your last edit"), button("Redo", () => void session.redo(), "Your last edit undone"));

function aboutSkeleton(session: Session, e: SkeletonEditor): Node[] {
  const { skeleton } = e;
  if (skeleton === undefined) return [el("div", { class: "hint" }, "No skeleton is chosen. Select one, or add a node to begin a new one.")];
  const name = el("input", { type: "text", value: e.name, placeholder: "No name", "aria-label": "Its name", disabled: !session.mayEdit });
  name.addEventListener("change", () => void e.rename(name.value));
  const open = skeleton.openEnds().length;
  return [
    field(`Skeleton ${skeleton.id}`, name),
    el(
      "div",
      { class: "readout" },
      `${skeleton.nodes.size} nodes, ${mmText(skeleton.length() / 1e6)}, ${open} open end${open === 1 ? "" : "s"}, ${Math.round((100 * skeleton.reviewed.size) / skeleton.nodes.size)}% reviewed`,
    ),
    el("div", { class: "row" }, button("Next open end", () => e.go("open"), "Alt+O"), button("New skeleton", () => (e.clear(), (e.mode = "add")), "The next node you add begins one")),
  ];
}

function aboutNode(session: Session, e: SkeletonEditor): Node[] {
  const { node, skeleton } = e;
  if (node === undefined || skeleton === undefined) return [];
  const may = session.mayEdit;
  const has = (what: string) => session.info?.attributes === undefined || session.info.attributes.includes(what);
  const label = el("input", { type: "text", placeholder: "Add a tag", "aria-label": "Add a tag", disabled: !may });
  const add = () => {
    const text = label.value;
    label.value = "";
    void e.tag(text, true);
  };
  label.addEventListener("keydown", (k) => {
    if ((k as KeyboardEvent).key === "Enter") add();
  });
  const act = (text: string, run: () => unknown, title: string) => {
    const b = button(text, () => void run(), title);
    b.disabled = !may;
    return b;
  };
  return [
    el(
      "div",
      { class: "row" },
      el("span", { class: "muted" }, node.parent === 0 ? "Root" : "Node"),
      readout(node.id),
      el("span", { class: "spacer" }),
      iconButton("first", "To the root", () => e.go("root")),
      iconButton("arrow-left", "To the last branch, towards the root (Alt+[)", () => e.go("back")),
      iconButton("target", "Centre on it (Alt+C)", () => e.go("here")),
      iconButton("arrow-right", "To the next branch or end (Alt+])", () => e.go("branch")),
    ),
    el(
      "div",
      { class: "grid-2" },
      has("radius") ? field("Radius (nm)", numberInput(Math.round(node.radius * 10) / 10, (v) => void e.setRadius(v), { min: 0, disabled: !may, "aria-label": "Radius in nanometres" })) : null,
      has("confidence") ? field("Confidence", Object.assign(select([...(node.confidence === 0 ? [["0", "not given"] as [string, string]] : []), ...["5", "4", "3", "2", "1"].map((v): [string, string] => [v, v])], String(node.confidence), (v) => void e.setConfidence(Number(v)), "Confidence in its link to its parent"), { disabled: !may })) : null,
    ),
    titled(
      "Tags",
      el(
        "div",
        { class: "stack" },
        node.tags.length > 0 ? el("div", { class: "row wrap" }, ...node.tags.map((t) => el("span", { class: "row" }, t, may ? iconButton("close", `Take the tag ${t} off`, () => void e.tag(t, false)) : null))) : null,
        el("div", { class: "row" }, label, act("Add tag", add, "Tags the selected node")),
      ),
    ),
    el(
      "div",
      { class: "row wrap" },
      act(node.tags.some((t) => CLOSED.has(t.toLowerCase())) && node.tags.includes("ends") ? "Not an end" : "It ends here", e.toggleEnd, "Marks a true end, so that it is no longer listed as open (Alt+E)"),
      act("Cut above", e.split, "This node and all below it become a skeleton of their own (Alt+X)"),
      act("Make root", e.reroot, "Turns the skeleton to begin here"),
      act("Reviewed to root", () => e.reviewed(), "Marks everything from here to the root as looked at"),
      act("Delete", e.remove, "Its children are joined to its parent (Alt+Backspace)"),
    ),
  ];
}

function skeletonList(session: Session, e: SkeletonEditor): Node {
  let ids: string[] = [];
  let names: Record<string, string> = {};
  const find = el("input", { type: "search", placeholder: "Find by number or name", "aria-label": "Find a skeleton" });
  const list = el("ul", { class: "list" });
  const count = el("div", { class: "hint" });
  const draw = () => {
    const wanted = find.value.trim().toLowerCase();
    const found = ids.filter((id) => wanted === "" || id.includes(wanted) || (names[id] ?? "").toLowerCase().includes(wanted));
    list.replaceChildren(...found.slice(0, LISTED).map((id) => el("li", {}, button(names[id] ? `${names[id]} (${id})` : id, () => void e.open(id).then(() => e.go("here")), "Edit this skeleton", "btn small"))));
    count.replaceChildren(found.length > LISTED ? `${LISTED} of ${found.length}: type to find others.` : `${found.length} skeleton${found.length === 1 ? "" : "s"}`);
  };
  find.addEventListener("input", draw);
  const read = async () => {
    try {
      ({ ids, names } = await session.api!.skeletons());
      draw();
    } catch (error) {
      count.replaceChildren((error as Error).message);
    }
  };
  void read();
  let last = session.history[0]?.op;
  // Read again when edits have made or removed skeletons.
  return live(el("div", { class: "stack" }, find, count, list), () => {
    const now = session.history[0]?.op;
    if (now !== last && session.api !== undefined) {
      last = now;
      void read();
    }
  });
}

// -------------------------------------------------------------- segments

function segmentPart(session: Session, e: SegmentEditor): Node[] {
  const modes: [SegmentMode, string][] = [
    ["off", "Off"],
    ["look", "Look up"],
    ["merge", "Merge"],
    ["split", "Split"],
    ["path", "Path"],
  ];
  const mode = choice("What a click does", modes, () => e.mode, (m) => (e.mode = m));
  const tool = region(() => toolPart(session, e), STACK);
  const about = region(() => aboutSegment(session, e), STACK);
  return [
    card(
      "proofreading.edit",
      "Segments",
      { open: true, info: "Click in a section or on a surface. Neuroglancer's own merge and multicut tools, in the layer's Graph tab, work on the same service, and their edits are in the history below. Ctrl+Z undoes your last edit or change to the workspace, whichever came last, and Ctrl+Y makes it again." },
      titled("A click", live(mode, () => mode.sync())),
      live(tool, () => tool.update([e.mode, e.ends, e.side, e.red, e.blue, e.preview?.links, e.path?.length, session.mayEdit, session.pending > 0])),
      undoRow(session),
      live(about, () => about.update([e.about, session.mayEdit])),
      button("Update what is shown", () => void e.latest(), "Shows the segments as they are now, in place of any that have been edited since"),
    ),
  ];
}

function toolPart(session: Session, e: SegmentEditor): Node[] {
  const busy = session.pending > 0 || !session.mayEdit;
  const run = (text: string, does: () => unknown, ready: boolean, main = false) => {
    const b = button(text, () => void does(), undefined, main ? "btn primary small" : "btn outline small");
    b.disabled = !ready;
    return b;
  };
  const clear = (any: boolean) => run("Clear", () => e.clear(), any);
  const places = `${e.ends.length} of 2 places picked`;
  switch (e.mode) {
    case "off":
      return [el("div", { class: "hint" }, "Clicks are the viewer's.")];
    case "look":
      return [el("div", { class: "hint" }, "Click a segment to show it and what is known of it.")];
    case "merge":
      return [
        el("div", { class: "hint" }, "Click the two segments where they should be one."),
        el("div", { class: "readout" }, e.ends.length === 2 && !e.mayMerge ? "Both places are on one segment already" : places),
        el("div", { class: "row" }, run("Merge the two", () => e.merge(), e.mayMerge && !busy, true), clear(e.ends.length > 0)),
      ];
    case "split": {
      const side = choice<Side>("The group clicks add to", [["red", `Red (${e.red.length})`], ["blue", `Blue (${e.blue.length})`]], () => e.side, (s) => ((e.side = s), session.changed()));
      const p = e.preview;
      return [
        el("div", { class: "hint" }, "Click places on one side, then change group and click the other side."),
        side,
        e.divides ? el("div", { class: "hint" }, "A supervoxel has places of both groups. It will be divided between them where it is narrowest, and then the segment is split.") : null,
        p === undefined
          ? null
          : el("div", { class: "readout" }, `${p.links} link${p.links === 1 ? "" : "s"} cut: ${p.parts.map((q) => `${q.supervoxels}${q.side === "sources" ? " red" : q.side === "sinks" ? " blue" : " apart from both"}`).join(", ")}`),
        el("div", { class: "row" }, run("Preview", () => e.look(), e.maySplit && !e.divides), run("Split the segment", () => e.split(), e.maySplit && !busy, true), clear(e.red.length + e.blue.length > 0)),
      ].filter((n) => n !== null);
    }
    case "path":
      return [
        el("div", { class: "hint" }, "Click two places on a segment to see the way it joins them."),
        el("div", { class: "readout" }, e.path === undefined ? places : `${mmText(e.path.length / 1e6)} along it`),
        el("div", { class: "row" }, clear(e.ends.length > 0)),
      ];
  }
}

function aboutSegment(session: Session, e: SegmentEditor): Node[] {
  const { about } = e;
  if (about === undefined) return [];
  const name = el("input", { type: "text", value: about.name ?? "", placeholder: "No name", "aria-label": "Its name", disabled: !session.mayEdit });
  name.addEventListener("change", () => void e.rename(name.value));
  const volume = about.volume_nm3 === undefined ? "" : `, ${(about.volume_nm3 / 1e9).toPrecision(3)} µm³`;
  return [
    field(`Segment ${about.id}`, name),
    el(
      "div",
      { class: "row" },
      el("span", { class: "readout" }, `${about.supervoxels} supervoxels${volume}${about.current === false ? ", edited since" : ""}`),
      about.position === undefined ? null : iconButton("target", "Go to it", () => session.goTo(about.position!)),
    ),
  ];
}

// ----------------------------------------------------------------- tasks

export async function toTask({ session, skeletons, segments }: Parts): Promise<void> {
  const { task } = session;
  if (task === undefined) return;
  if (task.point !== null) session.goTo(task.point);
  if (task.object === null) return;
  if (session.info?.kind === "skeletons") {
    await skeletons.open(task.object, task.node === null ? undefined : Number(task.node));
    if (skeletons.mode === "off") skeletons.mode = "select";
  } else {
    segments.reveal(task.object);
  }
}

function taskPart(parts: Parts): Node[] {
  const { session } = parts;
  const { task } = session;
  const open = session.tasks.filter((t) => t.status === "open").length;
  const next = async () => {
    if ((await session.nextTask()) !== undefined) await toTask(parts);
  };
  if (task === undefined) {
    if (session.tasks.length === 0) return [el("div", { class: "hint" }, "This project has no tasks.")];
    const b = button(open > 0 ? "Next task" : "No open tasks", () => void next());
    b.disabled = open === 0 || !session.mayEdit;
    return [el("div", { class: "row" }, b, el("span", { class: "hint" }, `${open} open, ${session.tasks.filter((t) => t.status === "done").length} done`))];
  }
  const end = (text: string, status: "done" | "skipped" | "open", title: string) => button(text, () => void session.endTask(status).then(() => (status === "open" ? undefined : next())), title);
  return [
    el("div", {}, task.title),
    ...(task.instructions === "" ? [] : [el("div", { class: "muted" }, task.instructions)]),
    el("div", { class: "row wrap" }, button("Go to it", () => void toTask(parts)), end("Done", "done", "Then the next one"), end("Skip", "skipped", "Then the next one"), end("Give back", "open", "Leaves it for somebody else")),
    el("div", { class: "hint" }, `${open} more open`),
  ];
}

// --------------------------------------------------------------- history

const when = (seconds: number) => {
  const ago = Date.now() / 1000 - seconds;
  if (ago < 60) return "now";
  if (ago < 3600) return `${Math.floor(ago / 60)} min ago`;
  if (ago < 86400) return `${Math.floor(ago / 3600)} h ago`;
  return new Date(seconds * 1000).toLocaleDateString();
};

function historyPart(session: Session): Node[] {
  const { history } = session;
  if (history.length === 0) return [el("div", { class: "hint" }, "No edits yet.")];
  const row = (e: Edit) => {
    const reversal = e.kind === "undo" || e.kind === "redo";
    const what = reversal ? `${e.kind} ${String(e.detail.undo ?? e.detail.redo ?? "")}` : e.kind;
    return el(
      "li",
      { class: "row" },
      readout(e.op),
      el("span", { class: e.undone ? "faint" : "" }, `${what}${e.undone ? " (undone)" : ""}`),
      el("span", { class: "spacer" }),
      el("span", { class: "hint" }, `${e.user}, ${when(e.time)}`),
      !e.undone && !reversal && session.mayEdit ? iconButton("undo", `Undo edit ${e.op}`, () => void session.undo(e.op)) : null,
    );
  };
  return [el("ul", { class: "list" }, ...history.slice(0, HISTORY).map(row))];
}
