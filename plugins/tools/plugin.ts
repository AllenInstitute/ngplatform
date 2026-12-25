/**
 * Outside tools: a panel that offers what the owner of this computer
 * installed at a terminal, draws a form from the tool's card, runs it on an
 * image through the runner, and adds the result as a layer.  The page names
 * a tool and its settings; what runs is in the installed card.
 */
import type { Disposer, InstalledTool, InstalledTools, PlatformContext, PluginModule, RunnerJob, ToolSetting } from "@ngplatform/sdk";
import { button, card, checkbox, el, emptyState, field, numberInput, region, select, statusLine } from "@ngplatform/sdk/dom";
import { asksDirection, defaults, DIRECTIONS, type Input, inputsOf, jobArgs, limits, needsText, numberFor, orientation, size, suggested, takes, unreadBy, type Value, type Values } from "./form.js";
import { TOOLS_PANEL } from "./manifest.js";

const ANOTHER = "another";
const ADD = "python -m ngplatform_runner tools add";

/** What is chosen, kept while the app is open and in no link: it names files on this computer. */
class Session {
  list: InstalledTools | undefined;
  tool = "";
  input = "";
  /** An image chosen under the runner's folders rather than in the scene. */
  file: Input | undefined;
  direction = ["", "", ""];
  values = new Map<string, Values>();
  jobs = new Map<string, RunnerJob>();
  readonly changed = new Set<() => void>();
  notify(): void {
    for (const f of [...this.changed]) f();
  }
  valuesOf(tool: InstalledTool): Values {
    const kept = this.values.get(tool.name) ?? {};
    return { ...defaults(tool), ...Object.fromEntries(Object.entries(kept).filter(([name]) => tool.settings?.[name] !== undefined)) };
  }
  set(tool: InstalledTool, name: string, value: Value): void {
    this.values.set(tool.name, { ...this.valuesOf(tool), [name]: value });
  }
}

/** One setting's control. `told` hears a wrong value ("" when it is right again). */
export function control(s: ToolSetting, value: Value, change: (value: Value) => void, told: (wrong: string) => void): HTMLElement {
  if (s.type === "bool") return el("div", {}, checkbox(s.title, value === true, change, s.help ? { info: s.help } : {}));
  const extra = s.help ? { info: s.help } : undefined;
  if (s.type === "choice") return field(s.title, select((s.choices ?? []).map((c) => [c, c]), String(value), change, s.title), extra);
  const { low, high, unit } = limits(s);
  const shown = s.type === "size" ? (size(value)?.value ?? 0) : Number(value);
  const box = numberInput(shown, (v) => {
    const got = numberFor(s, v);
    if ("wrong" in got) return told(got.wrong);
    told("");
    change(got.value);
  }, { min: low, max: high, step: s.type === "int" ? 1 : "any", "aria-label": s.title });
  const range = low !== undefined && high !== undefined ? `${low} to ${high}${unit === undefined ? "" : ` ${unit === "um" ? "µm" : unit}`}` : undefined;
  return field(s.title, box, { hint: range, ...extra });
}

/** Runs a tool to its end and adds what it made. Goes on when the panel is closed. */
async function run(ctx: PlatformContext, session: Session, tool: InstalledTool, args: Record<string, unknown>, name: string): Promise<void> {
  const started = await ctx.runner.start("tool", args);
  const keep = (job: RunnerJob) => {
    session.jobs.set(job.id, job);
    session.notify();
  };
  keep(started);
  void ctx.runner.wait(started.id, keep).then(
    async (done) => {
      if (done.state !== "done") {
        if (done.state === "failed") ctx.ui.toast(`${tool.title} failed: ${done.message}`, "error");
        return;
      }
      session.jobs.delete(done.id);
      session.notify();
      const [output] = done.outputs;
      try {
        await ctx.runner.open(output.path, { name, show: output.show, names: output.names });
        ctx.ui.toast(`${tool.title}: added ${name}`);
      } catch (e) {
        ctx.ui.toast(`${tool.title} is done, but ${output.path} could not be opened: ${(e as Error).message}`, "error");
      }
    },
    (e) => {
      session.jobs.delete(started.id);
      session.notify();
      ctx.log.error(`${tool.title}: ${(e as Error).message}`);
    },
  );
}

