"""Reader throughput (phase 0 a): inner chunks of a sharded store read here (reader.ChunkReader) against the
renderer's own region read (zarr-python, chunk by chunk: detail.read_region), on boxes of chunks where a
heart's tissue is, and whether the two read the same bytes.

    python -m ngplatform_render.streaming.bench [--url URL] [--levels 1 0] [--chunks 8 8 6]

The boxes: the tissue is found in a coarse level (read whole here); a box of chunks is centred on the
tissue's edge nearest a point (mm), and the boxes beside it along x are read by the other readers, so no
reader reads chunks another has just read (a server may keep recently read objects closer).
"""

from __future__ import annotations

import argparse
import itertools
import json
import time

import numpy as np

from . import reader

HEART = "https://storage.googleapis.com/ucl-hip-ct-35a68e99feaae8932b1d44da0358940b/LADAF-2021-17/heart/8.01um_complete-organ_bm18.ome.zarr"


def tissue_mask(level: reader.ShardedLevel, data: np.ndarray, threshold: float, crop: tuple[float, float, float] = (0.02, 0.02, 0.94)) -> np.ndarray:
    """Voxels above `threshold`, x, y, z array order; none where x or y is below crop[0], crop[1] of the extent
    or y above crop[2] (where the jar's wall is in the HiP-CT heart)."""
    m = data > threshold
    nx, ny = data.shape[0], data.shape[1]
    m[: int(crop[0] * nx)] = False
    m[:, : int(crop[1] * ny)] = False
    m[:, int(crop[2] * ny):] = False
    return m


def edge_near(mask: np.ndarray, point_vox: np.ndarray) -> np.ndarray:
    """The tissue voxel next to non-tissue nearest a point (voxel index, array order)."""
    from scipy import ndimage

    edge = mask & ~ndimage.binary_erosion(mask)
    idx = np.argwhere(edge)
    return idx[np.argmin(np.linalg.norm(idx - point_vox, axis=1))]


