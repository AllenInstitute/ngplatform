"""The inner chunks of a sharded zarr v3 level (or the chunks of a zarr v2, N5 or precomputed one), read by byte ranges, many at once.

zarr-python reads an inner chunk of a shard by reading the shard's index and then the chunk's bytes, but
each call from a thread goes through its own event loop round trip, and the renderer's region reads (one
call per chunk, 32 threads: detail.read_region) carried a few MB/s from GCS. Here:

* Each shard's index (two little-endian uint64 a chunk, offset and length, in C order of the chunks within
  the shard, then a crc32c of it) is read once, by a range from the end of the shard object (or its start,
  for index_location "start"), checked, and kept. An offset and length of all ones is a chunk never
  written: the fill value.
* The chunks asked for are grouped by shard; chunks close together in a shard (a gap of at most
  `merge_gap` bytes, a request of at most `merge_max` bytes) are read as one range: zarr writes a shard's
  chunks in C order, so a row of chunks along the last axis is one request. Ranges of about 2 MB carried
  the most from GCS here (8 MB: fewer requests at once; one chunk a request: 30-40 % less).
* The requests run on a pool of threads, each with its own kept-open connection per host (http.client:
  TLS reads and blosc decompression release the GIL), and each chunk is decoded where it was read.
* A disk cache (DiskCache) keeps the chunks as stored (compressed; an empty file for a chunk never
  written), capped in bytes, least recently used out first, and stops writing when the disk is low.

Chunks are named by their index in the level's grid of inner chunks, in the array's axis order, and come
back as arrays of the whole inner chunk shape in that order (zarr stores edge chunks whole, padded with
the fill value): the caller crops at the array's edge (`chunk_box`).

Stores without shards are read too, a chunk an object (one request each, no index): zarr v2 (.zarray; a
compressor of blosc, zstd, gzip or zlib, or none; C order; no filters) and N5 (attributes.json with a
blockSize). An N5 level is given in the order the runner reads N5 in (volumes.N5Array): z, y, x, its blocks
(stored x fastest, big-endian, edge blocks cut short) decoded to that order and padded to the whole block.

Neuroglancer precomputed images are read too (layout "precomputed"), given z, y, x. Unsharded: a chunk an object. Sharded
(neuroglancer_uint64_sharded_v1): a chunk's number (its place in the grid, the bits interleaved) says its shard and its
minishard; the shard's index gives where each minishard's index is, and that where each chunk is. Both indexes are read once
and kept, the chunks as merged ranges as above (numbers in a row are neighbours in space).
"""

from __future__ import annotations

import hashlib
import http.client
import json
import math
import os
import shutil
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Callable, Iterable
from urllib.parse import urlsplit

import numpy as np

if TYPE_CHECKING:
    from ..precomputed import PrecomputedArray

EMPTY = np.uint64(0xFFFFFFFFFFFFFFFF)
Coord = tuple[int, ...]


def _http_url(url: str) -> str:
    """gs:// and s3:// as public HTTPS; anything else as given (without a trailing slash), and without a format's
    prefix (zarr2://, n5://, ... as Neuroglancer writes them) and what follows a # (how it is to be read)."""
    url = url.split("#")[0]
    for p in ("zarr3://", "zarr2://", "zarr://", "n5://"):
        if url.startswith(p):
            url = url[len(p):]
    if url.startswith("gs://"):
        url = "https://storage.googleapis.com/" + url[5:]
    elif url.startswith("s3://"):
        b, _, rest = url[5:].partition("/")
        url = f"https://{b}.s3.amazonaws.com/{rest}"
    return url.rstrip("/")


# ---------------------------------------------------------------- byte sources


