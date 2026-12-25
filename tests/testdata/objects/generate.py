"""Writes small label images with an image each, and the table the block runner's describe_objects makes of them: the page has to give the same numbers.

    PYTHONPATH=<blockrunner>/src python generate.py        (needs scipy)
"""
import json, os
from types import SimpleNamespace as N

import numpy as np
from scipy import ndimage

from blockrunner import measure

r = np.random.default_rng(11); out = {}


def case(name, lab, vox, img, thickness=6):
    k = lab.ndim; axes = "zyx"[-k:]; whole = [(0, n) for n in lab.shape]
    c = measure._derive(measure.describe_objects(lab, img, thickness=thickness, where=N(axes=axes, box=whole, inside=whole, shape=list(lab.shape), voxel_um=vox)), N(axes=axes, space=k, voxel_um=vox, position_um=None))
    keep = {n: [None if x != x else x for x in np.asarray(v).tolist()] for n, v in c.items() if n not in ("z_um", "y_um", "x_um")}
    out[name] = dict(shape=lab.shape, voxel=vox, thickness=thickness, labels=lab.ravel().tolist(), image=img.ravel().tolist(), whole=img.dtype.kind != "f", table=keep)


blobs = lambda s, w, t: ndimage.label(ndimage.gaussian_filter(r.random(s), w) > t)[0]
lab = blobs((20, 26, 30), 1.4, .505); lab[lab > 0] = np.array([0, *r.choice(5000, lab.max(), replace=False) + 1])[lab[lab > 0]]      # numbers in no order
case("solid", lab, [20.0, 10.0, 12.5], r.integers(-3000, 60000, lab.shape).astype(np.int32))
case("decimal", blobs((16, 20, 24), 1.4, .5), None, r.normal(0.4, 30, (16, 20, 24)).astype(np.float32))
case("flat", blobs((40, 50), 2, .505), [0.5, 0.65], r.integers(0, 255, (40, 50)).astype(np.uint8), 12)
json.dump(out, open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "expected.json"), "w"))
print({k: len(v["table"]["object"]) for k, v in out.items()})
