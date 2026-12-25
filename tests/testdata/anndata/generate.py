"""Writes small AnnData files with the real library, and what it reads back:
.h5ad with and without compression, Zarr 2 and 3 (each zipped, to be one
file here), cells without a place in tissue, and the layouts of older
AnnData, written by hand with h5py as it wrote them.

    python generate.py   (needs anndata, h5py)
"""
import json
import os
import shutil
import tempfile
import warnings
import zipfile

import anndata as ad
import h5py
import numpy as np
import pandas as pd
import scipy.sparse as sp

warnings.filterwarnings("ignore")
HERE = os.path.dirname(os.path.abspath(__file__))
rng = np.random.default_rng(2)
n = 60
types = ["B", "T cell", "Zelle β", "nobody"]
obs = pd.DataFrame({
    "cell_type": pd.Categorical.from_codes(rng.integers(-1, 3, n), types),
    "n_counts": rng.integers(0, 900, n),
    "score": np.where(np.arange(n) % 7 == 0, np.nan, rng.uniform(0, 1, n)),
    "doublet": rng.integers(0, 2, n).astype(bool),
    "sample": [f"s{i % 4}" for i in range(n)],
    "maybe": pd.array([None if i % 5 == 0 else i for i in range(n)], dtype="Int64"),
    "maybe_flag": pd.array([None if i % 6 == 0 else bool(i % 2) for i in range(n)], dtype="boolean"),
    "nothing": [np.nan] * n,
}, index=[f"cell-{i}" for i in range(n)])
a = ad.AnnData(sp.random(n, 20, 0.2, format="csr", random_state=1), obs=obs, var=pd.DataFrame(index=[f"g{i}" for i in range(20)]))
a.obsm["X_umap"] = rng.normal(size=(n, 2)).astype("f4")
a.write_h5ad(os.path.join(HERE, "no_place.h5ad"))
a.obsm["spatial"] = rng.uniform(0, 500, (n, 2))


def zipped(folder, name):
    with zipfile.ZipFile(os.path.join(HERE, name), "w", zipfile.ZIP_STORED) as z:
        for d, _, files in sorted(os.walk(folder)):
            for f in sorted(files):
                z.write(os.path.join(d, f), os.path.relpath(os.path.join(d, f), folder))


a.write_h5ad(os.path.join(HERE, "cells.h5ad"))
a.write_h5ad(os.path.join(HERE, "cells_gzip.h5ad"), compression="gzip")
for version in (2, 3):
    ad.settings.zarr_write_format = version
    with tempfile.TemporaryDirectory() as d:
        a.write_zarr(f"{d}/a.zarr")
        zipped(f"{d}/a.zarr", f"cells_zarr{version}.zip")

# AnnData 0.7: categories kept apart from their column, places in 3-D under another name.
with h5py.File(os.path.join(HERE, "cells_0_7.h5ad"), "w") as f:
    o = f.create_group("obs")
    o.attrs.update({"_index": "index", "column-order": np.array(["cell_type", "n_counts"], object), "encoding-type": "dataframe", "encoding-version": "0.1.0"})
    o["index"] = np.array(obs.index, object)
    o["cell_type"] = obs.cell_type.cat.codes.to_numpy()
    o["n_counts"] = obs.n_counts.to_numpy()
    o["__categories/cell_type"] = np.array(types, object)
    o["cell_type"].attrs["categories"] = o["__categories/cell_type"].ref
    f["obsm/X_spatial"] = np.hstack([a.obsm["spatial"], np.arange(n)[:, None]])
# Before 0.7: the data frame as one array of rows, x and y among them.
with h5py.File(os.path.join(HERE, "cells_0_6.h5ad"), "w") as f:
    f["obs"] = np.array(list(zip([s.encode() for s in obs.index], obs.n_counts, a.obsm["spatial"][:, 0], a.obsm["spatial"][:, 1])), [("index", "S8"), ("n_counts", "<i8"), ("x_um", "<f8"), ("y_um", "<f8")])

none = lambda v: None if pd.isna(v) else v
json.dump({
    "spatial": a.obsm["spatial"].tolist(),
    "umap": a.obsm["X_umap"].astype(float).tolist(),
    "index": list(obs.index),
    "obs": {c: [none(v) if not isinstance(v, (np.generic,)) else none(v.item()) for v in obs[c]] for c in obs.columns},
}, open(os.path.join(HERE, "expected.json"), "w"), ensure_ascii=False)
print("written with AnnData", ad.__version__)
