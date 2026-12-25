/**
 * A panel's part that runs one kind of installed tool: which tool, its
 * settings, where it runs, the run with its progress, and what came of it.
 * Used by Registration (bending, templates) and the Atlas (fitting an atlas).
 * The Outside tools panel has its own, for tools that take one image.
 */
import type { InstalledTool, InstalledTools, PlatformContext, RunnerJob } from "@ngplatform/sdk";
import { button, el, field, region, type StatusLine, select, statusLine } from "@ngplatform/sdk/dom";
import { aboutTool, control, placesFor } from "./controls.js";
import { changedSettings, defaults, type Value, type Values } from "./form.js";

export type How = "fit" | "template";

const ADD = "python -m ngplatform_runner tools add";

/** The tools of some kinds that are installed on this computer, and what the panel says when there are none. */
export class ToolList {
  private list: InstalledTools | undefined;
  private why: string | undefined;
  private asking = false;
  /** Draws the panel's part again. */
  update: (() => void) | undefined;

  constructor(
    private readonly ctx: PlatformContext,
    private readonly hows: How[],
    /** What the kinds do, for the sentences that say it cannot be done: "Bending". */
    private readonly doing: string,
  ) {}

  /** Asks which tools are installed: once, when the panel is first shown with a runner, and by "Look again". */
  async ask(fresh = false): Promise<void> {
    if (this.asking || !this.ctx.runner.available() || (this.list !== undefined && !fresh)) return;
    this.asking = true;
    this.why = undefined;
    try {
      this.list = await this.ctx.runner.tools(fresh);
    } catch (e) {
      this.why = (e as Error).message;
    } finally {
      this.asking = false;
      this.update?.();
    }
  }

  of(how: How): InstalledTool[] {
    return (this.list?.tools ?? []).filter((t) => t.how === how);
  }

  /** Nothing to run: what is missing, and how to have it. Empty while there is a tool. */
  missing(): { element: HTMLElement; sync(): void } {
    const part = region((state: string) => {
      if (state === "") return null;
      const again = button("Look again", () => void this.ask(true));
      if (state === "unpaired") return [el("p", { class: "hint" }, `${this.doing} runs on your own computer, through the runner. None is paired.`), el("div", { class: "row" }, button("Pair this computer…", () => void this.ctx.commands.invoke("settings.open", { section: "compute" })))];
      if (state === "asking") return el("p", { class: "hint" }, "Asking which tools are installed…");
      if (state === "none") {
        const offered = (this.list?.offered ?? []).filter((t) => this.hows.includes(t.how as How));
        return [
          el("p", { class: "hint" }, offered.length === 0 ? "No tool that bends is installed on this computer, and its block runner has none to offer: update it." : "No tool that bends is installed on this computer. Add one at a terminal there, then look again:"),
          offered.length === 0 ? null : el("ul", { class: "list" }, ...offered.map((t) => el("li", { class: "tools-offered" }, el("div", {}, t.title), el("code", { class: "mono" }, `${ADD} ${t.name}`)))),
          el("div", { class: "row" }, again),
        ];
      }
      return [el("p", { class: "error" }, state), el("div", { class: "row" }, again)];
    });
    return {
      element: part,
      sync: () => {
        const paired = this.ctx.runner.available();
        if (paired) void this.ask();
        const some = this.hows.some((how) => this.of(how).length > 0);
        part.update(!paired ? "unpaired" : this.why !== undefined ? this.why : this.list === undefined ? "asking" : (this.list.why ?? (some ? "" : "none")));
      },
    };
  }
}

/** One of a panel's parts at a time: the runs that share this wait for one another. */
export interface Busy {
  now: boolean;
}

export interface RunOptions<Made> {
  how: How;
  /** The button's words. */
  go: string;
  busy: Busy;
  /** Why it cannot run as things are, beside what the tool itself lacks; undefined when it can. */
  hindrance(): string | undefined;
  /** The work: what to ask for, the run (`run`), and what follows. */
  work(tool: InstalledTool): Promise<void>;
  /** What was made last, as the panel says it. */
  said(made: Made): (HTMLElement | null)[];
}

/** One kind of tool in a panel. */
export class ToolRun<Made> {
  made: Made | undefined;
  /** Where it runs: "" the processor, else a card's number. */
  place = "";
  private name = "";
  private job: RunnerJob | undefined;
  private readonly values = new Map<string, Values>();
  private readonly wrong = new Map<string, string>();
  private line: StatusLine | undefined;

  constructor(
    private readonly ctx: PlatformContext,
    private readonly tools: ToolList,
    private readonly o: RunOptions<Made>,
  ) {}

  private get tool(): InstalledTool | undefined {
    const tools = this.tools.of(this.o.how);
    return tools.find((t) => t.name === this.name) ?? tools[0];
  }
  private valuesOf(tool: InstalledTool): Values {
    return { ...defaults(tool), ...this.values.get(tool.name) };
  }
  private update(): void {
    this.tools.update?.();
  }