class _Http:
    """Byte ranges of objects under a base URL, on connections kept open per thread."""

    def __init__(self, base: str, timeout: float = 60.0):
        self.base = base
        self.timeout = timeout
        self._local = threading.local()
        self.requests = 0
        self.bytes = 0
        self._lock = threading.Lock()

    def _get(self, key: str, header: str | None) -> bytes | None:
        u = urlsplit(f"{self.base}/{key}")
        path = u.path + (f"?{u.query}" if u.query else "")
        conns = getattr(self._local, "d", None)
        if conns is None:
            conns = self._local.d = {}
        for attempt in range(4):
            c = conns.get(u.netloc)
            if c is None:
                c = (http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection)(u.netloc, timeout=self.timeout)
                conns[u.netloc] = c
            try:
                c.request("GET", path, headers={"User-Agent": "ngplatform-render", **({"Range": header} if header else {})})
                r = c.getresponse()
                body = r.read()
            except (http.client.HTTPException, OSError):
                # A connection the server closed while idle, or a reset: another connection, a moment later.
                c.close()
                conns.pop(u.netloc, None)
                if attempt == 3:
                    raise
                time.sleep(0.1 * (attempt + 1))
                continue
            if r.status in (403, 404):
                return None
            if r.status in (429, 500, 502, 503, 504) and attempt < 3:
                time.sleep(0.5 * (attempt + 1))
                continue
            if r.status >= 400:
                raise OSError(f"HTTP {r.status} for {self.base}/{key}")
            with self._lock:
                self.requests += 1
                self.bytes += len(body)
            return body  # a 200 to a range: the whole object, which the caller slices
        return None

    def range(self, key: str, start: int, length: int) -> bytes | None:
        body = self._get(key, f"bytes={start}-{start + length - 1}")
        if body is not None and len(body) > length:  # a server that sent the whole object
            body = body[start:start + length]
        return body

    def suffix(self, key: str, length: int) -> bytes | None:
        body = self._get(key, f"bytes=-{length}")
        if body is not None and len(body) > length:
            body = body[-length:]
        return body

    def whole(self, key: str) -> bytes | None:
        return self._get(key, None)


class _Files:
    """Byte ranges of files under a folder."""

    def __init__(self, base: str):
        self.base = Path(base)
        self.requests = 0
        self.bytes = 0
        self._lock = threading.Lock()

    def _read(self, key: str, start: int, length: int, from_end: bool) -> bytes | None:
        p = self.base / key
        try:
            with open(p, "rb") as f:
                if from_end:
                    f.seek(0, os.SEEK_END)
                    start = max(0, f.tell() - length)
                f.seek(start)
                b = f.read(length)
        except FileNotFoundError:
            return None
        with self._lock:
            self.requests += 1
            self.bytes += len(b)
        return b

    def range(self, key: str, start: int, length: int) -> bytes | None:
        return self._read(key, start, length, False)

    def suffix(self, key: str, length: int) -> bytes | None:
        return self._read(key, 0, length, True)

    def whole(self, key: str) -> bytes | None:
        p = self.base / key
        return self._read(key, 0, p.stat().st_size, False) if p.is_file() else None


def _source(base: str):
    return _Http(base) if base.startswith(("http://", "https://")) else _Files(base)


# ---------------------------------------------------------------- the level's layout


