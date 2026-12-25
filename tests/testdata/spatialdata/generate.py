"""Writes a small SpatialData set with the real library, and where that
library says each thing lies in the space all parts share ("global"): an
image and its labels (pixels twice as large, turned and moved), cells as
circles and as outlines, transcripts in three files with x and y exchanged, a
table of the cells with scanpy's colours, and a second table on the labels.

    python generate.py   (needs spatialdata)
"""
import json
import os
import shutil
import sys
import tempfile
import warnings
import zipfile

warnings.filterwarnings("ignore")
import anndata as ad
import dask.dataframe as dd
import geopandas as gpd
import numpy as np
import pandas as pd
import spatialdata as sd
from shapely.geometry import MultiPolygon, Point, Polygon
from spatialdata.models import Image2DModel, Labels2DModel, PointsModel, ShapesModel, TableModel
from spatialdata.transformations import Affine, Scale, Sequence, Translation

HERE = os.path.dirname(os.path.abspath(__file__))
rng = np.random.default_rng(4)
n = 40
centre = np.stack([(np.arange(n) % 8) * 24 + 20, (np.arange(n) // 8) * 30 + 18], 1).astype(float)  # x, y in pixels
yy, xx = np.mgrid[0:170, 0:210]
labels = np.zeros((170, 210), np.uint32)
for i, (x, y) in enumerate(centre):
    labels[(xx - x) ** 2 + (yy - y) ** 2 <= 49] = i + 1
image = np.stack([(labels > 0) * 200, (xx % 50 < 2) * 255]).astype(np.uint8)
ids = [f"cell_{i}" for i in range(n)]
xy = ("x", "y")
turned = Affine([[1.6, -1.2, 300], [1.2, 1.6, -40], [0, 0, 1]], input_axes=xy, output_axes=xy)  # twice as large, turned by 37 degrees, moved
moved = Sequence([Scale([4.0, 4.0], axes=xy), Translation([10.0, -6.0], axes=xy)])
exchanged = Affine([[0, 2, 0], [2, 0, 1], [0, 0, 1]], input_axes=xy, output_axes=("y", "x"))


def ring(x, y, r):
    return [(x + r * np.cos(t), y + r * np.sin(t)) for t in np.linspace(0, 2 * np.pi, 9)[:-1]]


circles = ShapesModel.parse(gpd.GeoDataFrame({"radius": np.full(n, 3.5)}, geometry=[Point(*p) for p in centre / 3], index=ids), transformations={"global": moved})
outlines = [Polygon(ring(x, y, 7), [ring(x, y, 3)] if i == 5 else []) for i, (x, y) in enumerate(centre)]
outlines[6] = MultiPolygon([Polygon(ring(0, 0, 2)), Polygon(ring(9, 9, 2))])
shapes = ShapesModel.parse(gpd.GeoDataFrame({"area": np.arange(n) * 1.5}, geometry=outlines, index=ids[::-1]), transformations={"global": turned})
g = rng.integers(0, n, 300)
genes = np.array(["Mbp", "Gad1", "Slc17a7"])
seen = pd.DataFrame({"x": centre[g, 0] + rng.normal(0, 2, 300), "y": centre[g, 1] + rng.normal(0, 2, 300), "gene": pd.Categorical(genes[np.sort(g % 3)]), "cell": np.array(ids)[g]})
points = PointsModel.parse(dd.from_pandas(seen, npartitions=3), coordinates={"x": "x", "y": "y"}, feature_key="gene", transformations={"global": exchanged})
order = rng.permutation(n)[:35]  # five cells the table says nothing of
kinds = np.array(["neuron", "glia"])
cells = ad.AnnData(np.ones((35, 2), "f4"), obs=pd.DataFrame({"cell_type": pd.Categorical(kinds[order % 2]), "count": order * 10, "region": pd.Categorical(["circles"] * 35), "cell_id": np.array(ids)[order]}, index=[f"row{i}" for i in range(35)]), var=pd.DataFrame(index=["a", "b"]))
cells.uns["cell_type_colors"] = ["#1f77b4", "#ff7f0e"]  # of glia, neuron
nuclei = ad.AnnData(np.ones((n, 2), "f4"), obs=pd.DataFrame({"size": np.arange(n), "region": pd.Categorical(["nuclei"] * n), "id": np.arange(1, n + 1)}, index=[f"n{i}" for i in range(n)]), var=pd.DataFrame(index=["a", "b"]))
nuclei.obsm["spatial"] = centre + 0.5
s = sd.SpatialData(
    images={"dapi": Image2DModel.parse(image, dims=("c", "y", "x"), scale_factors=[2], transformations={"global": turned})},
    labels={"nuclei": Labels2DModel.parse(labels, dims=("y", "x"), transformations={"global": turned})},
    shapes={"circles": circles, "outlines": shapes},
    points={"transcripts": points},
    tables={"cells": TableModel.parse(cells, region="circles", region_key="region", instance_key="cell_id"), "nuclei_table": TableModel.parse(nuclei, region="nuclei", region_key="region", instance_key="id")},
)
with tempfile.TemporaryDirectory() as d:
    s.write(f"{d}/set.zarr")
    if len(sys.argv) > 1:
        shutil.copytree(f"{d}/set.zarr", sys.argv[1], dirs_exist_ok=True)
    with zipfile.ZipFile(os.path.join(HERE, "set.zip"), "w", zipfile.ZIP_DEFLATED) as z:
        for folder, _, files in sorted(os.walk(f"{d}/set.zarr")):
            for f in sorted(files):
                z.write(os.path.join(folder, f), os.path.relpath(os.path.join(folder, f), f"{d}/set.zarr"))
at = lambda e: sd.get_centroids(s[e], coordinate_system="global").compute()
moved_points = sd.transform(s["transcripts"], to_coordinate_system="global").compute()
nucleus = at("nuclei")
json.dump({
    "circles": at("circles")[["x", "y"]].to_numpy().tolist(),
    "outlines": sd.transform(s["outlines"], to_coordinate_system="global").geometry.iloc[7].exterior.coords[:-1],
    "points": moved_points[["x", "y"]].to_numpy().tolist(),
    "genes": moved_points["gene"].astype(str).tolist(),
    "nuclei": nucleus.loc[nucleus.index != 0, ["x", "y"]].to_numpy().tolist(),
    "told": {ids[i]: [str(kinds[i % 2]), int(i * 10)] for i in order},
}, open(os.path.join(HERE, "expected.json"), "w"))
print("written with spatialdata", sd.__version__)
