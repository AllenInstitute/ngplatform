"""Writes small HDF5 files with h5py, and what h5py reads back from them:
old and new kinds of file, groups with few and many members, arrays kept in
every way this reader knows, each filter, each kind of number and text.

    python generate.py   (needs h5py)
"""
import json
import os

import h5py
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
rng = np.random.default_rng(5)
want = {}


def fill(f, name):
    a3 = rng.integers(0, 1000, (7, 11, 13)).astype("<i4")
    sets = {
        "contiguous": dict(data=a3),
        "chunked": dict(data=a3, chunks=(3, 4, 5)),
        "gzip": dict(data=a3, chunks=(3, 4, 5), compression="gzip", shuffle=True, fletcher32=True),
        "lzf": dict(data=np.repeat(np.arange(40), 50).astype("<u2"), chunks=(300,), compression="lzf", shuffle=True),
        "one_chunk": dict(data=a3, chunks=a3.shape, compression="gzip"),
        "many_chunks": dict(data=np.arange(5000, dtype="<i8") * 2**40, chunks=(2,)),
        "big_endian": dict(data=rng.uniform(-1, 1, 9).astype(">f8")),
        "half": dict(data=np.array([0.5, -2, 65504, np.inf], "<f2")),
        "bytes1": dict(data=np.arange(-4, 4, dtype="i1")),
        "uint64": dict(data=np.array([0, 2**63 + 5], "u8")),
        "bools": dict(data=np.array([True, False, True])),
        "scalar": dict(data=3.25),
        "one_text": dict(data="Purkinje β"),
        "texts": dict(data=np.array(["", "a", "Zelle β", "x" * 300], object), dtype=h5py.string_dtype()),
        "texts_gzip": dict(data=np.array([f"name {i}" for i in range(500)], object), dtype=h5py.string_dtype(), chunks=(64,), compression="gzip"),
        "fixed_text": dict(data=np.array([b"ab", b"abcd", b""], "S4")),
        "empty": dict(shape=(0, 4), dtype="f4"),
        "rows": dict(data=np.array([(1, 2.5, b"ab"), (3, 4.5, b"c")], [("n", "<i4"), ("v", "<f8"), ("s", "S3")])),
    }
    g = f.create_group("sets")
    for k, kw in sets.items():
        g.create_dataset(k, **kw)
    d = g.create_dataset("holes", shape=(10, 10), chunks=(5, 5), dtype="f4", fillvalue=7)
    d[7:9, 1:3] = 1
    many = f.create_group("many", track_order=name == "ordered")
    for i in range(130):
        many.create_dataset(f"column_{i:03d}", data=np.array([i, -i]))
    few = f.create_group("few/inner")
    few["soft"] = h5py.SoftLink("/sets/texts")
    for i in range(30):
        few.attrs[f"a{i}"] = i / 4
    few.attrs["encoding-type"] = "dataframe"
    few.attrs["column-order"] = np.array(["one", "zwei β"], object)
    few.attrs["words"] = np.array([b"ab", b"c"])
    few.attrs["none"] = h5py.Empty("f4")
    few.attrs["ref"] = f["sets"].ref


def plain(v):
    if isinstance(v, (bytes, np.bytes_)):
        return v.decode()
    if isinstance(v, np.ndarray):
        if v.dtype.names:
            return {n: plain(v[n]) for n in v.dtype.names}
        return [plain(x) for x in v.ravel()]
    if isinstance(v, (np.integer, int)) and not isinstance(v, (bool, np.bool_)):
        return int(v) if abs(int(v)) < 2**53 else str(int(v))
    if isinstance(v, (bool, np.bool_)):
        return int(v)
    if isinstance(v, (float, np.floating)):
        return float(v) if np.isfinite(v) else str(v)
    return v


for name, kw in {"earliest": {}, "latest": dict(libver="latest"), "ordered": dict(track_order=True), "userblock": dict(userblock_size=1024)}.items():
    rng = np.random.default_rng(5)
    path = os.path.join(HERE, f"{name}.h5")
    with h5py.File(path, "w", **kw) as f:
        fill(f, name)
    with h5py.File(path) as f:
        want[name] = {
            "sets": {k: {"shape": list(d.shape), "values": plain(d.asstr()[()] if h5py.check_string_dtype(d.dtype) and k != "fixed_text" else d[()])} for k, d in f["sets"].items()},
            "many": sorted(f["many"]),
            "attrs": {k: plain(v) for k, v in f["few/inner"].attrs.items() if k not in ("none", "ref")},
        }
same = want["earliest"]
assert all(json.dumps(w["sets"], sort_keys=True) == json.dumps(same["sets"], sort_keys=True) for w in want.values())
json.dump(same, open(os.path.join(HERE, "expected.json"), "w"), ensure_ascii=False)
print("written")
