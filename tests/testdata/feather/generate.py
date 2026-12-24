"""Writes Feather (Arrow IPC v2) point tables with pyarrow, and expected.json:
the same points in three compressions (LZ4, the default; ZSTD; none),
several record batches, a text column before the numbers, nulls, and
integer, boolean and half-float columns.

    python generate.py   (needs pyarrow)
"""
import json
import os

import numpy as np
import pyarrow as pa
import pyarrow.feather as feather

HERE = os.path.dirname(os.path.abspath(__file__))
rng = np.random.default_rng(11)
n = 25
table = pa.table({
    "cell_type": pa.array([f"t{i % 3}" for i in range(n)]),
    "x_location": pa.array(rng.uniform(0, 100, n)),
    "y_location": pa.array(rng.uniform(0, 50, n).astype(np.float32)),
    "z_location": pa.array(rng.uniform(0, 10, n)),
    "qv": pa.array([None if i % 7 == 3 else float(i) for i in range(n)], pa.float64()),
    "count": pa.array(rng.integers(-5, 1000, n), pa.int64()),
    "small": pa.array(rng.integers(-100, 100, n), pa.int8()),
    "flag": pa.array([i % 2 == 0 for i in range(n)]),
    "half": pa.array(rng.uniform(0, 4, n).astype(np.float16)),
})
for name, compression in [("points_lz4.feather", "lz4"), ("points_zstd.feather", "zstd"), ("points_plain.feather", "uncompressed")]:
    feather.write_feather(table, os.path.join(HERE, name), compression=compression, chunksize=10)
# Enough repetition that every buffer is stored compressed (small ones may be kept as they are).
big = pa.table({"x": pa.array(np.repeat(np.arange(500, dtype=np.float64), 8)), "y": pa.array(np.tile(np.arange(8, dtype=np.float64), 500)), "label": pa.array(np.repeat(np.arange(40, dtype=np.int32), 100))})
for name, compression in [("grid_lz4.feather", "lz4"), ("grid_zstd.feather", "zstd")]:
    feather.write_feather(big, os.path.join(HERE, name), compression=compression, chunksize=1500)

expected = {c: [None if v is None else float(v) for v in table[c].to_pylist()] for c in table.column_names if c != "cell_type"}
with open(os.path.join(HERE, "expected.json"), "w") as f:
    json.dump(expected, f)

# Text as pandas writes it: a category column (indices into a dictionary, one category unused) before the numbers,
# strings with nulls, commas and other alphabets, 64-bit offsets, and categories that are numbers.
types = ["Purkinje, layer 1", "Zelle β", None, "granule"]
names = pa.table({
    "cell_type": pa.DictionaryArray.from_arrays(pa.array([[0, 1, None, 2][i % 4] for i in range(n)], pa.int8()), pa.array([types[0], types[1], types[3], "none here"])),
    "x": pa.array(np.arange(n, dtype=np.float64)),
    "gene": pa.array([types[i % 4] for i in range(n)]),
    "y": pa.array(np.arange(n, dtype=np.float32) * 2),
    "long": pa.array([f"g{i % 5}" for i in range(n)], pa.large_string()),
    "slice": pa.DictionaryArray.from_arrays(pa.array([i % 2 for i in range(n)], pa.int32()), pa.array([30, 10], pa.int64())),
    "last": pa.array(np.arange(n, dtype=np.int32) + 5),
})
for name, compression in [("names_lz4.feather", "lz4"), ("names_plain.feather", "uncompressed")]:
    feather.write_feather(names, os.path.join(HERE, name), compression=compression, chunksize=10)
with open(os.path.join(HERE, "names.json"), "w") as f:
    json.dump({c: names[c].to_pylist() for c in names.column_names}, f)
print("written")
