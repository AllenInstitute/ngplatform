/**
 * Computed images asked of a computer's filter service (runner/ngplatform_filters) instead of the browser's engine.
 *
 * A view asks for dozens of pieces at once.  They go in batches to one address: the browser asks leave for an address
 * once (not for every piece), and keeps to a few connections, which a piece each would use up.  Each piece comes back
 * as soon as it is computed.  Pieces the view no longer needs are cancelled, so the computer stops working on them.
 */
import type { PipelineView } from "./computed.js";

export interface Piece {
  status: number;
  type: string;
  body: ArrayBuffer;
}

/** A request to the filter service: `path` is the service's own (`chunks`). */
export type ServiceFetch = (path: string, init: RequestInit) => Promise<Response>;

interface Asked {
  key: string;
  resolve(piece: Piece): void;
  reject(error: Error): void;
  batch?: Batch;
  settled: boolean;
}

interface Batch {
  id: string;
  /** Not answered yet, by key. */
  waiting: Map<string, Asked>;
  stop: AbortController;
}

/** ms pieces are gathered for (a view asks for all of its own in one go). */
const GATHER = 4;
/** Pieces in a batch, and batches under way at once: enough for the computer's cores, few of the browser's connections. */
const BATCH = 24;
const AT_ONCE = 4;
/** ms cancelled pieces are gathered for. */
const GATHER_CANCELS = 30;

export class Cancelled extends Error {}
/** The computer did not answer, or its answer was cut: it may, asked again.  (What it answers with an error would fail again.) */
export class Unanswered extends Error {}
/** The runner's answers while its service is down or starting. */
const NOT_THERE = [502, 503, 504];

export class ComputeHost {
  private queues = new Map<string, { spec: PipelineView; asked: Asked[] }>();
  private running = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private cancels = new Map<string, string[]>();
  private cancelTimer: ReturnType<typeof setTimeout> | undefined;
  private count = 0;

  constructor(private readonly fetch: ServiceFetch) {}

  /** The piece `key` ("zarr.json", "0/c/0/1/2") of a pipeline, `code` its name; `cancel` once it is not needed. */
  ask(code: string, spec: PipelineView, key: string): { piece: Promise<Piece>; cancel(): void } {
    let asked!: Asked;
    const piece = new Promise<Piece>((resolve, reject) => (asked = { key, resolve, reject, settled: false }));
    let queue = this.queues.get(code);
    if (queue === undefined) this.queues.set(code, (queue = { spec, asked: [] }));
    queue.asked.push(asked);
    this.timer ??= setTimeout(() => ((this.timer = undefined), this.send()), GATHER);
    return { piece, cancel: () => this.cancel(code, asked) };
  }

  private cancel(code: string, asked: Asked): void {
    if (asked.settled) return;
    const { batch, key } = asked;
    settle(asked, () => asked.reject(new Cancelled("no longer needed")));
    if (batch === undefined) {
      const queue = this.queues.get(code);
      if (queue !== undefined) queue.asked = queue.asked.filter((a) => a !== asked);
      return;
    }
    if (batch.waiting.get(key) !== asked) return;
    batch.waiting.delete(key);
    if (batch.waiting.size === 0) {
      // Nothing of it is needed: hanging up says so.
      this.cancels.delete(batch.id);
      batch.stop.abort();
      return;
    }
    const keys = this.cancels.get(batch.id);
    if (keys === undefined) this.cancels.set(batch.id, [key]);
    else keys.push(key);
    this.cancelTimer ??= setTimeout(() => {
      this.cancelTimer = undefined;
      for (const [id, dropped] of this.cancels) void this.post("cancel", { batch: id, keys: dropped }).catch(() => {});
      this.cancels.clear();
    }, GATHER_CANCELS);
  }

