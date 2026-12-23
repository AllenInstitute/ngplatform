/** Taking a picture: its sizes and qualities by name, and how long is left. Pure. */
import { LIMITS } from "./limits.js";

/** Sizes offered by name, in pixels. */
export const SIZES: { id: string; name: string; width: number; height: number }[] = [
  { id: "screen", name: "Small, 1280 × 720", width: 1280, height: 720 },
  { id: "slide", name: "Slide, 1920 × 1080", width: 1920, height: 1080 },
  { id: "square", name: "Square, 2048 × 2048", width: 2048, height: 2048 },
  { id: "print", name: "Large, 3840 × 2160", width: 3840, height: 2160 },
];

/** The size named that these pixels are; "" for one set by number. */
export function sizeOf(width: number, height: number): string {
  return SIZES.find((s) => s.width === width && s.height === height)?.id ?? "";
}

/** Qualities by name: the samples a movie's frame has a pixel (a picture has twice as many). */
export const QUALITIES: { id: string; name: string; samples: number; about: string }[] = [
  { id: "quick", name: "Quick", samples: 16, about: "Grainy: for checking the look and the framing." },
  { id: "good", name: "Good", samples: 128, about: "For slides and screens." },
  { id: "fine", name: "Fine", samples: 512, about: "For print and see-through looks: four times the light paths of Good." },
];

/** The quality these samples are; "" for a number of one's own. */
export function qualityOf(samples: number): string {
  return QUALITIES.find((q) => q.samples === samples)?.id ?? "";
}

/** The samples a pixel of a picture has: twice a movie frame's, within the most asked for. */
export function stillSamples(samples: number): number {
  return Math.min(LIMITS.maxSamples, samples * 2);
}

/** A length of time in a few words. */
export function duration(seconds: number): string {
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))} s`;
  const m = seconds / 60;
  if (m < 90) return `${Math.round(m)} min`;
  return `${(m / 60).toFixed(1)} h`;
}

/** How long is left of work `done` (0 to 1) after `seconds`, in words; "" while it is too early to say. */
export function timeLeft(done: number, seconds: number): string {
  if (!(done >= 0.02) || seconds < 2 || done >= 1) return "";
  return `about ${duration((seconds / done) * (1 - done))} left`;
}
