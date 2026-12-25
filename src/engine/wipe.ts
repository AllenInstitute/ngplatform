/**
 * Layers drawn only right of a line in the sections, so what is beneath
 * them shows on its left: a plugin's before and after (Filters).  Shown for
 * a while, never saved in the link.
 *
 * Neuroglancer draws a section's layers one after another into the
 * section's own framebuffer, which is the view's size, with nothing clipped
 * (its SliceView.updateRendering).  A wiped layer's draw is run inside a
 * scissor box from the line to the view's right edge: no shader is changed,
 * so nothing is compiled or read again, and any layer kind can be wiped.
 * A layer can also be left out of every view, the 3-D one too (`"hidden"`).
 */

/** What of a Neuroglancer render layer this uses. */
export interface WipeTarget {
  gl: WebGL2RenderingContext;
  /** With `sliceView` in its context: a section's drawing (a render layer of the 3-D view's own has none). */
  draw(context: { sliceView?: unknown; projectionParameters?: { width: number; height: number; viewportNormalInCanonicalCoordinates?: ArrayLike<number> } }, ...rest: unknown[]): void;
  redrawNeeded: { dispatch(): void };
}

/**
 * A fraction of a view's width it starts at; nowhere; or only in the
 * sections looked at along a direction (of the three displayed dimensions,
 * in lengths), those turned at most 45° from it.
 */
export type Wipe = number | "hidden" | { along: readonly [number, number, number] };

/** Whether a section with this normal is looked at along a direction. */
export function looksAlong(normal: ArrayLike<number>, along: ArrayLike<number>): boolean {
  const dot = normal[0] * along[0] + normal[1] * along[1] + normal[2] * along[2];
  // A hair over, so that a section halfway shows it.
  return Math.abs(dot) >= Math.hypot(normal[0], normal[1], normal[2]) * Math.hypot(along[0], along[1], along[2]) * (Math.SQRT1_2 - 1e-6);
}

export class Wipes {
  /** Where each wiped layer (by name) starts: a fraction of a view's width, or not drawn at all. */
  private readonly at = new Map<string, Wipe>();
  /** The render layers whose draw is wrapped, and the layer's name each was wrapped for. */
  private readonly wrapped = new Map<WipeTarget, string>();

  /** `targets`: the render layers a layer has now (made afresh when its source or specification changes). */
  constructor(private readonly targets: (layer: string) => readonly WipeTarget[]) {}

  get any(): boolean {
    return this.at.size > 0;
  }

  /** Draws `layer` only from `at` (0 to 1 across each section) rightwards, or nowhere, or only in some sections; undefined: whole again. */
  set(layer: string, at: Wipe | undefined): void {
    if (at === undefined) {
      if (!this.at.delete(layer)) return;
    } else {
      const within = typeof at !== "number" ? at : Math.min(1, Math.max(0, at));
      if (JSON.stringify(this.at.get(layer)) === JSON.stringify(within)) return;
      this.at.set(layer, within);
    }
    this.apply();
    for (const target of this.targets(layer)) target.redrawNeeded.dispatch();
  }

  /** Before each frame: wraps the render layers made since the last, and lets go of those gone or no longer wiped. */
  apply(): void {
    const wanted = new Map<WipeTarget, string>();
    for (const layer of this.at.keys()) for (const target of this.targets(layer)) wanted.set(target, layer);
    for (const target of [...this.wrapped.keys()]) {
      if (wanted.has(target)) continue;
      // The class's own draw again.
      delete (target as Partial<WipeTarget>).draw;
      this.wrapped.delete(target);
    }
    for (const [target, layer] of wanted) {
      const known = this.wrapped.has(target);
      this.wrapped.set(target, layer);
      if (known) continue;
      const draw = target.draw;
      target.draw = (context, ...rest) => {
        const at = this.at.get(this.wrapped.get(target) ?? "");
        if (at === "hidden") return;
        const size = context.projectionParameters;
        if (typeof at === "object" && context.sliceView !== undefined && size !== undefined) {
          if (size.viewportNormalInCanonicalCoordinates !== undefined && !looksAlong(size.viewportNormalInCanonicalCoordinates, at.along)) return;
          return draw.call(target, context, ...rest);
        }
        if (typeof at !== "number" || context.sliceView === undefined || size === undefined) return draw.call(target, context, ...rest);
        const { gl } = target;
        const left = Math.round(at * size.width);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(left, 0, Math.max(0, size.width - left), size.height);
        try {
          draw.call(target, context, ...rest);
        } finally {
          gl.disable(gl.SCISSOR_TEST);
        }
      };
    }
  }
}