  private post(path: string, value: unknown, signal?: AbortSignal): Promise<Response> {
    return this.fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value), ...(signal ? { signal } : {}) });
  }

  /** Sends what waits, while there is room; the pipelines take turns. */
  private send(): void {
    while (this.running < AT_ONCE) {
      const next = [...this.queues].find(([, q]) => q.asked.length > 0);
      if (next === undefined) break;
      const [code, queue] = next;
      const batch: Batch = { id: `${Date.now().toString(36)}-${this.count++}`, waiting: new Map(), stop: new AbortController() };
      const later: Asked[] = [];
      for (const asked of queue.asked) {
        // The same piece asked for twice at once goes in two batches: each has its own to cancel.
        if (batch.waiting.size >= BATCH || batch.waiting.has(asked.key)) later.push(asked);
        else {
          asked.batch = batch;
          batch.waiting.set(asked.key, asked);
        }
      }
      this.queues.delete(code);
      if (later.length > 0) this.queues.set(code, { spec: queue.spec, asked: later });
      this.running++;
      void this.run(batch, queue.spec).finally(() => {
        this.running--;
        this.send();
      });
    }
    for (const [code, q] of this.queues) if (q.asked.length === 0) this.queues.delete(code);
  }

  private async run(batch: Batch, spec: PipelineView): Promise<void> {
    let refused = false;
    try {
      const response = await this.post("chunks", { pipeline: spec, keys: [...batch.waiting.keys()], batch: batch.id }, batch.stop.signal);
      if (!response.ok || response.body === null) {
        const said = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
        refused = !NOT_THERE.includes(response.status);
        throw new Error(said?.error ?? `the filter service answered ${response.status}`);
      }
      for await (const { head, body } of frames(response.body)) {
        const asked = batch.waiting.get(head.key);
        if (asked === undefined) continue;
        batch.waiting.delete(head.key);
        if (head.status !== 200 && head.status !== 404) settle(asked, () => asked.reject(new Error(head.error ?? `the filter service answered ${head.status}`)));
        else {
          const piece = head.packed ? unpack(body, head.packed) : Promise.resolve(body);
          await piece.then(
            (whole) => settle(asked, () => asked.resolve({ status: head.status, type: head.type, body: whole })),
            (e: Error) => settle(asked, () => asked.reject(e)),
          );
        }
      }
      throw new Error("the connection to the filter service was cut");
    } catch (e) {
      const error = refused ? (e as Error) : new Unanswered((e as Error).message);
      for (const asked of batch.waiting.values()) settle(asked, () => asked.reject(error));
      batch.waiting.clear();
    }
  }
}

function settle(asked: Asked, how: () => void): void {
  if (asked.settled) return;
  asked.settled = true;
  how();
}

interface Head {
  key: string;
  status: number;
  type: string;
  length: number;
  error?: string;
  /** The bytes of each value, when the piece is packed (see `unpack`). */
  packed?: number;
}

/** The pieces of an answer: four bytes (the header's length, little-endian), the header as JSON, the piece. */
export async function* frames(stream: ReadableStream<Uint8Array>): AsyncGenerator<{ head: Head; body: ArrayBuffer }> {
  const reader = stream.getReader();
  let parts: Uint8Array[] = [];
  let held = 0;
  /** The next `n` bytes; undefined when the answer has ended. */
  const take = async (n: number): Promise<Uint8Array | undefined> => {
    while (held < n) {
      const { done, value } = await reader.read();
      if (done) return undefined;
      parts.push(value);
      held += value.length;
    }
    const out = new Uint8Array(n);
    let at = 0;
    while (at < n) {
      const part = parts[0];
      const used = Math.min(part.length, n - at);
      out.set(part.subarray(0, used), at);
      at += used;
      if (used === part.length) parts.shift();
      else parts[0] = part.subarray(used);
    }
    held -= n;
    return out;
  };
  try {
    for (;;) {
      const size = await take(4);
      if (size === undefined) return;
      const text = await take(new DataView(size.buffer).getUint32(0, true));
      if (text === undefined) return;
      const head = JSON.parse(new TextDecoder().decode(text)) as Head;
      const body = await take(head.length);
      if (body === undefined) return;
      yield { head, body: body.buffer as ArrayBuffer };
    }
  } finally {
    parts = [];
    reader.cancel().catch(() => {});
  }
}

/** A packed piece's bytes: inflated, then each value's bytes, kept by their place in it, put together again. */
export async function unpack(body: ArrayBuffer, size: number): Promise<ArrayBuffer> {
  const planes = new Uint8Array(await new Response(new Blob([body]).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer());
  if (size === 1) return planes.buffer;
  const n = planes.length / size;
  const out = new Uint8Array(planes.length);
  for (let k = 0; k < size; ++k) for (let i = 0, from = k * n, to = k; i < n; ++i, ++from, to += size) out[to] = planes[from];
  return out.buffer;
}
