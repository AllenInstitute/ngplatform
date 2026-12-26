/**
 * The members' small pictures: one section across the middle of each image,
 * at its coarsest level that still fills the picture, read once in a worker
 * (the volume view's), one image at a time.  Reading it also finds the range
 * its values mostly lie in, which an image added to a collection's tab is
 * shown with.  An image whose coarsest level is still large is not read.
 */
import { VolumeClient } from "../volume-view/volume_client.js";

/** A picture's side, CSS pixels, and drawn at twice that for a fine screen. */
export const SIDE = 40;
const DRAWN = 2 * SIDE;
/** The most a picture may read, decoded bytes: the coarsest level's sampled chunks and the section's. */
export const MOST_BYTES = 128 * 2 ** 20;
/** How many images' pictures are kept. */
const KEPT = 256;

const V2_BYTES = /^[<>|=]?[biufc](\d+)$/;
const V3_BYTES: Record<string, number> = { bool: 1 };

/** About how many decoded bytes finding a level's range reads (at most ~128 of its chunks), from its array's metadata; undefined when that does not say. */
export function sampledBytes(array: any): number | undefined {
  const shape: unknown = array?.shape;
  const sharding = array?.codecs?.find?.((c: any) => c?.name === "sharding_indexed");
  const chunk: unknown = sharding?.configuration?.chunk_shape ?? array?.chunk_grid?.configuration?.chunk_shape ?? array?.chunks;
  const type = String(array?.data_type ?? array?.dtype ?? "");
  const bytes = V3_BYTES[type] ?? (/^(u?int|float)(\d+)$/.test(type) ? Number(/\d+$/.exec(type)![0]) / 8 : Number(V2_BYTES.exec(type)?.[1]));
  if (!Array.isArray(shape) || !Array.isArray(chunk) || shape.length !== chunk.length || !(bytes > 0)) return undefined;
  const chunks = shape.reduce((n: number, s: number, d: number) => n * Math.ceil(s / chunk[d]), 1);
  const looked = Math.ceil(chunks / Math.max(1, Math.floor(chunks / 64)));
  return looked * chunk.reduce((n: number, c: number) => n * c, 1) * bytes;
}

/** Which level a picture is made from: the coarsest with at least DRAWN voxels across, else the finest there is. */
export function pictureLevel(sizes: readonly (readonly number[])[]): number {
  for (let i = sizes.length - 1; i > 0; --i) if (Math.max(sizes[i][0], sizes[i][1]) >= DRAWN) return i;
  return 0;
}

export interface Picture {
  /** A data URL. */
  src?: string;
  /** Why there is none. */
  problem?: string;
  /** The range its values mostly lie in (0.5 to 99.5 %, from its coarsest level); none for 8-bit images, shown over their whole range. */
  range?: [number, number];
}

export class Pictures {
  private readonly made = new Map<string, Picture | Promise<Picture>>();
  private client: VolumeClient | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly stop = new AbortController();

  /**
   * `coarsest`: the metadata of an image's coarsest array (undefined when it
   * cannot be read); `changed`: another picture is ready.
   */
  constructor(
    private readonly coarsest: (url: string) => Promise<unknown>,
    private readonly changed: () => void,
  ) {}

  dispose(): void {
    this.stop.abort();
    this.client?.dispose();
    this.client = undefined;
  }

  /** An image's picture if it is made, asking for it when it is not. */
  now(url: string): Picture | undefined {
    const p = this.made.get(url);
    if (p === undefined) void this.of(url);
    return p instanceof Promise ? undefined : p;
  }

  /** An image's picture, made after those asked for before it. */
  of(url: string): Promise<Picture> {
    const kept = this.made.get(url);
    if (kept !== undefined) return Promise.resolve(kept);
    const making = this.queue.then(() => this.make(url)).catch((e): Picture => ({ problem: (e as Error).message }));
    this.queue = making;
    this.made.set(url, making);
    void making.then((p) => {
      if (this.stop.signal.aborted || this.made.get(url) !== making) return;
      this.made.set(url, p);
      for (const old of this.made.keys()) {
        if (this.made.size <= KEPT) break;
        this.made.delete(old);
      }
      this.changed();
    });
    return making;
  }

  /** Lets go of an image's picture, so it is read again. */
  forget(url: string): void {
    this.made.delete(url);
  }

  private async make(url: string): Promise<Picture> {
    const { signal } = this.stop;
    signal.throwIfAborted();
    if (typeof Worker === "undefined") return { problem: "" };
    const bytes = sampledBytes(await this.coarsest(url));
    if (bytes === undefined) return { problem: "Its levels could not be read." };
    if (bytes > MOST_BYTES) return { problem: "No picture: its coarsest level is large." };
    const client = (this.client ??= new VolumeClient());
    const { levels, window } = await client.open([url], undefined);
    const level = pictureLevel(levels.map((l) => l.size));
    const { size, voxelToRas, type } = levels[level];
    const range = type === "uint8" ? undefined : window;
    const [nx, ny, nz] = size;
    // A chunk of the section's level is about as large as one of the coarsest's.
    if (nx * ny * Math.min(nz, 64) > MOST_BYTES) return { range, problem: "No picture: its coarsest level is large." };
    const z = Math.floor(nz / 2);
    const { data } = await client.volume(level, undefined, signal, { lo: [0, 0, z], hi: [nx, ny, z + 1] });
    const edge = (c: number) => Math.hypot(voxelToRas[c], voxelToRas[4 + c], voxelToRas[8 + c]);
    return { range, src: draw(data, nx, ny, edge(0) * nx, edge(1) * ny, voxelToRas[0] < 0, voxelToRas[5] > 0) };
  }
}

/** Kept in ordinary memory: reading a canvas back from the graphics card waits for all the views have asked it to draw, and the page with it. */
const IN_MEMORY: CanvasRenderingContext2DSettings = { willReadFrequently: true };

/** A section as a square picture: `width` × `height` mm fitted into it, y up as the views show it. */
function draw(grey: Uint8Array, nx: number, ny: number, width: number, height: number, flipX: boolean, flipY: boolean): string {
  const pixels = new Uint8ClampedArray(4 * nx * ny);
  for (let i = 0; i < nx * ny; ++i) {
    pixels[4 * i] = pixels[4 * i + 1] = pixels[4 * i + 2] = grey[i];
    pixels[4 * i + 3] = 255;
  }
  const own = document.createElement("canvas");
  own.width = nx;
  own.height = ny;
  own.getContext("2d", IN_MEMORY)!.putImageData(new ImageData(pixels, nx, ny), 0, 0);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = DRAWN;
  const g = canvas.getContext("2d", IN_MEMORY)!;
  g.fillStyle = "#000";
  g.fillRect(0, 0, DRAWN, DRAWN);
  const scale = DRAWN / Math.max(width, height);
  g.imageSmoothingQuality = "high";
  g.translate(DRAWN / 2, DRAWN / 2);
  g.scale(flipX ? -1 : 1, flipY ? -1 : 1);
  g.drawImage(own, (-width * scale) / 2, (-height * scale) / 2, width * scale, height * scale);
  return canvas.toDataURL("image/png");
}
