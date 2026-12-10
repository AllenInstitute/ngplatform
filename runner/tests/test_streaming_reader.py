"""streaming.reader: inner chunks of a sharded zarr v3 array read by byte ranges from each shard's index, against
zarr-python's own read of the same store (written here with zarr-python)."""

from __future__ import annotations

import itertools

import numpy as np
import pytest

import helpers  # noqa: F401 - puts the runner on the path

zarr = pytest.importorskip("zarr")

from ngplatform_render.streaming import reader  # noqa: E402


def write_store(root, shape=(70, 50, 90), chunks=(32, 32, 32), shards=(64, 64, 64), names=("x", "y", "z"), seed=0, path="0"):
    """A sharded uint16 array: noise, with a block left at the fill value (0) so some inner chunks are never written."""
    from zarr.codecs import BloscCodec

    rng = np.random.default_rng(seed)
    data = rng.integers(1, 60000, size=shape, dtype=np.uint16)
    data[: min(shape[0], 64), : min(shape[1], 32), : min(shape[2], 32)] = 0
    arr = zarr.create_array(store=zarr.storage.LocalStore(str(root)), name=path, shape=shape, chunks=chunks, shards=shards, dtype="uint16",
                            fill_value=0, dimension_names=names, compressors=BloscCodec(cname="zstd", clevel=5, shuffle="shuffle"), overwrite=True)
    arr[...] = data
    return data


def all_chunks(level):
    return list(itertools.product(*[range(g) for g in level.grid]))


def test_layout(tmp_path):
    write_store(tmp_path)
    lv = reader.open_level(str(tmp_path), "0")
    assert lv.shape == (70, 50, 90) and lv.chunk == (32, 32, 32) and lv.shard == (64, 64, 64)
    assert lv.per_shard == (2, 2, 2) and lv.grid == (3, 2, 3) and lv.names == ("x", "y", "z")
    assert lv.index_at_end and lv.index_crc and lv.index_bytes == 8 * 16 + 4
    assert lv.shard_of((3, 1, 2)) == ((1, 0, 1), int(np.ravel_multi_index((1, 1, 0), (2, 2, 2))))


def test_chunks_identical_to_zarr(tmp_path):
    data = write_store(tmp_path)
    r = reader.ChunkReader(str(tmp_path), "0", workers=8)
    got = r.read(all_chunks(r.level))
    assert r.last.empty >= 2  # the zero block: chunks never written
    for c, a in got.items():
        lo, hi = r.level.chunk_box(c)
        want = data[tuple(slice(a0, a1) for a0, a1 in zip(lo, hi))]
        if a is None:
            assert not want.any()
        else:
            assert np.array_equal(a[tuple(slice(0, a1 - a0) for a0, a1 in zip(lo, hi))], want)
    # A box across shards and the array's edge, against zarr-python's read.
    z = zarr.open_array(store=zarr.storage.LocalStore(str(tmp_path)), path="0", mode="r")
    lo, hi = (5, 3, 20), (70, 50, 90)
    assert np.array_equal(r.read_box(lo, hi), np.asarray(z[5:70, 3:50, 20:90]))


def test_merged_and_single_ranges_agree(tmp_path):
    write_store(tmp_path)
    a = reader.ChunkReader(str(tmp_path), "0", workers=4)
    b = reader.ChunkReader(str(tmp_path), "0", workers=4, merge_gap=-1)
    cs = all_chunks(a.level)
    ga, gb = a.read_stored(cs), b.read_stored(cs)
    assert ga == gb
    assert a.last.requests < b.last.requests


def test_disk_cache(tmp_path):
    write_store(tmp_path / "s")
    disk = reader.DiskCache(tmp_path / "cache", max_bytes=1 << 30, min_free=0)
    r = reader.ChunkReader(str(tmp_path / "s"), "0", workers=4, disk=disk)
    cs = all_chunks(r.level)
    first = r.read_stored(cs)
    assert r.last.from_disk == 0 and disk.bytes == sum(len(v) for v in first.values())
    r2 = reader.ChunkReader(str(tmp_path / "s"), "0", workers=4, disk=disk)
    second = r2.read_stored(cs)
    assert r2.last.from_disk == len(cs) and r2.src.requests == 0 and second == first
    # Over the cap: the least recently used go, down to 90 % of it.
    disk.max_bytes = disk.bytes // 2
    disk.evict()
    assert disk.bytes <= 0.9 * disk.max_bytes
    assert sum(1 for c in cs if disk.path(r.level, c).exists()) < len(cs)


def test_index_checksum(tmp_path):
    write_store(tmp_path)
    shard = tmp_path / "0" / "c" / "0" / "0" / "0"
    b = bytearray(shard.read_bytes())
    b[-10] ^= 0xFF  # a byte of the index, not the checksum
    shard.write_bytes(bytes(b))
    r = reader.ChunkReader(str(tmp_path), "0", workers=2)
    with pytest.raises(OSError, match="checksum"):
        r.read([(0, 0, 0)])


