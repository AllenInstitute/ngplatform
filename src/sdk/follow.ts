/**
 * The layer a tool works on follows the layer selected in Layers, the same
 * way in every plugin.
 */
import type { Disposer, PlatformContext } from "./types.js";

/**
 * Follows the selection for a tool.  `layer()` is the layer last selected
 * that the tool can use; it is undefined until one is selected after the
 * tool started, so that a scene opened from a link shows the layer the link
 * names.  Selecting a layer the tool cannot use changes nothing.
 *
 * Nothing is saved: a selection is not a change to the workspace.  Use
 * `layer()` before the layer saved, save it with the first change made on
 * it, and call `chosen()` when the person picks a layer in the panel: that
 * one stays until another layer is selected.
 *
 *     const follow = new FollowSelection(ctx, (name) => images().includes(name), () => update());
 *     ctx.subscriptions.push(() => follow.dispose());
 *     const layer = () => follow.layer() ?? saved.layer ?? images()[0];
 */
export class FollowSelection {
  private selected: string | undefined;
  private scene: string | undefined;
  private taken: string | undefined;
  private readonly off: Disposer;

  constructor(
    private readonly ctx: { workspace: Pick<PlatformContext["workspace"], "selectedLayer" | "onChanged" | "scenes"> },
    private readonly usable: (layer: string) => boolean,
    changed: () => void,
  ) {
    this.selected = ctx.workspace.selectedLayer();
    this.scene = this.active();
    this.off = ctx.workspace.onChanged(() => {
      const [now, scene] = [ctx.workspace.selectedLayer(), this.active()];
      if (scene !== this.scene) {
        // Another scene comes with its own selection, and what was saved in it.
        this.scene = scene;
        this.selected = now;
        this.taken = undefined;
        return;
      }
      if (now === this.selected) return;
      this.selected = now;
      if (now === undefined || now === this.taken || !usable(now)) return;
      this.taken = now;
      changed();
    });
  }

  private active(): string | undefined {
    return this.ctx.workspace.scenes().find((s) => s.active)?.id;
  }

  /** The layer selected since the start, or since one was picked in the panel. */
  layer(): string | undefined {
    if (this.taken !== undefined && !this.usable(this.taken)) return undefined;
    return this.taken;
  }

  /** A layer was picked in the panel: it stays until another is selected. */
  chosen(): void {
    this.taken = undefined;
  }

  dispose(): void {
    this.off();
  }
}
