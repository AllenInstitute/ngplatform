"""Small DICOM files of every kind the reader takes, with the values and places they stand for.    python generate.py   (pydicom, imagecodecs)"""
import base64, io, json, os
import imagecodecs as ic, numpy as np
from pydicom.dataset import Dataset, FileDataset, FileMetaDataset
from pydicom.encaps import encapsulate
from pydicom.uid import generate_uid

r = np.random.default_rng(7); Z, Y, X = 5, 12, 10; sets = {}
vol = (np.add.outer(np.add.outer(np.arange(Z) * 90, np.arange(Y) * 31), np.arange(X) * 17) + r.integers(0, 60, (Z, Y, X))).astype(np.uint16)       # under 4096
U = "1.2.840.10008.1.2"


def one(pix, syntax, uid, raw=None, **kw):
    m = FileMetaDataset(); m.TransferSyntaxUID = syntax; m.MediaStorageSOPClassUID = "1.2.840.10008.5.1.4.1.1.4"; m.MediaStorageSOPInstanceUID = generate_uid()
    d = FileDataset("x", {}, file_meta=m, preamble=b"\0" * 128, is_implicit_VR=syntax == U, is_little_endian=syntax != U + ".2"); d.SOPClassUID = m.MediaStorageSOPClassUID; d.SOPInstanceUID = m.MediaStorageSOPInstanceUID; d.SeriesInstanceUID = uid; d.Modality = "MR"; d.SeriesDescription = "made"; d.SeriesNumber = 1
    d.Rows, d.Columns = pix.shape[-2:] if raw is None or pix.ndim < 3 else pix.shape[:2]; d.SamplesPerPixel = 1; d.PhotometricInterpretation = "MONOCHROME2"; d.BitsAllocated = pix.dtype.itemsize * 8; d.BitsStored = 12 if pix.dtype.itemsize == 2 else 8; d.HighBit = d.BitsStored - 1; d.PixelRepresentation = int(pix.dtype.kind == "i")
    d.PixelSpacing = [0.8, 0.5]; d.SliceThickness = 2
    for k, v in kw.items(): setattr(d, k, v)
    d.PixelData = encapsulate([raw]) if raw is not None else pix.tobytes() if syntax != U + ".2" else pix.byteswap().tobytes()
    f = io.BytesIO(); d.save_as(f, enforce_file_format=True); return base64.b64encode(f.getvalue()).decode()


def series(name, ks, syntax=U + ".1", enc=None, data=vol, step=(0, 0.6, 2.0), o=(1, 0, 0, 0, 1, 0), kw={}):
    uid = generate_uid(); files = {}
    for n, k in enumerate(r.permutation(ks)): files[f"f{n}"] = one(data[k], syntax, uid, enc and enc(data[k]), ImagePositionPatient=[round(-20 + k * step[0], 6), round(5 + k * step[1], 6), round(7 + k * step[2], 6)], ImageOrientationPatient=list(o), InstanceNumber=n + 1, **kw)
    sets[name] = dict(files=files)


def rle(a):
    """High bytes, then low ones, each a segment of even length."""
    parts = [b"".join(ic.packbits_encode(row.tobytes()) for row in p) for p in ((a >> 8).astype("u1"), (a & 255).astype("u1"))]
    parts = [p + b"\0" * (len(p) % 2) for p in parts]
    return np.array([2, 64, 64 + len(parts[0])] + [0] * 13, "<u4").tobytes() + b"".join(parts)


full = range(Z)
series("plain", full); series("implicit", full, U); series("big endian", full, U + ".2"); series("deflated", full, U + ".1.99")
series("lossless JPEG", full, U + ".4.70", lambda a: ic.jpeg8_encode(a, lossless=True, predictor=1, bitspersample=12))
series("JPEG-LS", full, U + ".4.80", lambda a: ic.jpegls_encode(a))
series("JPEG 2000", full, U + ".4.90", lambda a: ic.jpeg2k_encode(a, level=0, reversible=True, codecformat="j2k"))
series("RLE", full, U + ".5", rle)
series("one missing", [0, 1, 3, 4]); series("rescaled", full, kw=dict(RescaleSlope="1", RescaleIntercept="-1024", Modality="CT"))
json.dump(dict(volume=vol.ravel().tolist(), size=[X, Y, Z], sets=sets), open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "expected.json"), "w"), separators=(",", ":")); print({k: len(v["files"]) for k, v in sets.items()})