export function renderPanel(ctx: PlatformContext, host: HTMLElement, session = new Session()): Disposer {
  let gone = false;
  const wrong = new Map<string, string>();
  const status = statusLine();
  const toolOf = () => session.list?.tools.find((t) => t.name === session.tool);
  /** What the tool can be run on: images of the scene and the one chosen from a file; for a converter only a file it takes. */
  const inputs = () => [...inputsOf(ctx.viewer.layers()), ...(session.file ? [session.file] : [])].filter((i) => takes(toolOf(), i));
  const inputOf = () => inputs().find((i) => i.key === session.input);

  const read = async (fresh = false) => {
    if (!ctx.runner.available()) return sync();
    status.progress("Asking which tools are installed…");
    try {
      session.list = await ctx.runner.tools(fresh);
      if (gone) return;
      if (toolOf() === undefined) session.tool = session.list.tools[0]?.name ?? "";
      status.clear();
    } catch (e) {
      status.error((e as Error).message, { label: "Try again", run: () => void read(true) });
    }
    sync();
  };

  // ---- drawn once; each region again only when its key changes
  const missing = region((state: string) => {
    if (state === "unpaired") return emptyState("Tools run on your own computer, through the runner. None is paired.", { label: "Pair this computer…", run: () => void ctx.commands.invoke("settings.open", { section: "compute" }) });
    if (state === "" || session.list === undefined) return null;
    const { why, offered } = session.list;
    if (why !== null) return emptyState(why, { label: "Look again", run: () => void read(true) });
    return el(
      "div",
      {},
      emptyState("No tool is installed on this computer. Add one at a terminal there, then look again:", { label: "Look again", run: () => void read(true) }),
      offered.length > 0 ? el("ul", { class: "list" }, ...offered.map((t) => el("li", { class: "tools-offered" }, el("div", {}, t.title), el("code", { class: "mono" }, `${ADD} ${t.name}`)))) : null,
    );
  });

  const about = region((key: string) => {
    const tool = key === "" ? undefined : toolOf();
    if (tool === undefined) return null;
    const l = tool.licence;
    return [
      tool.problem ? el("p", { class: "error" }, tool.problem) : null,
      tool.about ? el("p", { class: "note first" }, tool.about) : null,
      tool.made_for ? el("p", { class: "note" }, el("strong", {}, "Made for: "), tool.made_for) : null,
      tool.not_for ? el("p", { class: "note" }, el("strong", {}, "Not for: "), tool.not_for) : null,
      needsText(tool) ? el("p", { class: "note" }, needsText(tool)) : null,
      l
        ? el(
            "details",
            { class: "tools-licence" },
            el("summary", {}, `Licence and citing: ${l.name}`),
            l.terms ? el("p", { class: "note" }, l.terms) : null,
            l.url && /^https:\/\//.test(l.url) ? el("p", { class: "note" }, el("a", { href: l.url, target: "_blank", rel: "noopener noreferrer" }, "The licence")) : null,
            ...(tool.cite ?? []).map((c) => el("p", { class: "note" }, `Cite: ${c}`)),
          )
        : null,
    ];
  });

  const chooser = region((key: string) => {
    const tools = JSON.parse(key) as [string, string][];
    return field("Tool", select(tools, session.tool, (name) => ((session.tool = name), wrong.clear(), sync()), "Tool"));
  });
  let chosenFiles = 0;
  const image = region((key: string) => {
    const [list, now, what] = JSON.parse(key) as [[string, string][], string, string];
    return field(what, select([...list, [ANOTHER, "A file on this computer…"]], now, (value) => (value === ANOTHER ? void another() : ((session.input = value), sync())), what));
  });
  const direction = region((show: boolean) =>
    !show
      ? null
      : el(
          "div",
          { class: "tools-direction" },
          el("p", { class: "note first" }, "Which way does each axis of the image point as its number grows?"),
          ...["z", "y", "x"].map((axis, k) => field(`Axis ${axis}`, select(DIRECTIONS, session.direction[k], (v) => ((session.direction[k] = v), sync()), `Axis ${axis} points`))),
        ),
  );
  const settings = region((name: string) => {
    const tool = name === "" ? undefined : toolOf();
    if (tool === undefined) return null;
    const values = session.valuesOf(tool);
    return Object.entries(tool.settings ?? {}).map(([key, s]) => control(s, values[key], (v) => (session.set(tool, key, v), sync()), (text) => (text === "" ? wrong.delete(key) : wrong.set(key, text), sync())));
  });
  const go = button("Run…", () => void start(), undefined, "btn primary");
  const why = el("p", { class: "note", hidden: true });
  const jobs = region((key: string) => {
    const running = JSON.parse(key) as [string, string, string, number | null, string][];
    return running.map(([id, title, state, progress, message]) =>
      el(
        "div",
        { class: "tools-job", "data-state": state },
        el("div", {}, title),
        el("progress", { max: 1, value: progress !== null && progress > 0 ? progress : undefined, "aria-label": title }),
        el("p", { class: state === "failed" ? "error" : "note" }, state === "queued" ? "Waiting for another job to end" : message || state),
        state === "failed" || state === "cancelled"
          ? button("Take off", () => (session.jobs.delete(id), session.notify()))
          : button("Cancel", () => void ctx.runner.cancel(id).catch((e) => status.error((e as Error).message))),
      ),
    );
  });
  const form = el(
    "div",
    {},
    card("tools.tool", "Tool", { open: true }, chooser, about),
    card("tools.image", "Image", { open: true }, image, direction),
    card("tools.settings", "Settings", { open: true }, settings, el("div", { class: "row" }, go), why),
  );
  host.append(missing, form, jobs, status);

  /** Why it cannot be run as things are; undefined when it can. */
  const hindrance = (): string | undefined => {
    const tool = toolOf();
    const input = inputOf();
    if (tool === undefined) return "Choose a tool.";
    if (tool.problem) return tool.problem;
    if (input === undefined) return tool.takes ? `Choose a file: ${tool.takes.join(", ")}.` : "Choose an image.";
    const local = input.path !== undefined || ctx.workspace.local.locate(input.source!) !== undefined || served(input.source!);
    if (!local) return "This image is read from the web, and tools run on images on this computer. Save it here first: in the Layers panel, its row's ⋯, Export as…";
    if (input.source !== undefined && !tool.takes) {
      const ending = unreadBy(input.source);
      if (ending !== undefined) return `Tools read NIfTI and OME-Zarr, not ${ending}. Write it as one first: in the Layers panel, its row's ⋯, Export as….`;
      const n = channels(input.source);
      if (n > 1) return `This image has ${n} channels, and a tool takes one. Write that one first: select its layer, then in the Layers panel, its row's ⋯, Export as….`;
    }
    if (asksDirection(tool, input)) {
      const o = orientation(session.direction);
      if ("wrong" in o) return o.wrong;
    }
    return [...wrong.values()][0];
  };

  /** How many channels an image of the scene has: its layers' own dimension. */
  const channels = (source: string): number => {
    const layer = ctx.viewer.layers().find((l) => l.sources[0] === source);
    const input = layer && ctx.viewer.layerTransform(layer.name)?.input;
    const at = input?.names.findIndex((n) => /^c['^]?$/.test(n)) ?? -1;
    return at === -1 || input?.bounds === undefined ? 1 : Math.round(input.bounds.upper[at] - input.bounds.lower[at]);
  };

  const sync = () => {
    if (gone) return;
    const paired = ctx.runner.available();
    const tools = session.list?.tools ?? [];
    missing.update(!paired ? "unpaired" : tools.length === 0 && session.list !== undefined ? `none ${session.list.why ?? session.list.offered.map((t) => t.name).join()}` : "");
    form.hidden = !paired || tools.length === 0;
    const have = inputs();
    if (!have.some((i) => i.key === session.input)) session.input = have[0]?.key ?? "";
    chooser.update(JSON.stringify(tools.map((t) => [t.name, t.title])));
    about.update(JSON.stringify(toolOf() ?? ""));
    image.update(JSON.stringify([[...(have.length === 0 ? [["", "Choose…"]] : []), ...have.map((i) => [i.key, i.label])], session.input, toolOf()?.takes ? "File" : "Image", chosenFiles]));
    direction.update(asksDirection(toolOf(), inputOf()));
    settings.update(toolOf() === undefined ? "" : `${session.tool} ${JSON.stringify(toolOf()!.settings ?? {})}`);
    const not = hindrance();
    go.disabled = not !== undefined;
    why.hidden = not === undefined;
    why.textContent = not ?? "";
    jobs.update(JSON.stringify([...session.jobs.values()].map((j) => [j.id, j.title, j.state, j.progress, j.message])));
  };

  /** Whether the runner itself serves a source (its stores have addresses on this computer). */
  const served = (source: string) => /^(?:[a-z0-9+-]+:\/\/)?https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/stores\//.test(source);

  const another = async () => {
    try {
      const tool = toolOf();
      const path = await ctx.runner.choose({ title: tool?.takes ? "The file to convert" : "The image to run the tool on", mode: "open", note: tool?.takes ? `Files ending in ${tool.takes.join(", ")}.` : "A NIfTI scan or an OME-Zarr image." });
      if (path !== undefined && !takes(tool, { key: "", label: "", path })) status.error(`${path.split(/[\\/]/).pop()}: ${tool?.takes ? `this tool reads ${tool.takes.join(", ")}` : "a NIfTI scan or an OME-Zarr image is needed"}.`);
      else if (path !== undefined) {
        status.clear();
        session.file = { key: `file:${path}`, label: path.split(/[\\/]/).pop() ?? path, path };
        session.input = session.file.key;
      }
    } catch (e) {
      status.error((e as Error).message);
    }
    ++chosenFiles; // The list is drawn again and says what is chosen, also when nothing was.
    sync();
  };

  const start = async () => {
    const tool = toolOf();
    const input = inputOf();
    if (tool === undefined || input === undefined || hindrance() !== undefined) return;
    go.disabled = true;
    try {
      const path = input.path ?? (await ctx.runner.pathOf(input.source!)) ?? (await find(input));
      if (path === undefined) return;
      const output = await ctx.runner.choose({ title: `${tool.title}: where the result goes`, mode: "save", suggested: suggested(path, tool, session.valuesOf(tool)) });
      if (output === undefined) return;
      const direct = asksDirection(tool, { ...input, path }) ? orientation(session.direction) : undefined;
      if (direct !== undefined && "wrong" in direct) return status.error(direct.wrong);
      status.clear();
      const result = Object.values(tool.results ?? {})[0]?.title ?? tool.title;
      await run(ctx, session, tool, jobArgs(tool, path, output, session.valuesOf(tool), direct?.value), tool.takes ? output.split(/[\\/]/).pop()!.replace(/\.ome\.zarr$/i, "") : `${input.label.replace(/(\.nii(\.gz)?|\.ome\.zarr|\.zarr)$/i, "")}: ${result}`);
    } catch (e) {
      status.error((e as Error).message, { label: "Look again", run: () => void read(true) });
    } finally {
      sync();
    }
  };
  /** A file opened in the browser: the page has its name and size, not its place. */
  const find = async (input: Input) => {
    const file = await ctx.workspace.local.sourceFile(input.source!);
    const name = file?.name ?? input.label;
    return ctx.runner.choose({ title: `Where is ${name}?`, mode: "open", find: { name, size: file?.size }, note: "The browser does not tell the page where an opened file is: choose it under the runner's folders." });
  };

  let paired = ctx.runner.available();
  const off = [
    ctx.viewer.onLayersChanged(sync),
    ctx.runner.onChanged(() => {
      const now = ctx.runner.available();
      if (now && !paired) void read(true);
      paired = now;
      sync();
    }),
  ];
  session.changed.add(sync);
  sync();
  void read();
  return () => {
    gone = true;
    session.changed.delete(sync);
    for (const f of off) f();
  };
}

export const plugin: PluginModule = {
  activate(ctx: PlatformContext) {
    const session = new Session();
    ctx.ui.panel(TOOLS_PANEL, (host) => renderPanel(ctx, host, session));
  },
};
