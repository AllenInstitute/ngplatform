"""Values blurred by SciPy and random walks by scikit-image, from marks on noisy blobs.    python generate.py"""
import json, os
import numpy as np
from scipy import ndimage
from skimage.segmentation import random_walker

r = np.random.default_rng(3); out = []
for shape in ((10, 14, 16), (1, 24, 30), (6, 7, 40)):
    v = ndimage.gaussian_filter(r.normal(size=shape), [0 if n == 1 else 2 for n in shape]); v = (np.sign(v) + r.normal(size=shape) * 0.4); v = ((v - v.mean()) / v.std()).astype(np.float32)
    v = np.round(v / v.std(), 5).astype(np.float32); marks = np.zeros(shape, np.int32); flat = r.permutation(v.size)
    marks.ravel()[flat[:3]] = 1; marks.ravel()[flat[3:7]] = 2; marks.ravel()[flat[7:40]] = -1
    p = random_walker(v, marks, beta=130, mode="bf", return_full_prob=True)
    out.append(dict(shape=shape, values=[round(float(x), 5) for x in v.ravel()], blurred=np.round(ndimage.gaussian_filter(v, 0.7), 4).ravel().tolist(), marks=marks.ravel().tolist(), chance=np.round(np.where(marks < 0, 0, p[0]), 4).ravel().tolist()))
json.dump(out, open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "expected.json"), "w"), separators=(",", ":"))
print([(c["shape"], sum(c["chance"])) for c in out])