def boxes(level: reader.ShardedLevel, centre_vox: np.ndarray, n: tuple[int, int, int], count: int) -> list[list[tuple[int, ...]]]:
    """`count` boxes of n chunks a side, the first centred on a voxel, the rest beside it along the first axis."""
    c = (np.asarray(centre_vox) // np.asarray(level.chunk)).astype(int)
    lo = np.clip(c - np.asarray(n) // 2, 0, np.asarray(level.grid) - np.asarray(n))
    out = []
    for k in range(count):
        o = lo.copy()
        o[0] = lo[0] + k * n[0] if lo[0] + (k + 1) * n[0] <= level.grid[0] else lo[0] - (k - (level.grid[0] - lo[0]) // n[0] + 1) * n[0]
        out.append(list(itertools.product(*[range(int(o[a]), int(o[a]) + n[a]) for a in range(3)])))
    return out


def old_read(url: str, path: str, coords: list[tuple[int, ...]], level: reader.ShardedLevel) -> tuple[np.ndarray, float]:
    """The renderer's read today (detail.read_region, a new chunk cache) of the box these chunks fill:
    (z, y, x) array and seconds."""
    from .. import detail, volumes

    ms = volumes.open_multiscale(url)
    lv = next(v for v in ms.levels if v.path == path)
    c = np.asarray(coords)
    lo = c.min(0) * np.asarray(level.chunk)
    hi = np.minimum((c.max(0) + 1) * np.asarray(level.chunk), level.shape)
    # Array order is x, y, z here (checked by the caller); read_region takes x, y, z.
    t0 = time.perf_counter()
    out = detail.read_region(url, ms, lv, tuple(int(v) for v in lo), tuple(int(v) for v in hi), cache=detail.ChunkCache(1 << 34))
    return out, time.perf_counter() - t0


def main(argv: list[str] | None = None) -> dict:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default=HEART)
    ap.add_argument("--levels", nargs="+", default=["1", "0"])
    ap.add_argument("--chunks", nargs=3, type=int, default=[8, 8, 6])
    ap.add_argument("--workers", nargs="+", type=int, default=[64, 128, 256])
    ap.add_argument("--coarse", default="5")
    ap.add_argument("--threshold", type=float, default=20940.0)
    ap.add_argument("--near-mm", nargs=3, type=float, default=[57.0, 5.9, 60.0])
    ap.add_argument("--out")
    a = ap.parse_args(argv)
    report: dict = {"url": a.url, "levels": {}}

    coarse = reader.ChunkReader(a.url, a.coarse, workers=128)
    lvc = coarse.level
    assert lvc.names[:3] == ("x", "y", "z"), lvc.names
    t0 = time.perf_counter()
    data = coarse.read_box((0, 0, 0), lvc.shape)
    st = coarse.last
    report["coarse"] = {"level": a.coarse, "seconds": round(time.perf_counter() - t0, 2), "stored_MB_s": round(st.mb_s()[0], 1),
                        "decoded_MB_s": round(st.mb_s()[1], 1), "requests": st.requests, "chunks": st.chunks}
    print("coarse", report["coarse"], flush=True)
    mask = tissue_mask(lvc, data, a.threshold)
    full = reader.open_level(a.url, "0")
    vox0 = 0.00801
    f = full.shape[0] / lvc.shape[0]
    centre_c = edge_near(mask, np.asarray(a.near_mm) / vox0 / f)

    for path in a.levels:
        lv = reader.open_level(a.url, path)
        scale = full.shape[0] / lv.shape[0]
        centre = (centre_c + 0.5) * f / scale
        bs = boxes(lv, centre, tuple(a.chunks), 1 + len(a.workers))
        res: dict = {"chunks_per_box": len(bs[0]), "chunk": list(lv.chunk), "shard": list(lv.shard)}
        # Today's read, first box.
        old, secs = old_read(a.url, path, bs[0], lv)
        r = reader.ChunkReader(a.url, path, workers=128, level=lv)
        stored = r.read_stored(bs[0])
        sb = sum(len(v) for v in stored.values())
        res["zarr_python"] = {"seconds": round(secs, 2), "stored_MB_s": round(sb / 1e6 / secs, 1), "decoded_MB_s": round(old.nbytes / 1e6 / secs, 1)}
        print(path, "zarr", res["zarr_python"], flush=True)
        # The same box here: equal to zarr's (z, y, x) once transposed.
        c = np.asarray(bs[0])
        lo = c.min(0) * np.asarray(lv.chunk)
        hi = np.minimum((c.max(0) + 1) * np.asarray(lv.chunk), lv.shape)
        mine = r.read_box(tuple(int(v) for v in lo), tuple(int(v) for v in hi))
        res["identical_to_zarr"] = bool(np.array_equal(mine.transpose(2, 1, 0), old))
        res["tissue_fraction"] = round(float((mine > a.threshold).mean()), 3)
        print(path, "identical", res["identical_to_zarr"], "tissue", res["tissue_fraction"], flush=True)
        r.close()
        # Here, a new box per number of workers (and a new reader: no indexes kept).
        res["here"] = {}
        for w, box in zip(a.workers, bs[1:]):
            r = reader.ChunkReader(a.url, path, workers=w, level=lv)
            r.read(box)
            s = r.last
            res["here"][w] = {"seconds": round(s.seconds, 2), "stored_MB_s": round(s.mb_s()[0], 1), "decoded_MB_s": round(s.mb_s()[1], 1),
                              "requests": s.requests, "empty": s.empty, "mean_stored_KB": round(s.stored_bytes / max(1, s.chunks - s.empty) / 1024, 1)}
            print(path, "here", w, res["here"][w], flush=True)
            r.close()
        # Unmerged ranges: one request a chunk (as pages scattered over a surface would mostly be).
        r = reader.ChunkReader(a.url, path, workers=128, level=lv, merge_gap=-1)
        box = boxes(lv, centre + np.asarray([0, lv.chunk[1] * a.chunks[1], 0]), tuple(a.chunks), 1)[0]
        r.read(box)
        s = r.last
        res["here_unmerged_128"] = {"seconds": round(s.seconds, 2), "stored_MB_s": round(s.mb_s()[0], 1), "decoded_MB_s": round(s.mb_s()[1], 1), "requests": s.requests}
        print(path, "unmerged", res["here_unmerged_128"], flush=True)
        r.close()
        # Sustained: one reader kept (indexes and connections warm), a box twice as wide each way read after a
        # small one.
        r = reader.ChunkReader(a.url, path, workers=128, level=lv)
        warm, big = boxes(lv, centre - np.asarray([0, 2 * lv.chunk[1] * a.chunks[1], 0]), (2, 2, 2), 1)[0], \
            boxes(lv, centre - np.asarray([0, 2 * lv.chunk[1] * a.chunks[1], 0]), (2 * a.chunks[0], 2 * a.chunks[1], a.chunks[2]), 1)[0]
        r.read(warm)
        r.read([c for c in big if c not in set(warm)])
        s = r.last
        res["here_sustained_128"] = {"chunks": s.chunks, "seconds": round(s.seconds, 2), "stored_MB_s": round(s.mb_s()[0], 1),
                                     "decoded_MB_s": round(s.mb_s()[1], 1), "requests": s.requests, "empty": s.empty}
        print(path, "sustained", res["here_sustained_128"], flush=True)
        r.close()
        report["levels"][path] = res
    if a.out:
        with open(a.out, "w") as fh:
            json.dump(report, fh, indent=1)
    return report


if __name__ == "__main__":
    main()
