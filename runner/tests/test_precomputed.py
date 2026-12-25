"""Neuroglancer precomputed images read as levels (precomputed.py): unsharded and sharded scales, raw and
gzip, the voxel offset and resolution as the affine, and the shard hash as Neuroglancer computes it."""

from __future__ import annotations

import gzip
import json
from pathlib import Path

import numpy as np
import pytest

import helpers  # noqa: F401 - puts the runner on the path

from ngplatform_render import precomputed, volumes


def test_the_shard_hash_is_neuroglancers():
    # murmurHash3_x86_128Hash64Bits_Bigint(0, k) in neuroglancer/util/hash.ts.
    assert precomputed.murmurhash3_x86_128_64(0) == 5148371408780832321
    assert precomputed.murmurhash3_x86_128_64(1) == 16770674756601302682
    assert precomputed.murmurhash3_x86_128_64(12345) == 2103515819662501136
    assert precomputed.murmurhash3_x86_128_64(2**63 - 1) == 1274706573695557738


def test_compressed_morton_codes_interleave_only_the_bits_each_axis_needs():
    assert precomputed.compressed_morton((1, 0, 0), (2, 2, 2)) == 1
    assert precomputed.compressed_morton((0, 1, 0), (2, 2, 2)) == 2
    assert precomputed.compressed_morton((0, 0, 1), (2, 2, 2)) == 4
    # x needs 2 bits, y and z none: x alone.
    assert precomputed.compressed_morton((3, 0, 0), (4, 1, 1)) == 3


def _write_unsharded(root: Path, key: str, vol: np.ndarray, chunk: tuple[int, int, int], offset: tuple[int, int, int]):
    """vol: (z, y, x); chunk and offset: x, y, z.  Each chunk gzip'd."""
    (root / key).mkdir(parents=True)
    sz, sy, sx = vol.shape
    for z in range(0, sz, chunk[2]):
        for y in range(0, sy, chunk[1]):
            for x in range(0, sx, chunk[0]):
                a = vol[z:z + chunk[2], y:y + chunk[1], x:x + chunk[0]]
                lo = (x + offset[0], y + offset[1], z + offset[2])
                hi = (lo[0] + a.shape[2], lo[1] + a.shape[1], lo[2] + a.shape[0])
                name = "_".join(f"{a0}-{b0}" for a0, b0 in zip(lo, hi))
                (root / key / name).write_bytes(gzip.compress(np.ascontiguousarray(a).tobytes()))


