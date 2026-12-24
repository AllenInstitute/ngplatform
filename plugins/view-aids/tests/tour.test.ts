import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startOf, Tour } from "../tour.js";

/** A tour over `ids` whose moves finish at once (or are held in `moves`), and where it has been. */
function make(ids: string[], held = false) {
  const been: string[] = [];
  const moves: ((arrived: boolean) => void)[] = [];
  let current: { id: string; there: boolean } | undefined;
  const changed = vi.fn();
  const tour = new Tour(
    {
      ids: () => ids,
      current: () => current,
      go: (id, first) => {
        been.push(first ? `first ${id}` : id);
        current = { id, there: !held };
        return held ? new Promise((resolve) => moves.push(resolve)) : Promise.resolve(true);
      },
      changed,
    },
    1000,
  );
  return { tour, been, moves, changed, at: (id: string, there: boolean) => (current = { id, there }) };
}

describe("the tour", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("starts at the first, on from the one shown, or back at the one left on the way", () => {
    const ids = ["a", "b", "c"];
    expect(startOf(ids, undefined)).toBe(0);
    expect(startOf(ids, { id: "gone", there: true })).toBe(0);
    expect(startOf(ids, { id: "a", there: true })).toBe(1);
    expect(startOf(ids, { id: "b", there: false }, "b")).toBe(1);
    expect(startOf(ids, { id: "b", there: false })).toBe(0);
    expect(startOf(ids, { id: "c", there: true })).toBe(0);
  });

  it("rests at each, ends at the last, and marks only its first move as a step of its own", async () => {
    const { tour, been, changed } = make(["a", "b", "c"]);
    void tour.play();
    await vi.advanceTimersByTimeAsync(999);
    expect(been).toEqual(["first a"]);
    expect(tour.playing).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(been).toEqual(["first a", "b", "c"]);
    expect(tour.playing).toBe(false);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("pauses while resting and goes on from there", async () => {
    const { tour, been } = make(["a", "b", "c"]);
    void tour.play();
    await vi.advanceTimersByTimeAsync(500);
    tour.pause();
    await vi.advanceTimersByTimeAsync(5000);
    expect(been).toEqual(["first a"]);
    void tour.play();
    await vi.advanceTimersByTimeAsync(500);
    expect(been).toEqual(["first a", "first b"]);
  });

  it("goes back to where it was paused when the views have moved, but starts afresh once it has ended", async () => {
    const { tour, been, at } = make(["a", "b"]);
    void tour.play();
    await vi.advanceTimersByTimeAsync(500);
    tour.pause();
    at("a", false);
    void tour.play();
    await vi.advanceTimersByTimeAsync(1500);
    expect(been).toEqual(["first a", "first a", "b"]);
    expect(tour.playing).toBe(false);
    at("b", false);
    void tour.play();
    await vi.advanceTimersByTimeAsync(0);
    expect(been[3]).toBe("first a");
  });

  it("paused on the way and played again at once, runs once", async () => {
    const { tour, been, moves } = make(["a", "b"], true);
    void tour.play();
    await vi.advanceTimersByTimeAsync(0);
    tour.pause();
    void tour.play();
    moves[0](false);
    await vi.advanceTimersByTimeAsync(0);
    expect(tour.playing).toBe(true);
    expect(been).toEqual(["first a", "first a"]);
    moves[1](true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(been).toEqual(["first a", "first a", "b"]);
  });

  it("follows the order as it is now, and ends when its view is deleted", async () => {
    const ids = ["a", "b", "c"];
    const { tour, been } = make(ids);
    void tour.play();
    await vi.advanceTimersByTimeAsync(500);
    ids.splice(0, 3, "a", "c", "b");
    await vi.advanceTimersByTimeAsync(600);
    expect(been).toEqual(["first a", "c"]);
    ids.splice(1, 1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(tour.playing).toBe(false);
  });
});
