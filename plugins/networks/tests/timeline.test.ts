/** The timeline: a range moved along a column, kept in the link only once it stops. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type FakeDom, fakeDocument } from "@ngplatform/sdk/testing";
import { parseTable } from "@ngplatform/sdk/table";
import { LOOK } from "../look.js";
import type { Networks } from "../model.js";
import { network } from "../network.js";
import { Timeline } from "../timeline.js";

let dom: FakeDom;
beforeEach(() => {
  vi.useFakeTimers();
  dom = fakeDocument();
});
afterEach(() => {
  dom.restore();
  vi.useRealTimers();
});

function model() {
  const data = network("n", parseTable("l", "source,target,day\na,b,0\nb,c,50\nc,a,100\n"), { source: "source", target: "target" });
  const m = {
    data,
    look: { ...LOOK },
    asked: [] as { range: [number, number]; quiet: boolean }[],
    save: vi.fn(),
    changed: vi.fn(),
    ask(which: "points" | "links", patch: { ranges: Record<string, [number, number]> }, quiet = false) {
      m.look = { ...m.look, [which]: { ...m.look[which], ...patch } };
      m.asked.push({ range: patch.ranges.day, quiet });
    },
  };
  return m;
}

it("moves a tenth of the column along it, from its start, and round again", () => {
  const m = model();
  const t = new Timeline(m as unknown as Networks);
  t.play("links", "day");
  expect(m.asked[0]).toEqual({ range: [0, 10], quiet: true });
  vi.advanceTimersByTime(1000);
  expect(m.asked.at(-1)!.range[0]).toBeCloseTo((100 * 1000) / 15000);
  vi.advanceTimersByTime(12600);
  expect(m.asked.every(({ range: [lo, hi] }) => lo >= 0 && hi <= 100 + 1e-9 && Math.abs(hi - lo - 10) < 1e-9)).toBe(true);
  expect(m.asked.at(-1)!.range[0]).toBeLessThan(5);
  expect(m.save).not.toHaveBeenCalled();
});

it("has one Stop for as long as it plays, which keeps where it stopped", () => {
  const m = model();
  const t = new Timeline(m as unknown as Networks);
  const host = dom.host();
  host.append(t.element);
  expect(t.element.hidden).toBe(true);
  t.play("links", "day");
  const stop = dom.find(host, "button", "Stop");
  vi.advanceTimersByTime(500);
  expect(dom.find(host, "button", "Stop")).toBe(stop);
  stop.click();
  expect(m.save).toHaveBeenCalledTimes(1);
  const n = m.asked.length;
  vi.advanceTimersByTime(1000);
  expect(m.asked.length).toBe(n);
  expect(t.element.hidden).toBe(true);
  // On from there.
  t.play("links", "day");
  expect(m.asked.at(-1)!.range).toEqual(m.asked[n - 1].range);
  t.dispose();
});