def _write_sharded(root: Path, key: str, vol: np.ndarray, chunk: tuple[int, int, int], sharding: dict, skip=()):
    """Each shard's file: the shard index, the chunks, then each minishard's index (ids, offsets, sizes, delta-coded).
    `skip`: chunks (x, y, z) never written."""
    (root / key).mkdir(parents=True)
    sz, sy, sx = vol.shape
    grid = (-(-sx // chunk[0]), -(-sy // chunk[1]), -(-sz // chunk[2]))
    mbits = sharding["minishard_bits"]
    pack = gzip.compress if sharding["data_encoding"] == "gzip" else bytes
    files: dict[int, dict[int, list[tuple[int, bytes]]]] = {}
    for gz in range(grid[2]):
        for gy in range(grid[1]):
            for gx in range(grid[0]):
                if (gx, gy, gz) in skip:
                    continue
                a = vol[gz * chunk[2]:(gz + 1) * chunk[2], gy * chunk[1]:(gy + 1) * chunk[1], gx * chunk[0]:(gx + 1) * chunk[0]]
                cid = precomputed.compressed_morton((gx, gy, gz), grid)
                h = cid >> sharding["preshift_bits"]
                if sharding["hash"] != "identity":
                    h = precomputed.murmurhash3_x86_128_64(h)
                shard = (h >> mbits) & ((1 << sharding["shard_bits"]) - 1)
                files.setdefault(shard, {}).setdefault(h & ((1 << mbits) - 1), []).append((cid, pack(np.ascontiguousarray(a).tobytes())))
    for shard, chunks in files.items():
        data, indices, at = b"", {}, 0
        for m, items in sorted(chunks.items()):
            items.sort()
            ids, offs, sizes, prev_end, prev_id = [], [], [], 0, 0
            for cid, b in items:
                ids.append(cid - prev_id)
                offs.append(at - prev_end)
                sizes.append(len(b))
                data += b
                prev_id, prev_end, at = cid, at + len(b), at + len(b)
            indices[m] = gzip.compress(np.array([ids, offs, sizes], "<u8").tobytes())
        shard_index = np.zeros((1 << mbits, 2), "<u8")
        tail = b""
        for m in range(1 << mbits):
            if m in indices:
                shard_index[m] = (len(data) + len(tail), len(data) + len(tail) + len(indices[m]))
                tail += indices[m]
        digits = -(-sharding["shard_bits"] // 4)
        name = f"{shard:0{digits}x}.shard" if digits else "0.shard"
        (root / key / name).write_bytes(shard_index.tobytes() + data + tail)


@pytest.mark.parametrize("how", ["unsharded", "identity", "murmurhash3_x86_128", "raw"])
def test_chunks_are_streamed_as_they_are_read(tmp_path, how):
    """streaming.reader on a precomputed scale: each chunk as PrecomputedArray reads it, chunks at the edge whole, chunks
    never written none, from many shards and minishards; and from the disk cache the second time."""
    from ngplatform_render.streaming import pages, reader

    vol = np.random.default_rng(1).integers(1, 255, (90, 70, 150), dtype=np.uint8)
    skip = {(1, 0, 2), (4, 2, 0)} if how != "unsharded" else set()
    for x, y, z in skip:
        vol[z * 16:(z + 1) * 16, y * 32:(y + 1) * 32, x * 32:(x + 1) * 32] = 0
    scale = {"key": "8_8_40", "size": [150, 70, 90], "resolution": [8, 8, 40], "voxel_offset": [7, 0, 3], "chunk_sizes": [[32, 32, 16]], "encoding": "raw"}
    if how == "unsharded":
        _write_unsharded(tmp_path, "8_8_40", vol, (32, 32, 16), (7, 0, 3))
    else:
        scale["sharding"] = {"@type": "neuroglancer_uint64_sharded_v1", "hash": how if how != "raw" else "identity", "preshift_bits": 2, "minishard_bits": 2,
                             "shard_bits": 3, "minishard_index_encoding": "gzip", "data_encoding": "raw" if how == "raw" else "gzip"}
        _write_sharded(tmp_path, "8_8_40", vol, (32, 32, 16), scale["sharding"], skip)
        assert len(list((tmp_path / "8_8_40").glob("*.shard"))) > 1
    (tmp_path / "info").write_text(json.dumps({"type": "image", "data_type": "uint8", "num_channels": 1, "scales": [scale]}))
    url = f"precomputed://{tmp_path}"
    disk = reader.DiskCache(tmp_path / "cache", min_free=0)
    r = reader.ChunkReader(url, "8_8_40", workers=8, disk=disk)
    assert r.level.shape == (90, 70, 150) and r.level.chunk == (16, 32, 32) and r.level.grid == (6, 3, 5)
    every = list(np.ndindex(*r.level.grid))
    for again in (False, True):
        got = r.read(every)
        assert r.last.from_disk == (len(every) if again else 0) and r.last.empty == len(skip)
        for c, a in got.items():
            lo, hi = r.level.chunk_box(c)
            want = vol[tuple(slice(a0, a1) for a0, a1 in zip(lo, hi))]
            assert (a is None) == (c[::-1] in skip)
            if a is not None:
                assert a.shape == r.level.chunk
                np.testing.assert_array_equal(a[tuple(slice(0, n) for n in want.shape)], want)
    if how != "unsharded":
        assert reader.ChunkReader(url, "8_8_40", workers=8).read(every[:0]) == {}
        one = reader.ChunkReader(url, "8_8_40", workers=8)
        one.read(every)
        assert one.last.requests < len(every) - len(skip)  # neighbours in a shard read as one range
    np.testing.assert_array_equal(r.read_box((3, 5, 7), (90, 70, 150)), vol[3:90, 5:70, 7:150])
    # Its pages: x, y, z, a voxel of the neighbours round each.
    src = pages.PageSource(r, spatial=(2, 1, 0))
    assert src.shape == (150, 70, 90) and src.chunk == (32, 32, 16) and src.pages == (10, 5, 6)


def test_scales_read_as_levels_with_their_offset_and_resolution(tmp_path):
    rng = np.random.default_rng(0)
    fine = rng.integers(1, 255, (20, 24, 40), dtype=np.uint8)  # z, y, x
    coarse = fine[::2, ::2, ::2].copy()
    sharding = {"@type": "neuroglancer_uint64_sharded_v1", "hash": "identity", "preshift_bits": 1, "minishard_bits": 1,
                "shard_bits": 0, "minishard_index_encoding": "gzip", "data_encoding": "gzip"}
    info = {
        "type": "image", "data_type": "uint8", "num_channels": 1,
        "scales": [
            {"key": "8_8_40", "size": [40, 24, 20], "resolution": [8, 8, 40], "voxel_offset": [100, 200, 10],
             "chunk_sizes": [[16, 16, 8]], "encoding": "raw"},
            {"key": "16_16_80", "size": [20, 12, 10], "resolution": [16, 16, 80], "voxel_offset": [50, 100, 5],
             "chunk_sizes": [[8, 8, 4]], "encoding": "raw", "sharding": sharding},
        ],
    }
    (tmp_path / "info").write_text(json.dumps(info))
    _write_unsharded(tmp_path, "8_8_40", fine, (16, 16, 8), (100, 200, 10))
    _write_sharded(tmp_path, "16_16_80", coarse, (8, 8, 4), sharding)

    url = f"precomputed://{tmp_path}"
    ms = volumes.open_multiscale(url)
    assert [lv.path for lv in ms.levels] == ["8_8_40", "16_16_80"]
    assert ms.levels[0].shape == (20, 24, 40)
    np.testing.assert_allclose(ms.levels[0].voxel_mm, (8e-6, 8e-6, 40e-6))
    np.testing.assert_allclose(ms.levels[0].affine[:3, 3], (100.5 * 8e-6, 200.5 * 8e-6, 10.5 * 40e-6))
    np.testing.assert_array_equal(volumes.level_array(url, ms, "8_8_40")[0:20, 0:24, 0:40], fine)
    np.testing.assert_array_equal(volumes.level_array(url, ms, "16_16_80")[0:10, 0:12, 0:20], coarse)
    # A part across chunks.
    np.testing.assert_array_equal(volumes.level_array(url, ms, "16_16_80")[3:9, 2:11, 5:17], coarse[3:9, 2:11, 5:17])


def _encode_compressed_segmentation(a: np.ndarray, block=(4, 4, 2)) -> bytes:
    """a (z, y, x) uint64 as Neuroglancer's compressed_segmentation (one channel), as its encoder writes it."""
    sz, sy, sx = a.shape
    bx, by, bz = block
    gx, gy, gz = -(-sx // bx), -(-sy // by), -(-sz // bz)
    headers = np.zeros(2 * gx * gy * gz, np.uint32)
    body: list[int] = []
    start = 1 + len(headers)  # words from the channel's start (after the channel offset word)
    for k in range(gz):
        for j in range(gy):
            for i in range(gx):
                blk = np.zeros((bz, by, bx), np.uint64)
                part = a[k * bz:(k + 1) * bz, j * by:(j + 1) * by, i * bx:(i + 1) * bx]
                blk[:part.shape[0], :part.shape[1], :part.shape[2]] = part
                values, idx = np.unique(blk, return_inverse=True)
                bits = next(b for b in (0, 1, 2, 4, 8, 16, 32) if len(values) <= (1 << b))
                n = bx * by * bz
                packed = np.zeros(-(-n * bits // 32), np.uint32) if bits else np.zeros(0, np.uint32)
                for v, ix in enumerate(idx.ravel()):
                    if bits:
                        packed[(v * bits) // 32] |= np.uint32(int(ix) << ((v * bits) % 32))
                values_at = start + len(body) - 1
                body.extend(packed.tolist())
                table_at = start + len(body) - 1
                for val in values:
                    body.extend([int(val) & 0xFFFFFFFF, int(val) >> 32])
                b = (k * gy + j) * gx + i
                headers[2 * b] = table_at | (bits << 24)
                headers[2 * b + 1] = values_at
    return np.concatenate([[1], headers, np.array(body, np.uint32)]).astype("<u4").tobytes()


def test_compressed_segmentation_chunks_read_as_their_labels():
    rng = np.random.default_rng(7)
    a = rng.choice(np.array([0, 5, 864691135610744327, 2**40 + 3], np.uint64), size=(5, 7, 9))
    a[:2] = 5  # a block of one label: no bits
    raw = _encode_compressed_segmentation(a)
    got = precomputed.decode_compressed_segmentation(raw, (9, 7, 5), (4, 4, 2), np.uint64)
    np.testing.assert_array_equal(got, a)
