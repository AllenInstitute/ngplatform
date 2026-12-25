"""Writes small masks with the pieces and holes SciPy finds in them (its default: through faces).    python generate.py"""
import json, os
import numpy as np
from scipy import ndimage

r = np.random.default_rng(3); out = []
for shape, w, t in (((20, 70, 75), 0.8, .5), ((9, 20, 20), 0, .35), ((12, 66, 130), 0, .62), ((6, 10, 12), 0, .8)):
    f = r.random(shape); m = (ndimage.gaussian_filter(f, w) if w else f) < t
    c = dict(shape=shape, bits=np.packbits(m.ravel(), bitorder="little").tolist(), views=[])
    for axis in (None, 0, 1, 2):          # the whole, and a section across z, y, x
        i = None if axis is None else shape[axis] // 2; v = m if axis is None else m.take(i, axis)
        lab, n = ndimage.label(v); holes = ndimage.binary_fill_holes(v) & ~v
        c["views"].append(dict(axis=None if axis is None else 2 - axis, index=i, sizes=sorted(np.bincount(lab.ravel())[1:].tolist(), reverse=True), hole_voxels=int(holes.sum()), holes=int(ndimage.label(holes)[1]),
                               hole_at=int((np.flatnonzero(holes) + 1).sum())))
    out.append(c)
json.dump(out, open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "expected.json"), "w"))
print([[(len(v["sizes"]), v["holes"]) for v in c["views"]] for c in out])
