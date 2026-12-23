/**
 * The key light set by hand: a ball lit from where the light is, as the camera sees it; drag across it (or use the
 * arrow keys) to move the light. The middle lights from straight ahead, the rim from the side.
 */
import { el } from "@ngplatform/sdk/dom";

/** A point on the ball (-1..1 across, up) as the light's degrees around and up from the camera. */
export function ballAngles(x: number, y: number): { azimuth: number; elevation: number } {
  const l = Math.hypot(x, y);
  if (l > 1) [x, y] = [x / l, y / l];
  const z = Math.sqrt(Math.max(0, 1 - x * x - y * y));
  const clean = (v: number) => Math.round((v * 180) / Math.PI) + 0;
  return { azimuth: clean(Math.atan2(x, z)), elevation: clean(Math.asin(Math.max(-1, Math.min(1, y)))) };
}

export interface LightBall {
  readonly element: HTMLCanvasElement;
  /** Shows a light in camera space (x right, y up, z toward the viewer). */
  set(direction: readonly number[]): void;
}

const SIDE = 72;

/** `on`: the light moved to these degrees, `done` once let go. `now`: the degrees it is at, for the arrow keys. */
export function lightBall(now: () => { azimuth: number; elevation: number }, on: (a: { azimuth: number; elevation: number }, done: boolean) => void): LightBall {
  const canvas = el("canvas", { class: "ar-ball", width: 2 * SIDE, height: 2 * SIDE, tabindex: "0", role: "group", "aria-label": "Where the light comes from: drag, or use the arrow keys", title: "Drag to move the light" });
  let shown = "";
  const at = (e: PointerEvent) => {
    const r = canvas.getBoundingClientRect();
    return ballAngles(((e.clientX - r.left) / r.width) * 2 - 1, 1 - ((e.clientY - r.top) / r.height) * 2);
  };
  let dragging = false;
  canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    dragging = true;
    canvas.setPointerCapture(e.pointerId);
    on(at(e), false);
  });
  canvas.addEventListener("pointermove", (e) => dragging && on(at(e), false));
  const end = (e: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    on(at(e), true);
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("keydown", (e) => {
    const by = { ArrowLeft: [-5, 0], ArrowRight: [5, 0], ArrowUp: [0, 5], ArrowDown: [0, -5] }[e.key];
    if (by === undefined || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    const a = now();
    on({ azimuth: Math.max(-180, Math.min(180, a.azimuth + by[0])), elevation: Math.max(-90, Math.min(90, a.elevation + by[1])) }, true);
  });
  return {
    element: canvas,
    set(d) {
      const key = d.map((v) => v.toFixed(3)).join();
      if (key === shown) return;
      shown = key;
      const g = canvas.getContext?.("2d");
      if (!g) return;
      const n = canvas.width, image = g.createImageData(n, n);
      for (let j = 0; j < n; ++j)
        for (let i = 0; i < n; ++i) {
          const x = ((i + 0.5) / n) * 2 - 1, y = 1 - ((j + 0.5) / n) * 2, q = x * x + y * y;
          if (q >= 1) continue;
          const lit = Math.max(0, x * d[0] + y * d[1] + Math.sqrt(1 - q) * d[2]);
          const o = 4 * (j * n + i);
          image.data[o] = image.data[o + 1] = image.data[o + 2] = 40 + 195 * Math.sqrt(lit);
          // A pixel's edge, not a stair.
          image.data[o + 3] = 255 * Math.min(1, ((1 - Math.sqrt(q)) * n) / 2);
        }
      g.putImageData(image, 0, 0);
    },
  };
}
