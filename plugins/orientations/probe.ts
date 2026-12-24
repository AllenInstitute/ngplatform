/**
 * Looking at an image's metadata only (its group's and its finest array's):
 * whether its voxels hold several values, and whether those are plausibly
 * directions, so that glyphs may be drawn without being asked for. A
 * photograph's three colours, a dye's channels or a film's frames are not.
 */
import { gcsReadable } from "@ngplatform/sdk/sources";
import { spatialGroup } from "./ome4.js";

export interface Probe {
  /** Values per voxel. */
  components: number;
  /** Plausibly directions: the file says so, or their number and type fit and nothing says otherwise. */
  directions: boolean;
  /** The file itself says so. */
  said: boolean;
}

/** Values per voxel of tensors (6), spherical harmonics (even orders 2 to 12) and three peaks (9). */
const COUNTS = new Set([6, 9, 15, 28, 45, 66, 91]);

/** Whether an array's element type holds negative numbers (zarr v3's names, or v2's "<f4"). */
const signed = (type: unknown) => typeof type === "string" && /^(float|int)|^[<>|=][fi]/.test(type);

/** What a group's metadata and its finest array's say; undefined when it has no axis of values. */
export function probeOf(group: unknown, array: { shape?: number[]; data_type?: unknown; dtype?: unknown } | undefined): Probe | undefined {
  let component: number;
  try {
    ({ component } = spatialGroup(group));
  } catch {
    return undefined;
  }
  const components = array?.shape?.[component] ?? 0;
  const attributes = ((group as { attributes?: unknown })?.attributes ?? group) as Record<string, any>;
  if (typeof attributes?.orientations?.type === "string") return { components, directions: true, said: true };
  const ome = attributes?.ome ?? attributes;
  const multiscale = ome?.multiscales?.[0];
  const axes: { name: string; type?: string }[] = multiscale?.axes ?? multiscale?.coordinateSystems?.[0]?.axes ?? [];
  const axis = axes[component];
  const channels: { label?: string }[] = Array.isArray(ome?.omero?.channels) ? ome.omero.channels : [];
  const named = channels.length >= components && new Set(channels.map((c) => c?.label ?? "")).size > 1;
  return { components, directions: (axis?.type === "channel" || axis?.name === "c") && COUNTS.has(components) && signed(array?.data_type ?? array?.dtype) && !named, said: false };
}

async function json(url: string): Promise<unknown> {
  const response = await fetch(gcsReadable(url));
  return response.ok ? response.json() : undefined;
}

/** Looks at the image at `url` (ending in "/"). */
export async function probeImage(url: string): Promise<Probe | undefined> {
  // Zarr v3's group metadata, else v2's attributes (OME-Zarr 0.4).
  const group = (await json(`${url}zarr.json`)) ?? (await json(`${url}.zattrs`));
  if (group === undefined) return undefined;
  const attributes = ((group as { attributes?: unknown }).attributes ?? group) as Record<string, any>;
  const path = (attributes?.ome ?? attributes)?.multiscales?.[0]?.datasets?.[0]?.path;
  if (typeof path !== "string") return undefined;
  const array = (await json(`${url}${path}/zarr.json`)) ?? (await json(`${url}${path}/.zarray`));
  return probeOf(group, array as Parameters<typeof probeOf>[1]);
}
