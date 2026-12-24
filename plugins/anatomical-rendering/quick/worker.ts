/** Draws small pictures (./picture.ts) off the page: the volume is sent once, then a spec for each picture. */
import { type QuickSpec, quickPicture, type QuickVolume } from "./picture.js";

export type QuickRequest = { id: number; type: "volume"; volume: QuickVolume } | { id: number; type: "draw"; spec: QuickSpec } | { id: number; type: "cancel" };

let volume: QuickVolume | undefined;
const post = self as unknown as { postMessage(m: unknown, transfer?: Transferable[]): void };

self.onmessage = (event: MessageEvent<QuickRequest>) => {
  const msg = event.data;
  if (msg.type === "cancel") return;
  try {
    if (msg.type === "volume") {
      volume = msg.volume;
      return post.postMessage({ id: msg.id, type: "ok" });
    }
    if (volume === undefined) throw new Error("no image to draw");
    const rgba = quickPicture(volume, msg.spec);
    post.postMessage({ id: msg.id, type: "picture", rgba }, [rgba.buffer]);
  } catch (e) {
    post.postMessage({ id: msg.id, type: "error", message: e instanceof Error ? e.message : String(e) });
  }
};
