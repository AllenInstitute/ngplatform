/**
 * Playing the bookmarks as a tour: from one to the next in order, resting at
 * each, until the last, a pause, or the user doing something in the views.
 * Played again after a pause, it goes on from where it was; else from the
 * bookmark shown, or the first.
 * Pure but for its timer: the moves are the plugin's.
 */

/** Time to rest at a bookmark, ms. */
export const REST_MS = 2500;

export interface TourSteps {
  /** The bookmarks' ids now, in order (they may change while it plays). */
  ids(): readonly string[];
  /** The bookmark last gone to, and whether the views still stand there. */
  current(): { id: string; there: boolean } | undefined;
  /** Goes to a bookmark; false when stopped on the way.  `first`: the tour's first move. */
  go(id: string, first: boolean): Promise<boolean>;
  /** It began or ended. */
  changed(): void;
}

/** Where a tour begins: on from the bookmark shown, back to the one it was paused at (`left`) when the views have moved from it, else at the first. */
export function startOf(ids: readonly string[], current: { id: string; there: boolean } | undefined, left?: string): number {
  const at = current === undefined ? -1 : ids.indexOf(current.id);
  if (at < 0) return 0;
  if (!current!.there) return current!.id === left ? at : 0;
  return at === ids.length - 1 ? 0 : at + 1;
}

export class Tour {
  private run = 0;
  private playing_ = false;
  /** The bookmark it is at, or going to; and the one a pause left it at. */
  private at: string | undefined;
  private left: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private rested: ((on: boolean) => void) | undefined;

  constructor(
    private readonly steps: TourSteps,
    private readonly rest = REST_MS,
  ) {}

  get playing(): boolean {
    return this.playing_;
  }

  async play(): Promise<void> {
    if (this.playing_) return;
    const run = ++this.run;
    const on = () => this.playing_ && this.run === run;
    this.playing_ = true;
    this.steps.changed();
    let id: string | undefined = this.steps.ids()[startOf(this.steps.ids(), this.steps.current(), this.left)];
    let ended = false;
    for (let first = true; id !== undefined; first = false) {
      this.at = id;
      if (!(await this.steps.go(id, first)) || !on()) break;
      const next = (): string | undefined => {
        const ids = this.steps.ids();
        const at = ids.indexOf(id!);
        return at < 0 ? undefined : ids[at + 1];
      };
      if ((ended = next() === undefined) || !(await this.pauseFor(this.rest)) || !on()) break;
      id = next();
    }
    // Paused, and perhaps played again meanwhile: that run is not this one's to end.
    if (this.run !== run) return;
    this.pause();
    if (ended) this.left = undefined;
  }

  pause(): void {
    if (!this.playing_) return;
    this.playing_ = false;
    this.left = this.at;
    this.endRest(false);
    this.steps.changed();
  }

  private pauseFor(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      this.rested = resolve;
      this.timer = setTimeout(() => this.endRest(true), ms);
    });
  }

  private endRest(on: boolean): void {
    clearTimeout(this.timer);
    const rested = this.rested;
    this.rested = undefined;
    rested?.(on);
  }
}
