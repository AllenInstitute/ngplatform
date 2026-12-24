"""Generates `draco_fragments.json.gz` in this directory.

Run with a Python that has zarr-vectors with `write_mesh_pieces`, zarr-vectors-tools and DracoPy:

    python testdata/generate_draco.py

Spheres that cross chunk faces, their surfaces cut at the faces and stored a
Draco block for each piece, at two levels.  The file holds the store (its
files by path, base64) and each object's surface as zarr-vectors-py reads it.
"""

import base64
import gzip
import json
import os
import tempfile

import numpy as np
from zarr_vectors.building import write_mesh_pieces
from zarr_vectors.types.meshes import read_mesh

from zarr_vectors_tools.proofread.surface import cut_up

HERE = os.path.dirname(os.path.abspath(__file__))
SIZE = 16.0
IDS = [7, 11, 30]
CENTRES = [(16.0, 15.0, 16.5), (30.0, 17.0, 9.0), (8.0, 8.0, 8.0)]


def sphere(centre, radius, n):
    """The faces of a cube in squares, pushed out onto a sphere."""
    ticks = np.linspace(-1, 1, n + 1)
    tris = []
    for axis in range(3):
        for side in (-1, 1):
            for i in range(n):
                for j in range(n):
                    quad = []
                    for a, b in ((i, j), (i + 1, j), (i + 1, j + 1), (i, j + 1)):
                        p = np.zeros(3)
                        p[axis], p[(axis + 1) % 3], p[(axis + 2) % 3] = side, ticks[a], ticks[b]
                        quad.append(np.asarray(centre) + radius * p / np.linalg.norm(p))
                    quad = quad if side > 0 else quad[::-1]
                    tris += [[quad[k] for k in t] for t in ((0, 1, 2), (0, 2, 3))]
    v, f = np.unique(np.asarray(tris).reshape(-1, 3).round(6), axis=0, return_inverse=True)
    return v, f.reshape(-1, 3)


with tempfile.TemporaryDirectory() as work:
    store = os.path.join(work, "pieces.zv")
    for level, (size, n) in enumerate(((SIZE, 8), (2 * SIZE, 3))):
        write_mesh_pieces(
            store,
            [(c, k, v, f) for k, centre in enumerate(CENTRES)
             for c, v, f in cut_up(*sphere(centre, 6.0, n), (size,) * 3)],
            chunk_shape=(SIZE,) * 3, bounds=([0.0] * 3, [48.0, 32.0, 32.0]), level=level,
            quantization_bits=12, num_objects=3,
            object_attributes={"segment_id": np.asarray(IDS, "u8")})
    files = {}
    for folder, _dirs, names in os.walk(store):
        for name in names:
            p = os.path.join(folder, name)
            files[os.path.relpath(p, store)] = base64.b64encode(open(p, "rb").read()).decode()
    objects = {}
    for k, segment in enumerate(IDS):
        for level in (0, 1):
            r = read_mesh(store, object_ids=[k], level=level)
            objects.setdefault(str(segment), []).append({
                "triangles": np.asarray(r["vertices"])[np.asarray(r["faces"])]
                .reshape(-1, 9).astype(float).tolist()})
    with gzip.GzipFile(os.path.join(HERE, "draco_fragments.json.gz"), "wb", mtime=0) as out:
        out.write(json.dumps({"files": files, "objects": objects}).encode())
    print(len(files), "files")