def test_unnamed_zyx(tmp_path):
    data = write_store(tmp_path, shape=(40, 33, 70), names=None)
    r = reader.ChunkReader(str(tmp_path), "0", workers=4)
    assert np.array_equal(r.read_box((0, 0, 0), (40, 33, 70)), data)


def test_zarr_v2_store(tmp_path):
    """A zarr v2 array (a chunk an object, keys with "/" or "."): every chunk as zarr wrote it, never-written chunks
    None, through the disk cache too."""
    import numcodecs

    rng = np.random.default_rng(3)
    data = rng.integers(1, 60000, size=(70, 50, 90), dtype=np.uint16)
    data[:32, :32, :32] = 0  # never written
    for sep, comp in (("/", numcodecs.Blosc(cname="zstd", clevel=5, shuffle=1)), (".", numcodecs.Zlib(level=3)), (".", None)):
        root = tmp_path / f"v2{sep}{comp is None}"
        arr = zarr.create_array(store=zarr.storage.LocalStore(str(root)), name="0", shape=data.shape, chunks=(32, 32, 32), dtype="<u2",
                                fill_value=0, zarr_format=2, compressors=comp, chunk_key_encoding={"name": "v2", "separator": sep},
                                overwrite=True)
        arr[...] = data
        for disk in (None, reader.DiskCache(tmp_path / f"cache{sep}{comp is None}", max_bytes=1 << 30, min_free=0)):
            for _ in range(2 if disk is not None else 1):  # a second time from the disk cache
                r = reader.ChunkReader(str(root), "0", workers=4, disk=disk)
                assert r.level.layout == "v2" and r.level.chunk == (32, 32, 32)
                got = r.read(all_chunks(r.level))
                for c, a in got.items():
                    lo, hi = r.level.chunk_box(c)
                    want = data[tuple(slice(a0, a1) for a0, a1 in zip(lo, hi))]
                    if c == (0, 0, 0):
                        assert a is None
                    else:
                        assert a.shape == (32, 32, 32) and np.array_equal(a[tuple(slice(0, n) for n in want.shape)], want), c
                r.close()


def _write_n5(root, data_xyz: np.ndarray, block=(32, 32, 32), compression=None, skip=()):
    """An N5 dataset written by hand: attributes.json (dimensions and blockSize x first), a block a file x/y/z
    (header: mode 0, the block's dimensions, big-endian; values big-endian, x fastest; edge blocks short)."""
    import gzip
    import json as _json

    root.mkdir(parents=True)
    (root / "attributes.json").write_text(_json.dumps({"dimensions": list(data_xyz.shape), "blockSize": list(block), "dataType": "uint16",
                                                      "compression": compression or {"type": "raw"}, "axes": ["x", "y", "z"]}))
    grid = [-(-n // b) for n, b in zip(data_xyz.shape, block)]
    for b in itertools.product(*[range(g) for g in grid]):
        if b in skip:
            continue
        a = data_xyz[tuple(slice(i * k, (i + 1) * k) for i, k in zip(b, block))]
        head = (0).to_bytes(2, "big") + (3).to_bytes(2, "big") + b"".join(int(n).to_bytes(4, "big") for n in a.shape)
        body = np.asfortranarray(a).astype(">u2").tobytes(order="F")
        if compression and compression["type"] == "gzip":
            body = gzip.compress(body)
        p = root / str(b[0]) / str(b[1])
        p.mkdir(parents=True, exist_ok=True)
        (p / str(b[2])).write_bytes(head + body)


def test_n5_store(tmp_path):
    """An N5 dataset read as the runner reads N5 (z, y, x): every block as written, edge blocks padded with zero,
    a block not there None; raw and gzip."""
    rng = np.random.default_rng(4)
    xyz = rng.integers(1, 60000, size=(70, 50, 90), dtype=np.uint16)
    for comp in (None, {"type": "gzip", "level": 5}):
        root = tmp_path / ("n5" + ("gz" if comp else "raw")) / "s0"
        _write_n5(root, xyz, compression=comp, skip={(1, 0, 2)})
        r = reader.ChunkReader("n5://" + str(root.parent), "s0", workers=4)
        lv = r.level
        assert lv.layout == "n5" and lv.shape == (90, 50, 70) and lv.names == ("z", "y", "x")
        zyx = xyz.transpose(2, 1, 0)
        for c, a in r.read(all_chunks(lv)).items():
            if c == (2, 0, 1):  # block x 1, y 0, z 2
                assert a is None
                continue
            lo, hi = lv.chunk_box(c)
            want = zyx[tuple(slice(a0, a1) for a0, a1 in zip(lo, hi))]
            assert a.shape == (32, 32, 32), c
            assert np.array_equal(a[tuple(slice(0, n) for n in want.shape)], want), c
            assert not a[tuple(slice(n, None) for n in want.shape)].any()
        r.close()
