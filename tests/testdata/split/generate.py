"""Clumps of balls, their seeds by reconstruction (h-maxima) and scikit-image's watershed from them.    python generate.py"""
import json, os
import numpy as np
from scipy import ndimage
from skimage.morphology import reconstruction
from skimage.segmentation import watershed

r = np.random.default_rng(8); out = []
for shape, sp, balls, neck in (((24, 40, 44), (1, 1, 1), 14, 1.0), ((14, 40, 44), (2, 1, 1), 12, 1.5), ((1, 70, 80), (1, 1, 1), 22, 1.0), ((20, 30, 30), (1, 1, 1), 9, 0.25)):
    g = np.stack(np.meshgrid(*[np.arange(n) * s for n, s in zip(shape, sp)], indexing="ij"), -1); m = np.zeros(shape, bool)
    for _ in range(balls): m |= ((g - r.uniform(0, 1, 3) * (np.array(shape) - 1) * sp) ** 2 * (np.array(shape) > 1)).sum(-1) <= r.uniform(4, 8) ** 2
    lab = ndimage.label(m)[0]; m = lab == np.argmax(np.bincount(lab.ravel())[1:]) + 1          # one clump
    pad = m.squeeze(); d2 = np.rint(ndimage.distance_transform_edt(pad, sampling=[s for s, n in zip(sp, shape) if n > 1]) ** 2); depth = np.sqrt(d2).reshape(shape)
    # A middle of its own: what is left above the reconstruction of depth - neck, one seed each, its first deepest voxel.
    rec = reconstruction(np.where(m, depth - neck, -neck).squeeze(), depth.squeeze(), footprint=ndimage.generate_binary_structure(pad.ndim, 1)).reshape(shape)
    top, n = ndimage.label(m & (depth - rec >= neck - 1e-9)); seeds = []
    for i in range(1, n + 1): at = np.flatnonzero(top.ravel() == i); v = depth.ravel()[at]; seeds.append(int(at[np.argmax(v)]))
    seeds = sorted(s for s in seeds); mark = np.zeros(shape, np.int32); mark.ravel()[seeds] = np.arange(1, len(seeds) + 1)
    w = watershed(-depth, mark, mask=m, connectivity=1)
    out.append(dict(shape=shape, spacing=sp, neck=neck, bits=np.packbits(m.ravel(), bitorder="little").tolist(), seeds=seeds, labels=w[m].tolist()))
json.dump(out, open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "expected.json"), "w"), separators=(",", ":"))
print([(len(c["seeds"]), len(c["labels"])) for c in out])
