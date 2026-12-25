/** Networks out of Zarr Vectors stores: which level to read, and the store's points and links as a network. */
import { WorkerRpc } from "@ngplatform/sdk/worker_rpc";
import { type NumberColumn, ObjectTable, type TableColumn } from "@ngplatform/sdk/table";
import { counted, type NetworkData } from "./network.js";

export interface StoreLevels {
  kind: string;
  objects: boolean;
  /** Finest first; points: undefined when the store does not say. */
  levels: { index: number; points?: number }[];
}
export interface StoreNetwork {
  positions: Float32Array;
  edges: Uint32Array;
  /** Each point's object. */
  objects: BigUint64Array;
  /** Values at each point; with `names`, places in that list. */
  values: { name: string; names?: string[]; values: Float32Array }[];
}

/** What the card holds with ease: a level with no more points than this is read first. */
export const MOST_POINTS = 2_000_000;

/** The finest level that is not too large, else the coarsest: its place in the list. */
export function levelFor({ levels }: StoreLevels, most = MOST_POINTS): number {
  const k = levels.findIndex((l) => l.points === undefined || l.points <= most);
  return k < 0 ? levels.length - 1 : k;
}

export function storeNetwork(name: string, { positions, edges, objects, values }: StoreNetwork): NetworkData {
  const n = objects.length;
  if (n === 0) throw new Error("the store has no points");
  const column = (key: string, title: string, v: NumberColumn["values"]): TableColumn => ({ key, title, kind: "number", values: v });
  const axis = (k: number) => Float32Array.from({ length: n }, (_, i) => positions[3 * i + k]);
  const point: TableColumn = { key: "point", title: "point", kind: "id", values: BigUint64Array.from({ length: n }, (_, i) => BigInt(i)) };
  const columns = [point, { key: "object", title: "object", kind: "id", values: objects } satisfies TableColumn, column("x", "x", axis(0)), column("y", "y", axis(1)), column("z", "z", axis(2)), ...values.map((v): TableColumn => (v.names === undefined ? column(`value:${v.name}`, v.name, v.values) : { key: `value:${v.name}`, title: v.name, kind: "text", names: v.names, codes: Int32Array.from(v.values, (c) => (c >= 0 && c < v.names!.length ? c : -1)) }))];
  const lengths = Float32Array.from({ length: edges.length / 2 }, (_, e) => {
    const [a, b] = [3 * edges[2 * e], 3 * edges[2 * e + 1]];
    return Math.hypot(positions[a] - positions[b], positions[a + 1] - positions[b + 1], positions[a + 2] - positions[b + 2]);
  });
  const points = new ObjectTable(name, n, columns, undefined, { x: "x", y: "y", z: "z" }).with(counted(n, edges));
  return { name, points, nameKey: "point", links: edges, linkTable: new ObjectTable(`${name} links`, lengths.length, [column("length", "length", lengths)]), dropped: 0 };
}

export class StoreReader {
  private readonly rpc = new WorkerRpc(() => new Worker(new URL("./store_worker.ts", import.meta.url), { type: "module", name: "networks" }), { stopped: (why) => `reading the network stopped: ${why}`, restart: true });
  levels(store: string): Promise<StoreLevels> {
    return this.rpc.request<StoreLevels>({ type: "levels", store });
  }
  read(store: string, level: number, progress: (done: number, total: number) => void): Promise<StoreNetwork> {
    return this.rpc.request<StoreNetwork>({ type: "read", store, level }, { progress: (m) => progress(m.done, m.total) });
  }
  dispose(): void {
    this.rpc.dispose();
  }
}
