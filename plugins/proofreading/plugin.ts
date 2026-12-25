/**
 * Proofreading skeletons and segmentations through the service that keeps
 * the edits (zarr-vectors-tools' `zvtools proofread`).  The session
 * (./session.ts) is the project and its edits; an editor for each kind of
 * project works through it; the panel (./panel.ts) and the overlay
 * (./overlay.ts) show them.
 */
import type { PlatformContext, PluginModule } from "@ngplatform/sdk";
import { EDITING, PROOFREADING_PANEL, SKELETONS } from "./manifest.js";
import { Overlay } from "./overlay.js";
import { type Parts, renderPanel, toTask } from "./panel.js";
import { SegmentEditor } from "./segment_editor.js";
import type { Windows } from "./client.js";
import { readSaved, Session } from "./session.js";
import { SkeletonEditor } from "./skeleton_editor.js";
import type { Tracer } from "./tracer.js";

/** The parts, wired together. */
export function start(ctx: PlatformContext, storage: Pick<Storage, "getItem" | "setItem" | "removeItem">, fetchImpl?: typeof fetch, windows?: Windows, makeTracer?: () => Promise<Tracer>): Parts & { dispose(): void } {
  const session = new Session(ctx, storage, fetchImpl, windows);
  const skeletons = new SkeletonEditor(session, makeTracer);
  const segments = new SegmentEditor(session);
  const parts: Parts = { session, skeletons, segments };
  const overlay = new Overlay(ctx);
  const kind = () => session.info?.kind;

  session.onEdits = (edits, all) => (kind() === "skeletons" ? skeletons : segments).outdated(edits, all);
  session.onReverted = (result) => (kind() === "skeletons" ? skeletons : segments).reverted(result);

  let project: unknown;
  let dimensions = "";
  const draw = () => overlay.show(kind() === "skeletons" ? skeletons.drawing() : kind() === "segments" ? segments.drawing() : undefined);
  const changed = () => {
    if (project !== session.api) {
      // Another project, or none: nothing of the last one is held.
      project = session.api;
      skeletons.mode = segments.mode = "off";
      skeletons.clear();
      segments.clear();
      segments.about = undefined;
    }
    ctx.context.set(EDITING, session.mayEdit);
    ctx.context.set(SKELETONS, session.mayEdit && kind() === "skeletons");
    draw();
  };
  const offs = [
    session.onChanged(changed),
    // The first layer to load gives the scene its dimensions: what is drawn is placed by them.
    ctx.viewer.onStateChanged(() => {
      const now = JSON.stringify(ctx.viewer.statePart?.("dimensions") ?? null);
      if (now === dimensions) return;
      dimensions = now;
      skeletons.placeHandle();
      draw();
    }),
  ];

  // At the mouse, with the keys: only in a section has the mouse a place of its own.
  const here = (run: (at: number[]) => unknown) => () => {
    const { active, position } = ctx.viewer.cursor();
    if (active) return run([...position]);
    ctx.ui.toast("Put the mouse over a view first.");
  };
  const as = (mode: "add" | "insert" | "select" | "join" | "synapse") => here((at) => skeletons.act(mode, at, "2d"));
  const commands: Record<string, () => unknown> = {
    show: () => ctx.ui.showPanel(PROOFREADING_PANEL),
    undo: () => session.undo(),
    redo: () => session.redo(),
    nextTask: async () => {
      if ((await session.nextTask()) !== undefined) await toTask(parts);
    },
    addHere: as("add"),
    insertHere: as("insert"),
    selectHere: as("select"),
    joinHere: as("join"),
    synapseHere: as("synapse"),
    traceHere: here((at) => {
      const nm = session.toNm(at);
      if (nm !== undefined) return skeletons.traceOn(nm);
    }),
    keep: skeletons.keep,
    drop: skeletons.drop,
    split: skeletons.split,
    remove: skeletons.remove,
    toggleEnd: skeletons.toggleEnd,
    back: () => skeletons.go("back"),
    branch: () => skeletons.go("branch"),
    openEnd: () => skeletons.go("open"),
    centre: () => skeletons.go("here"),
  };
  for (const [id, run] of Object.entries(commands)) offs.push(ctx.commands.register(`proofreading.${id}`, () => void run()));

  // A link with a project in it, which the app may read only after its plugins start.
  // Its layers are in the link too, so only the service is asked for.
  let followed = "";
  const follow = () => {
    const { place, project: name } = readSaved(ctx.state.get());
    const now = JSON.stringify([place, name]);
    if (place === undefined || now === followed) return;
    followed = now;
    if (now === JSON.stringify([session.place, session.info?.name])) return;
    void session.connect(place).then((ok) => ok && name !== undefined && session.open(name, false));
  };
  offs.push(ctx.state.onChanged(follow));
  follow();

  return {
    ...parts,
    dispose() {
      offs.forEach((off) => off());
      skeletons.dispose();
      segments.dispose();
      session.dispose();
      overlay.dispose();
      ctx.context.set(EDITING, false);
      ctx.context.set(SKELETONS, false);
    },
  };
}

export const plugin: PluginModule = {
  activate(ctx: PlatformContext) {
    const parts = start(ctx, localStorage);
    ctx.ui.panel(PROOFREADING_PANEL, (host) => {
      const off = renderPanel(host, parts);
      return () => {
        off();
        // Out of sight, a click must not edit.
        parts.skeletons.mode = parts.segments.mode = "off";
      };
    });
    ctx.subscriptions.push(() => parts.dispose());
  },
};
