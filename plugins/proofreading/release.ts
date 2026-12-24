/**
 * A release: a folder of Zarr Vectors stores of one moment of a project, that
 * needs no service.  Its `zarr.json` says what is in it (zarr-vectors-tools'
 * `zvtools proofread release`).
 */
import type { PlatformContext } from "@ngplatform/sdk";

/** What a store is to the whole, and what it is called where it is shown. */
const ROLES: Record<string, string> = { mesh: "Surfaces", graph: "Supervoxels and links", skeleton: "Skeletons", synapses: "Synapses", annotations: "Table", edits: "Edits", image: "Image" };

export interface ReleaseStore {
  name: string;
  role: string;
  /** As a layer reads it. */
  source: string;
  kind: "segmentation" | "annotations" | "image";
}

export interface Release {
  url: string;
  project: string;
  version: number;
  time: string;
  description: string;
  segments: number;
  stores: ReleaseStore[];
}

export const roleText = (s: ReleaseStore) => (s.role === "annotations" || s.role === "synapses" ? `${ROLES[s.role]}: ${s.name}` : (ROLES[s.role] ?? s.name));

/** The address of a release's folder, however it was given. */
export function releaseUrl(text: string): string | undefined {
  const url = text.trim().replace(/(\/zarr\.json)?[?#].*$/, "").replace(/\/zarr\.json$/, "").replace(/\/+$/, "");
  const gs = url.match(/^gs:\/\/([^/]+)\/(.+)$/);
  const s3 = url.match(/^s3:\/\/([^/]+)\/(.+)$/);
  const http = gs ? `https://storage.googleapis.com/${gs[1]}/${gs[2]}` : s3 ? `https://${s3[1]}.s3.amazonaws.com/${s3[2]}` : url;
  return /^https?:\/\/[^/]+\/./.test(http) ? http : undefined;
}

export async function readRelease(url: string, fetchImpl: typeof fetch = (input, init) => fetch(input, init)): Promise<Release> {
  let response: Response;
  try {
    response = await fetchImpl(`${url}/zarr.json`, { cache: "no-cache" });
  } catch {
    throw new Error(`Nothing answers at ${url}, or it does not let this page read it (CORS)`);
  }
  if (!response.ok) throw new Error(`There is no release at ${url} (${response.status})`);
  const attributes = ((await response.json().catch(() => undefined)) as { attributes?: Record<string, any> } | undefined)?.attributes;
  const about = attributes?.zvtools_release;
  const nodes = attributes?.ome?.nodes;
  if (about === undefined || !Array.isArray(nodes)) throw new Error(`${url} is not a release of a proofreading project`);
  const stores: ReleaseStore[] = [];
  for (const n of nodes) {
    const role = String(n?.attributes?.["zv:role"] ?? "");
    const path = String(n?.path?.path ?? "");
    if (role === "" || path === "") continue;
    if (role === "image") {
      stores.push({ name: String(n.name), role, source: path, kind: "image" });
      continue;
    }
    // Below the folder: what a release holds is not somewhere else.
    const at = new URL(path, `${url}/`).href;
    if (!at.startsWith(`${url}/`)) continue;
    stores.push({ name: String(n.name), role, source: `${at.replace(/\/$/, "")}/|zarr-vectors:`, kind: "segmentation" });
  }
  return { url, project: String(about.project), version: Number(about.version), time: String(about.time), description: String(about.description ?? ""), segments: Number(about.segments ?? 0), stores };
}

/** Adds a store of a release to the scene, once. */
export function showStore(ctx: PlatformContext, release: Release, store: ReleaseStore): void {
  if (ctx.viewer.layers().some((l) => l.sources.includes(store.source))) return;
  const name = store.role === "image" ? "image" : `${release.project} v${release.version} ${store.name}`;
  ctx.workspace.addDataset({ source: store.source, name, kind: store.kind });
}

/** The image and the surfaces (or, without any, the segments): what to look at first. */
export function showRelease(ctx: PlatformContext, release: Release): void {
  const of = (role: string) => release.stores.find((s) => s.role === role);
  for (const store of [of("image"), of("mesh") ?? of("graph") ?? of("skeleton")]) if (store !== undefined) showStore(ctx, release, store);
}