  problem(text: string): void {
    if (this.line) this.line.error(text);
    else this.ctx.ui.toast(text, "error");
  }
  /** Says how a step that is no job of the runner goes; "" takes it away. */
  progress(text: string): void {
    if (text === "") this.line?.clear();
    else this.line?.progress(text);
  }

  private hindrance(): string | undefined {
    const tool = this.tool;
    if (tool === undefined) return "";
    if (tool.problem) return tool.problem;
    if (tool.needs_card && placesFor(this.ctx, tool).length === 0) return "This tool needs a graphics card, and none that works was found on this computer.";
    return this.o.hindrance() ?? [...this.wrong.values()][0];
  }

  /** Runs a job to its end; the finished job, or undefined when it failed or was cancelled (which is said). */
  async run(kind: string, title: string, args: Record<string, unknown>): Promise<RunnerJob | undefined> {
    const keep = (job: RunnerJob | undefined) => {
      this.job = job;
      this.update();
    };
    try {
      const started = await this.ctx.runner.start(kind, args);
      keep(started);
      const done = await this.ctx.runner.wait(started.id, keep);
      if (done.state === "failed") this.problem(`${title} failed: ${done.message}`);
      return done.state === "done" ? done : undefined;
    } finally {
      keep(undefined);
    }
  }

  /** The tool itself, with its settings and where it runs. */
  runTool(tool: InstalledTool, args: Record<string, unknown>): Promise<RunnerJob | undefined> {
    this.made = undefined;
    return this.run(this.o.how, tool.title, { tool: tool.name, ...args, settings: changedSettings(tool, this.valuesOf(tool)), ...(this.place === "" ? {} : { cards: [this.place] }) });
  }

  /** Begins the work, unless something hinders it. */
  async start(): Promise<void> {
    const { tool } = this;
    const { busy } = this.o;
    if (tool === undefined || busy.now || this.hindrance() !== undefined) return;
    busy.now = true;
    this.line?.clear();
    this.update();
    try {
      await this.o.work(tool);
    } catch (e) {
      this.problem((e as Error).message);
    } finally {
      busy.now = false;
      this.update();
    }
  }

  render(): { elements: HTMLElement[]; sync(): void } {
    const line = (this.line = statusLine());
    const { go } = this.o;
    const chooser = region((tools: [string, string][]) => (tools.length < 2 ? null : field("With", select(tools, this.name, (v) => ((this.name = v), this.wrong.clear(), this.update()), "Tool"))));
    const about = region((tool: InstalledTool | null) => (tool === null ? null : el("details", { class: "tools-licence" }, el("summary", {}, `About ${tool.title}`), ...aboutTool(tool))));
    const settings = region((key: { name: string; settings: InstalledTool["settings"] } | null) => {
      const { tool } = this;
      if (key === null || tool === undefined) return null;
      const values = this.valuesOf(tool);
      const change = (name: string) => (v: Value) => (this.values.set(tool.name, { ...this.valuesOf(tool), [name]: v }), this.update());
      const told = (name: string) => (text: string) => (this.wrong[text === "" ? "delete" : "set"](name, text), this.update());
      return Object.entries(tool.settings ?? {}).map(([name, s]) => control(s, values[name], change(name), told(name)));
    }, { class: "grid-2" });
    const where = region((options: [string, string][]) => (options.length === 0 ? null : field("Runs on", select(options, this.place, (v) => (this.place = v), "Runs on"), { info: "A graphics card is much faster. Others may be using it: its memory in use says so." })));
    const start = button(go, () => void this.start());
    const why = el("p", { class: "hint", hidden: true });
    const running = region((job: { id: string; message: string; progress: number | null } | null) =>
      job === null
        ? null
        : el(
            "div",
            { class: "tools-job" },
            el("progress", { max: 1, value: job.progress !== null && job.progress > 0 ? job.progress : undefined, "aria-label": go }),
            el("p", { class: "note" }, job.message),
            button("Cancel", () => void this.ctx.runner.cancel(job.id).catch((e) => this.problem((e as Error).message))),
          ),
    );
    const made = region((key: Made | null) => (key === null || this.made === undefined ? null : this.o.said(this.made)));
    return {
      elements: [chooser, settings, where, about, el("div", { class: "row" }, start), why, running, line, made],
      sync: () => {
        const { tool, job } = this;
        this.name = tool?.name ?? "";
        chooser.update(this.tools.of(this.o.how).map((t) => [t.name, t.title]));
        about.update(tool ?? null);
        settings.update(tool === undefined ? null : { name: tool.name, settings: tool.settings });
        const at = placesFor(this.ctx, tool);
        if (!at.some(([v]) => v === this.place)) this.place = at[0]?.[0] ?? "";
        where.update(at);
        const not = this.hindrance();
        start.disabled = this.o.busy.now || not !== undefined;
        why.hidden = !not || job !== undefined;
        why.textContent = not ?? "";
        running.update(job === undefined ? null : { id: job.id, progress: job.progress, message: job.state === "queued" ? "Waiting for another job to end" : job.message || "Starting…" });
        made.update(this.made ?? null);
      },
    };
  }

  /** The panel is gone: a run goes on, and says how it ended in a message. */
  hide(): void {
    this.line = undefined;
  }
}
