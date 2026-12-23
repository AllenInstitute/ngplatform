/**
 * What a person wants done to an image, each with the one step that does it
 * and a setting to start from: the Filters panel's pictures.  Anything else
 * (several steps, another kind) is the person's own.
 */
import { newStep, type Step, type StepKind } from "./pipeline.js";

export type PurposeId = "smooth" | "specks" | "sharpen" | "edges" | "flatten" | "vessels" | "bright";

export interface Purpose {
  id: PurposeId;
  /** Under its picture. */
  label: string;
  /** One line, once it is chosen: what is shown, and in what units. */
  what: string;
  kind: StepKind;
}

export const PURPOSES: readonly Purpose[] = [
  { id: "smooth", label: "Smooth noise", what: "Each voxel is a weighted average of those round it (Gaussian).", kind: "gaussian" },
  { id: "specks", label: "Remove specks", what: "Each voxel is the middle value of the cube round it (median): specks go, edges stay.", kind: "median" },
  { id: "sharpen", label: "Sharpen", what: "Fine detail is made stronger (unsharp mask). Noise is too.", kind: "sharpen" },
  { id: "edges", label: "Find edges", what: "How fast the image changes: bright where tissue meets tissue, in the image's units per voxel.", kind: "edges" },
  { id: "flatten", label: "Even background", what: "Each voxel less the average of its surroundings: slow shading goes. 0 is as bright as its surroundings.", kind: "flatten" },
  { id: "vessels", label: "Find vessels", what: "How much each voxel looks like part of a tube (a vessel, a fibre): 0 to 1 (Frangi's vesselness).", kind: "frangi" },
  { id: "bright", label: "Bright parts", what: "A mask of the voxels in a range of values, shown over the image.", kind: "threshold" },
];

/** A purpose's step as it is first applied; `from`: the value that best splits what is in view in two, for the mask. */
export function firstStep(purpose: Purpose, from?: number): Step {
  const step = newStep(purpose.kind);
  if (purpose.kind === "threshold" && from !== undefined && Number.isFinite(from)) step.low = from;
  return step;
}

/** The purpose these steps serve: one step of its kind, whatever its settings; undefined for steps of one's own. */
export function purposeOf(steps: readonly Step[]): Purpose | undefined {
  return steps.length === 1 ? PURPOSES.find((p) => p.kind === steps[0].kind) : undefined;
}