@dataclass
class ShardedLevel:
    """A zarr v3 array stored with the sharding codec: its shape, shard and inner chunk shapes (array axis
    order), data type, fill value, how its chunks are encoded and where each shard's index is. Or a store
    without shards (layout "v2" or "n5": a chunk an object; its shard is the chunk, `inner` its compressor)."""

    base: str  # the array's folder (URL or path)
    path: str  # its path within the store (the level's name)
    shape: tuple[int, ...]
    shard: tuple[int, ...]
    chunk: tuple[int, ...]
    dtype: np.dtype
    fill: float
    names: tuple[str, ...]  # dimension names (may be empty strings)
    key_sep: str
    key_prefix: str  # "c" for the default encoding, "" for v2-style keys
    inner: list[dict]  # the inner chunks' codecs
    index_at_end: bool
    index_crc: bool
    layout: str = "sharded"  # "sharded" (zarr v3), "v2" (zarr v2), "n5" or "precomputed"
    pre: PrecomputedArray | None = None  # a precomputed scale (its shards, file names and encoding)
    per_shard: tuple[int, ...] = field(init=False)

    def __post_init__(self):
        self.per_shard = tuple(s // c for s, c in zip(self.shard, self.chunk))

    @property
    def grid(self) -> tuple[int, ...]:
        """Inner chunks along each axis."""
        return tuple(-(-n // c) for n, c in zip(self.shape, self.chunk))

    @property
    def in_shards(self) -> bool:
        """Whether many chunks share a file, found by its index."""
        return self.layout == "sharded" or (self.pre is not None and self.pre.sharding is not None)

    @property
    def index_bytes(self) -> int:
        return 16 * math.prod(self.per_shard) + (4 if self.index_crc else 0)

    def shard_key(self, shard: Coord) -> str:
        if self.pre is not None:
            return self.pre._shards.file(shard[0]) if self.in_shards else self.pre.file_of(tuple(int(i) for i in reversed(shard)))
        parts = [str(int(i)) for i in shard]
        if self.layout == "n5":
            parts.reverse()  # N5 names a block x/y/z; the level is given z, y, x
        return self.key_sep.join(([self.key_prefix] if self.key_prefix else []) + parts)

    def shard_of(self, c: Coord) -> tuple[Coord, int]:
        """The shard holding inner chunk `c`, and the chunk's place in that shard's index (C order; a sharded precomputed
        chunk: its number)."""
        if self.pre is not None and self.in_shards:
            from ..precomputed import compressed_morton

            key = compressed_morton(tuple(int(i) for i in reversed(c)), self.pre.grid)
            return (self.pre._shards.place(key)[0],), key
        s = tuple(int(i) // p for i, p in zip(c, self.per_shard))
        local = tuple(int(i) % p for i, p in zip(c, self.per_shard))
        return s, int(np.ravel_multi_index(local, self.per_shard))

    def chunk_box(self, c: Coord) -> tuple[tuple[int, ...], tuple[int, ...]]:
        """The voxels (lo, hi exclusive; array order) chunk `c` holds within the array."""
        lo = tuple(int(i) * k for i, k in zip(c, self.chunk))
        hi = tuple(min(n, a + k) for n, a, k in zip(self.shape, lo, self.chunk))
        return lo, hi


class _Described:
    """A level's description files, as its files show them to be (volumes.examined); its other files as they are."""

    def __init__(self, src, url: str, path: str):
        from ..volumes import examined

        self.src, self.files, self.path = src, examined(url).files, path

    def whole(self, key: str) -> bytes | None:
        at = f"{self.path}/{key}"
        if at not in self.files:
            return self.src.whole(key)
        return None if self.files[at] is None else json.dumps(self.files[at]).encode()


def open_level(url: str, path: str) -> ShardedLevel:
    """The layout of a level (`path` within the store at `url`), from its zarr.json (or a zarr v2 .zarray, or an
    N5 attributes.json; a precomputed image's info). A ValueError when it is a zarr v3 array without shards, or its codecs
    are not ones decoded here."""
    if url.strip().startswith("precomputed://"):
        return _open_precomputed(url, path)
    base = f"{_http_url(url)}/{path}".rstrip("/")
    src = _Described(_source(base), url, path)
    raw = src.whole("zarr.json")
    if raw is None:
        v2 = src.whole(".zarray")
        if v2 is not None:
            return _open_v2(base, path, json.loads(v2))
        n5 = src.whole("attributes.json")
        if n5 is not None and "blockSize" in (a := json.loads(n5)):
            return _open_n5(base, path, a)
        raise ValueError(f"{base}: no zarr.json, .zarray or N5 attributes.json (not an array)")
    meta = json.loads(raw)
    if meta.get("zarr_format") != 3 or meta.get("node_type") != "array":
        raise ValueError(f"{base}: not a zarr v3 array")
    codecs = meta["codecs"]
    if len(codecs) != 1 or codecs[0]["name"] != "sharding_indexed":
        raise ValueError(f"{base}: not sharded (codecs {[c['name'] for c in codecs]})")
    cfg = codecs[0]["configuration"]
    inner = cfg["codecs"]
    for c in inner:
        if c["name"] == "bytes" and c.get("configuration", {}).get("endian", "little") != "little":
            raise ValueError(f"{base}: big-endian chunks are not read here")
        if c["name"] not in ("bytes", "blosc", "zstd", "gzip"):
            raise ValueError(f"{base}: inner codec {c['name']!r} is not read here")
    idx = [c["name"] for c in cfg.get("index_codecs", [])]
    if any(n not in ("bytes", "crc32c") for n in idx):
        raise ValueError(f"{base}: index codecs {idx} are not read here")
    enc = meta.get("chunk_key_encoding", {"name": "default"})
    sep = enc.get("configuration", {}).get("separator", "/" if enc.get("name") == "default" else ".")
    prefix = "c" if enc.get("name", "default") == "default" else ""
    shard = tuple(int(v) for v in meta["chunk_grid"]["configuration"]["chunk_shape"])
    fill = meta.get("fill_value", 0)
    return ShardedLevel(base, path, tuple(int(v) for v in meta["shape"]), shard, tuple(int(v) for v in cfg["chunk_shape"]),
                        np.dtype(meta["data_type"]).newbyteorder("<"), float(fill if fill is not None else 0),
                        tuple(str(n or "") for n in (meta.get("dimension_names") or [""] * len(shard))), sep, prefix,
                        inner, cfg.get("index_location", "end") == "end", "crc32c" in idx)


def _open_precomputed(url: str, path: str) -> ShardedLevel:
    """A scale of a Neuroglancer precomputed image as a level, z, y, x."""
    from ..precomputed import level_array, open_precomputed

    a = level_array(url, open_precomputed(url), path)
    return ShardedLevel(f"{a.base}/{a.key}", path, a.shape, a.chunks, a.chunks, a.dtype.newbyteorder("<"), 0.0, ("z", "y", "x"), "/", "", [],
                        False, False, "precomputed", a)


def _open_v2(base: str, path: str, meta: dict) -> ShardedLevel:
    """A zarr v2 array (its .zarray) as a level whose chunks are objects of their own."""
    if meta.get("filters"):
        raise ValueError(f"{base}: zarr v2 filters {[f.get('id') for f in meta['filters']]} are not read here")
    if meta.get("order", "C") != "C":
        raise ValueError(f"{base}: zarr v2 chunks in {meta.get('order')} order are not read here")
    comp = meta.get("compressor")
    if comp is not None and comp.get("id") not in ("blosc", "zstd", "gzip", "zlib"):
        raise ValueError(f"{base}: zarr v2 compressor {comp.get('id')!r} is not read here")
    stored = np.dtype(meta["dtype"])
    chunk = tuple(int(v) for v in meta["chunks"])
    fill = meta.get("fill_value", 0)
    return ShardedLevel(base, path, tuple(int(v) for v in meta["shape"]), chunk, chunk, stored.newbyteorder("<"),
                        float(fill if isinstance(fill, (int, float)) else 0), ("",) * len(chunk),
                        meta.get("dimension_separator", "."), "", [{"compressor": comp, "dtype": stored.str}], True, False, "v2")


def n5_compression(a: dict) -> dict:
    """How an N5 dataset's blocks are compressed: `compression`, or `compressionType` as the first N5 stores have it."""
    return a.get("compression") or {"type": a.get("compressionType") or "raw"}


def _open_n5(base: str, path: str, a: dict) -> ShardedLevel:
    """An N5 dataset (its attributes.json) as a level, its axes the store's turned round (as volumes.N5Array reads N5: z,
    y, x for most), a block an object."""
    comp = n5_compression(a)
    if comp.get("type", "raw") not in ("raw", "blosc", "gzip", "zstd", "xz", "bzip2"):
        raise ValueError(f"{base}: N5 compression {comp.get('type')!r} is not read here")
    shape = tuple(int(v) for v in reversed(a["dimensions"]))
    chunk = tuple(int(v) for v in reversed(a["blockSize"]))
    axes = a.get("axes")
    names = tuple(str(n) for n in reversed(axes)) if axes and len(axes) == len(shape) else (("z", "y", "x") if len(shape) == 3 else ("",) * len(shape))
    return ShardedLevel(base, path, shape, chunk, chunk, np.dtype(a["dataType"]).newbyteorder("<"), 0.0, names, "/", "",
                        [comp], True, False, "n5")


def _codec(cfg: dict | None):
    """A numcodecs codec for a zarr v2 compressor or an N5 compression (None: raw)."""
    import numcodecs

    if not cfg:
        return None
    kind = cfg.get("id") or cfg.get("type")
    if kind == "raw":
        return None
    if kind == "blosc":
        return numcodecs.Blosc()  # its own header says how the bytes were packed
    if kind == "zstd":
        return numcodecs.Zstd()
    if kind == "gzip":
        return numcodecs.Zlib() if cfg.get("useZlib") else numcodecs.GZip()
    if kind == "zlib":
        return numcodecs.Zlib()
    if kind == "xz":
        return numcodecs.LZMA()
    if kind == "bzip2":
        return numcodecs.BZ2()
    raise ValueError(f"compression {kind!r} is not read here")


def _decode_n5(level: ShardedLevel, data: bytes) -> np.ndarray:
    """An N5 block (header: mode, dimensions, each big-endian; then the compressed values, big-endian, x
    fastest) as the whole block z, y, x: a block at the edge (stored short) padded with zero."""
    mode, nd = int.from_bytes(data[0:2], "big"), int.from_bytes(data[2:4], "big")
    if mode not in (0, 1):
        raise ValueError(f"{level.base}: N5 block mode {mode} is not read here")
    dims = [int.from_bytes(data[4 + 4 * i: 8 + 4 * i], "big") for i in range(nd)]  # x, y, z
    off = 4 + 4 * nd + (4 if mode == 1 else 0)
    codec = _codec(level.inner[0])
    b = codec.decode(data[off:]) if codec is not None else data[off:]
    return _whole(level, np.frombuffer(b, level.dtype.newbyteorder(">"), count=math.prod(dims)).reshape(dims[::-1]).astype(level.dtype))


def _whole(level: ShardedLevel, a: np.ndarray) -> np.ndarray:
    """A chunk stored short at the array's edge, padded with zero to the whole chunk."""
    if a.shape == level.chunk:
        return a
    out = np.zeros(level.chunk, level.dtype)
    out[tuple(slice(0, n) for n in a.shape)] = a
    return out


def decode_chunk(level: ShardedLevel, data: bytes, c: Coord) -> np.ndarray:
    """The stored bytes of inner chunk `c` as an array of the inner chunk's shape (array order)."""
    import numcodecs

    if level.pre is not None:
        return _whole(level, level.pre.decode_stored(data, c))
    if level.layout == "n5":
        return _decode_n5(level, data)
    if level.layout == "v2":
        codec = _codec(level.inner[0]["compressor"])
        b = codec.decode(data) if codec is not None else data
        return np.frombuffer(b, np.dtype(level.inner[0]["dtype"])).astype(level.dtype, copy=False).reshape(level.chunk)
    b = data
    for c in reversed(level.inner):
        name = c["name"]
        if name == "blosc":
            b = numcodecs.Blosc().decode(b)
        elif name == "zstd":
            b = numcodecs.Zstd().decode(b)
        elif name == "gzip":
            b = numcodecs.GZip().decode(b)
    return np.frombuffer(b, level.dtype).reshape(level.chunk)


def _crc32c(b: bytes) -> int | None:
    try:
        import google_crc32c
    except ImportError:
        try:
            import crc32c  # type: ignore[import-not-found]
        except ImportError:
            return None
        return int(crc32c.crc32c(b))
    return int(google_crc32c.value(b))


# ---------------------------------------------------------------- the disk cache


def default_cache_dir() -> Path:
    return Path(os.environ.get("NGP_STREAM_DISK_CACHE") or "~/.cache/ngplatform/chunks").expanduser()


def default_cache_bytes() -> int:
    # The home disk of the machine this was written on has tens of GB free: 20 GB by default, not more.
    return int(float(os.environ.get("NGP_STREAM_DISK_CACHE_GB", "20")) * (1 << 30))


class DiskCache:
    """Stored (compressed) chunks on disk, one file each, under root/<hash of the level's URL>/<shard>/<chunk's
    place in the shard>; an empty file for a chunk never written. At most `max_bytes`; past that, the least recently used files go (by
    their modification time, touched on each read) down to 90 % of it. Nothing is written while the disk has
    less than `min_free` bytes free."""

    def __init__(self, root: Path | str | None = None, max_bytes: int | None = None, min_free: int = 10 << 30):
        self.root = Path(root) if root is not None else default_cache_dir()
        self.max_bytes = int(max_bytes if max_bytes is not None else default_cache_bytes())
        self.min_free = int(min_free)
        self.root.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self.bytes = sum(e[1] for e in self._entries())
        self.hits = 0
        self.misses = 0

    def _entries(self) -> list[tuple[float, int, str]]:
        out = []
        for dirpath, _, files in os.walk(self.root):
            for f in files:
                p = os.path.join(dirpath, f)
                try:
                    st = os.stat(p)
                except OSError:
                    continue
                out.append((st.st_mtime, st.st_size, p))
        return out

    def path(self, level: ShardedLevel, c: Coord) -> Path:
        store = hashlib.sha1(level.base.encode()).hexdigest()[:16]
        shard, i = level.shard_of(c)
        return self.root / store / "_".join(str(int(v)) for v in shard) / str(i)

    def get(self, level: ShardedLevel, c: Coord) -> bytes | None:
        """The chunk's stored bytes (b"" for a chunk never written), or None when not cached."""
        p = self.path(level, c)
        try:
            b = p.read_bytes()
        except (FileNotFoundError, NotADirectoryError):
            self.misses += 1
            return None
        try:
            os.utime(p)
        except OSError:
            pass
        self.hits += 1
        return b

    def put(self, level: ShardedLevel, c: Coord, data: bytes) -> None:
        p = self.path(level, c)
        if p.exists():
            return
        try:
            if shutil.disk_usage(self.root).free < self.min_free + len(data):
                return
            p.parent.mkdir(parents=True, exist_ok=True)
            tmp = p.with_name(f"{p.name}.{os.getpid()}.{threading.get_ident()}.tmp")
            tmp.write_bytes(data)
            os.replace(tmp, p)
        except OSError:
            return
        with self._lock:
            self.bytes += len(data)
            over = self.bytes > self.max_bytes
        if over:
            self.evict()

    def evict(self, to_bytes: int | None = None) -> int:
        """Removes the least recently used chunks until the cache holds at most `to_bytes` (90 % of the cap):
        how many bytes went."""
        target = int(0.9 * self.max_bytes) if to_bytes is None else int(to_bytes)
        with self._lock:
            entries = sorted(self._entries())
            total = sum(e[1] for e in entries)
            gone = 0
            for _, n, p in entries:
                if total - gone <= target:
                    break
                try:
                    os.remove(p)
                    gone += n
                except OSError:
                    pass
            self.bytes = total - gone
        return gone


# ---------------------------------------------------------------- the reader


@dataclass
class ReadStats:
    chunks: int = 0  # chunks asked for
    empty: int = 0  # of them, never written (the fill value)
    from_disk: int = 0  # of them, from the disk cache
    requests: int = 0  # range requests for chunks (not indexes)
    stored_bytes: int = 0  # bytes of the chunks as stored (compressed)
    decoded_bytes: int = 0
    seconds: float = 0.0

    def mb_s(self) -> tuple[float, float]:
        """Stored and decoded MB/s."""
        s = max(self.seconds, 1e-9)
        return self.stored_bytes / 1e6 / s, self.decoded_bytes / 1e6 / s


class ChunkReader:
    """Reads inner chunks of one sharded level (see the module's notes).

    read(coords): {coord: array of the inner chunk shape, or None for a chunk never written}.
    read_stored(coords): the same as stored bytes (b"" for never written), not decoded.
    """

    def __init__(self, url: str, path: str, workers: int = 128, disk: DiskCache | None = None,
                 merge_gap: int = 256 << 10, merge_max: int = 2 << 20, level: ShardedLevel | None = None):
        self.url = url
        self.level = level or open_level(url, path)
        self.src = _source(self.level.base)
        self.disk = disk
        self.merge_gap, self.merge_max = int(merge_gap), int(merge_max)
        self.workers = int(workers)
        self._pool = ThreadPoolExecutor(max_workers=self.workers, thread_name_prefix="ngp-chunks")
        self._index: dict[tuple, object] = {}
        self._index_lock = threading.Lock()
        self._index_wait: dict[tuple, threading.Event] = {}
        self.last = ReadStats()

    def close(self) -> None:
        self._pool.shutdown(wait=False, cancel_futures=True)

    # The shard indexes.
    def _once(self, key: tuple, read: Callable[[], object]):
        """What `read` gives for `key`, read once and kept; threads asking at once wait for one read."""
        while True:
            with self._index_lock:
                if key in self._index:
                    return self._index[key]
                ev = self._index_wait.get(key)
                mine = ev is None
                if mine:
                    ev = self._index_wait[key] = threading.Event()
            if mine:
                break
            ev.wait()  # then looked for again: the thread that read it may have failed
        try:
            got = read()
            with self._index_lock:
                self._index[key] = got
        finally:
            with self._index_lock:
                self._index_wait.pop(key, None)
            ev.set()
        return got

    def index(self, shard: Coord) -> np.ndarray | None:
        """A shard's index, (chunks in the shard, 2) uint64 offset and length (a precomputed shard: (minishards, 2), where
        each one's index starts and ends in the file); None when the shard does not exist (every chunk the fill value)."""
        return self._once(shard, lambda: self._read_index(shard))

    def _read_index(self, shard: Coord) -> np.ndarray | None:
        lv = self.level
        key = lv.shard_key(shard)
        n = lv.index_bytes if lv.pre is None else lv.pre._shards.index_bytes
        b = self.src.suffix(key, n) if lv.index_at_end else self.src.range(key, 0, n)
        if b is None:
            return None
        if len(b) != n:
            raise OSError(f"{lv.base}/{key}: index of {len(b)} bytes, expected {n}")
        if lv.pre is not None:
            return np.frombuffer(b, "<u8").reshape(-1, 2) + np.uint64(n)
        body = b[:-4] if lv.index_crc else b
        if lv.index_crc:
            want = int.from_bytes(b[-4:], "little")
            got = _crc32c(body)
            if got is not None and got != want:
                raise OSError(f"{lv.base}/{key}: the shard index's checksum does not match")
        return np.frombuffer(body, "<u8").reshape(-1, 2)

    def _minishard(self, shard: Coord, mini: int) -> tuple[np.ndarray, np.ndarray, np.ndarray] | None:
        """A precomputed minishard's index (precomputed.Shards.minishard_index); None when it holds nothing."""
        idx = self.index(shard)
        if idx is None or idx[mini, 1] <= idx[mini, 0]:
            return None

        def read():
            lv, (a, b) = self.level, (int(v) for v in idx[mini])
            m = self.src.range(lv.shard_key(shard), a, b - a)
            if m is None or len(m) < b - a:
                raise OSError(f"{lv.base}/{lv.shard_key(shard)}: bytes {a}+{b - a} could not be read")
            return lv.pre._shards.minishard_index(m)

        return self._once((*shard, "minishard", mini), read)

    def _span(self, shard: Coord, i: int) -> tuple[int, int] | None:
        """Where a chunk's bytes are in its shard's file (`i`: its place there, as shard_of gives it); None for a chunk
        never written, or a shard that is not there."""
        if self.level.pre is not None:
            m = self._minishard(shard, self.level.pre._shards.place(i)[1])
            k = int(np.searchsorted(m[0], np.uint64(i))) if m is not None else 0
            return (int(m[1][k]), int(m[2][k])) if m is not None and k < len(m[0]) and int(m[0][k]) == i else None
        idx = self.index(shard)
        if idx is None or (idx[i][0] == EMPTY and idx[i][1] == EMPTY):
            return None
        return int(idx[i][0]), int(idx[i][1])

    # Reading.
    def _ranges(self, shard: Coord, members: list[tuple[Coord, int]]) -> tuple[list[tuple[int, int, list[tuple[Coord, int, int]]]], list[Coord]]:
        """The chunks of one shard as merged byte ranges: [(start, length, [(coord, offset in range, nbytes)])],
        and the chunks never written."""
        empty, spans = [], []
        for c, i in members:
            at = self._span(shard, i)
            if at is None:
                empty.append(c)
            else:
                spans.append((*at, c))
        spans.sort()
        out: list[tuple[int, int, list[tuple[Coord, int, int]]]] = []
        for off, nb, c in spans:
            if out:
                s, ln, parts = out[-1]
                if off - (s + ln) <= self.merge_gap and off + nb - s <= self.merge_max and off >= s + ln:
                    parts.append((c, off - s, nb))
                    out[-1] = (s, off + nb - s, parts)
                    continue
            out.append((off, nb, [(c, 0, nb)]))
        return out, empty

    def read_stored(self, coords: Iterable[Coord], decode: bool = False,
                    cancelled: Callable[[], bool] = lambda: False) -> dict[Coord, object]:
        """Chunks as stored (bytes; b"" for never written), or decoded (arrays; None for never written)."""
        t0 = time.perf_counter()
        st = ReadStats()
        lv = self.level
        coords = list(dict.fromkeys(tuple(int(v) for v in c) for c in coords))
        st.chunks = len(coords)
        out: dict[Coord, object] = {}
        lock = threading.Lock()

        def finish(c: Coord, b: bytes, from_disk: bool) -> None:
            v: object = b
            if decode:
                try:
                    v = decode_chunk(lv, b, c) if b else None
                except Exception as e:  # noqa: BLE001 - each codec has errors of its own
                    # A damaged piece: told of, and read as one never written.
                    from ..volumes import note_file

                    note_file(self.url, lv.path, c if lv.pre is not None else lv.shard_of(c)[0], e)
                    v = None
            with lock:
                out[c] = v
                st.stored_bytes += len(b)
                if b:
                    st.decoded_bytes += math.prod(lv.chunk) * lv.dtype.itemsize
                else:
                    st.empty += 1
                st.from_disk += from_disk

        todo: dict[Coord, list[tuple[Coord, int]]] = {}

        def cached(c: Coord) -> bool:
            # The disk cache read and the chunk decoded on the reader's threads (decoding was the caller's alone).
            b = self.disk.get(lv, c) if self.disk is not None else None
            if b is None:
                return False
            finish(c, b, True)
            return True

        for c, hit in zip(coords, self._pool.map(cached, coords) if self.disk is not None else [False] * len(coords)):
            if hit:
                continue
            s, i = lv.shard_of(c)
            todo.setdefault(s, []).append((c, i))

        if not lv.in_shards:
            # A chunk an object: each read whole (none there: never written).
            def whole(c: Coord) -> None:
                if cancelled():
                    return
                b = self.src.whole(lv.shard_key(c)) or b""
                if self.disk is not None:
                    self.disk.put(lv, c, b)
                finish(c, b, False)

            st.requests = len(todo)
            for f in [self._pool.submit(whole, s) for s in todo]:
                f.result()
            st.seconds = time.perf_counter() - t0
            self.last = st
            return out

        # The shards' indexes first (once each), then every range at once.
        shards = list(todo)
        if lv.pre is not None:
            # The minishards' indexes too, side by side: one shard holds many.
            minis = {(s, lv.pre._shards.place(i)[1]) for s, ms in todo.items() for _, i in ms}
            list(self._pool.map(self.index, shards))
            list(self._pool.map(lambda k: self._minishard(*k), minis))
        plans = dict(zip(shards, self._pool.map(lambda s: self._ranges(s, todo[s]), shards)))
        jobs = []
        for s, (ranges, empty) in plans.items():
            for c in empty:
                finish(c, b"", False)
                if self.disk is not None:
                    self.disk.put(lv, c, b"")
            for r in ranges:
                jobs.append((s, r))

        def fetch(job) -> None:
            if cancelled():
                return
            s, (start, length, parts) = job
            body = self.src.range(lv.shard_key(s), start, length)
            if body is None or len(body) < length:
                raise OSError(f"{lv.base}/{lv.shard_key(s)}: bytes {start}+{length} could not be read")
            for c, o, nb in parts:
                b = bytes(body[o:o + nb])
                if self.disk is not None:
                    self.disk.put(lv, c, b)
                finish(c, b, False)

        st.requests = len(jobs)
        for f in [self._pool.submit(fetch, j) for j in jobs]:
            f.result()
        st.seconds = time.perf_counter() - t0
        self.last = st
        return out

    def read(self, coords: Iterable[Coord], cancelled: Callable[[], bool] = lambda: False) -> dict[Coord, np.ndarray | None]:
        """Chunks decoded: arrays of the inner chunk shape (array order), None for a chunk never written."""
        return self.read_stored(coords, decode=True, cancelled=cancelled)  # type: ignore[return-value]

    def read_box(self, lo: Coord, hi: Coord) -> np.ndarray:
        """Voxels lo .. hi - 1 (array order) as one array, the fill value where no chunk was written."""
        lv = self.level
        rng = [range(a // k, (b - 1) // k + 1) for a, b, k in zip(lo, hi, lv.chunk)]
        import itertools

        coords = list(itertools.product(*rng))
        got = self.read(coords)
        out = np.full([b - a for a, b in zip(lo, hi)], lv.fill, lv.dtype)
        for c, a in got.items():
            clo, chi = lv.chunk_box(c)
            s_out, s_in = [], []
            for k in range(len(lo)):
                a0, a1 = max(lo[k], clo[k]), min(hi[k], chi[k])
                s_out.append(slice(a0 - lo[k], a1 - lo[k]))
                s_in.append(slice(a0 - clo[k], a1 - clo[k]))
            if a is not None:
                out[tuple(s_out)] = a[tuple(s_in)]
        return out
