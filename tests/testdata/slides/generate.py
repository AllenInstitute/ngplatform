"""Small made slides, and their pixels as libjpeg-turbo (or OpenJPEG) decodes them.

    python generate.py        # needs numpy, tifffile, imagecodecs, Pillow; ffmpeg for half.svs
"""
import hashlib, io, json, struct, subprocess
from pathlib import Path

import imagecodecs, numpy as np, tifffile
from PIL import Image

HERE = Path(__file__).parent
W, H = 300, 200


def picture(w, h, seed=1):
    y, x = np.mgrid[:h, :w]
    rng = np.random.default_rng(seed)
    p = np.stack([128 + 100 * np.sin(x / 17 + y / 31), 128 + 90 * np.cos(y / 13), 255 * x / w], -1) + rng.normal(0, 4, (h, w, 3))
    return np.clip(p, 0, 255).astype("u1")


def half(p):
    return p[: p.shape[0] // 2 * 2, : p.shape[1] // 2 * 2].reshape(p.shape[0] // 2, 2, p.shape[1] // 2, 2, -1).mean((1, 3)).astype("u1")


full = picture(W, H)
small = half(full)
expected = {}

# An Aperio-like slide: JPEG tiles with half-size chroma, a second level, a thumbnail in strips and a label.
with tifffile.TiffWriter(HERE / "aperio.svs") as t:
    opt = dict(photometric="rgb", compression="jpeg", compressionargs={"level": 80, "outcolorspace": "ycbcr"}, metadata=None, software=None)
    t.write(full, tile=(64, 64), description=f"Aperio Image Library\n{W}x{H} |AppMag = 20|MPP = 0.4990", subsampling=(2, 2), **opt)
    t.write(small, tile=(64, 64), subsampling=(2, 2), **opt)
    t.write(half(small), rowsperstrip=16, subfiletype=1, **opt)
with tifffile.TiffFile(HERE / "aperio.svs") as t:
    expected["aperio.svs"] = [t.pages[0].asarray(), t.pages[1].asarray()]


# A Hamamatsu slide: each level one JPEG with restart markers, whose places the file lists.
def jpeg(p, restart):
    out = io.BytesIO()
    Image.fromarray(p).save(out, "JPEG", quality=85, subsampling=2, restart_marker_blocks=restart)
    b = out.getvalue()
    at = 2
    while b[at + 1] != 0xDA:
        at += 2 + int.from_bytes(b[at + 2 : at + 4], "big")
    scan = at + 2 + int.from_bytes(b[at + 2 : at + 4], "big")
    starts = [scan] + [i + 2 for i in range(scan, len(b) - 1) if b[i] == 0xFF and 0xD0 <= b[i + 1] <= 0xD7]
    return b, starts


def ndpi(path, pages):
    body = bytearray(b"II*\0" + bytes(8))
    link = 4
    for p, lens, depth in pages:
        b, starts = jpeg(p, 4)
        at = len(body)
        body += b + bytes(-len(b) % 4)
        lists = len(body)
        body += struct.pack(f"<{len(starts)}I", *starts)
        zeros = len(body)
        body += bytes(4 * len(starts))
        per = len(body)
        body += struct.pack("<II", 20000 * p.shape[1] // W, 1)
        entries = [(256, 4, 1, p.shape[1]), (257, 4, 1, p.shape[0]), (259, 3, 1, 7), (262, 3, 1, 6), (273, 4, 1, at), (277, 3, 1, 3), (279, 4, 1, len(b)), (282, 5, 1, per), (283, 5, 1, per), (296, 3, 1, 3), (65420, 4, 1, 1), (65421, 11, 1, struct.unpack("<I", struct.pack("<f", lens))[0]), (65424, 9, 1, depth), (65426, 4, len(starts), lists), (65432, 4, len(starts), zeros)]
        struct.pack_into("<Q", body, link, len(body))
        body += struct.pack("<H", len(entries)) + b"".join(struct.pack("<HHII", *e) for e in entries)
        link = len(body)
        body += bytes(8 + 4 * len(entries))
    path.write_bytes(body)
    return [decoded(p) for p, lens, depth in pages if lens > 0 and depth == 0]


def decoded(p):
    """A level's pixels as OpenSlide takes them: each stretch between markers by itself, where they fit the rows."""
    b, starts = jpeg(p, 4)
    if p.shape[1] % 64:
        return np.asarray(Image.open(io.BytesIO(b)))
    out = np.zeros((-(-p.shape[0] // 16) * 16, p.shape[1], 3), "u1")
    head = bytearray(b[: starts[0]])
    sof = head.index(b"\xff\xc0")
    head[sof + 5 : sof + 9] = struct.pack(">HH", 16, 64)
    for i, at in enumerate(starts):
        one = bytes(head) + b[at : starts[i + 1] - 2 if i + 1 < len(starts) else len(b) - 2] + b"\xff\xd9"
        y, x = 16 * (i // (p.shape[1] // 64)), 64 * (i % (p.shape[1] // 64))
        out[y : y + 16, x : x + 64] = np.asarray(Image.open(io.BytesIO(one)))
    return out[: p.shape[0]]


wide = picture(320, 200, 2)
expected["hamamatsu.ndpi"] = ndpi(HERE / "hamamatsu.ndpi", [(wide, 20, 0), (picture(320, 200, 3), 20, 500), (picture(128, 80, 4), -1, 0), (half(wide)[:, :], 10, 0)])

# JPEG 2000 with half-size chroma, as Aperio writes it (33003).
tiles = []
planes = []
big = np.zeros((128, 192, 3), "u1")
big[:] = picture(192, 128, 5)
for ty in range(2):
    for tx in range(3):
        raw = big[ty * 64 : ty * 64 + 64, tx * 64 : tx * 64 + 64].tobytes()
        ff = ["ffmpeg", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "64x64", "-i", "-", "-vf", "scale=out_range=full:out_color_matrix=bt601", "-pix_fmt", "yuv422p", "-c:v", "jpeg2000", "-format", "j2k", "-q:v", "2", "-f", "image2pipe", "-"]
        c = subprocess.run(ff, input=raw, capture_output=True, check=True).stdout
        tiles.append(c)
        v = np.frombuffer(subprocess.run(["ffmpeg", "-v", "error", "-c:v", "jpeg2000", "-f", "image2pipe", "-i", "-", "-f", "rawvideo", "-pix_fmt", "yuv422p", "-"], input=c, capture_output=True, check=True).stdout, "u1")
        y, cb, cr = v[:4096].reshape(64, 64), v[4096:6144].reshape(64, 32).repeat(2, 1), v[6144:].reshape(64, 32).repeat(2, 1)
        planes.append(np.asarray(Image.merge("YCbCr", [Image.fromarray(q) for q in (y, cb, cr)]).convert("RGB")))
with tifffile.TiffWriter(HERE / "half.svs") as t:
    t.write(iter(tiles), shape=big.shape, dtype="u1", tile=(64, 64), photometric="rgb", compression=33003, metadata=None, software=None, description="Aperio Image Library |MPP = 0.25")
expected["half.svs"] = [np.vstack([np.hstack(planes[:3]), np.hstack(planes[3:])])]

# Philips pads each level to whole tiles; a tile left out has no bytes.
with tifffile.TiffWriter(HERE / "philips.tiff") as t:
    pad = np.full((256, 320, 3), 255, "u1")
    pad[:H, :W] = full
    lower = np.full((128, 192, 3), 255, "u1")
    lower[:100, :150] = small
    opt = dict(photometric="rgb", compression="jpeg", compressionargs={"level": 90, "outcolorspace": "ycbcr"}, metadata=None, subsampling=(1, 1), tile=(64, 64))
    t.write(pad, software="Philips DP v1.0", description='<DataObject><Attribute Name="DICOM_PIXEL_SPACING" PMSVR="IDoubleArray">&quot;0.0005&quot; &quot;0.00025&quot;</Attribute></DataObject>', **opt)
    t.write(lower, software=None, **opt)
with tifffile.TiffFile(HERE / "philips.tiff") as t:
    expected["philips.tiff"] = [t.pages[0].asarray(), t.pages[1].asarray()[:128, :160]]

# A stack of grey planes compressed as JPEG, in strips: read as a stack, not a slide.
stack = np.stack([picture(90, 70, s)[..., 0] for s in (6, 7, 8)])
tifffile.imwrite(HERE / "stack_jpeg.tif", stack, compression="jpeg", rowsperstrip=16, photometric="minisblack", metadata=None, software=None)
expected["stack_jpeg.tif"] = [tifffile.imread(HERE / "stack_jpeg.tif")[..., None]]

# JPEG is decoded to the same pixels by all; JPEG 2000 only nearly, so its pixels are kept.
(HERE / "half.raw").write_bytes(imagecodecs.zlib_encode(np.ascontiguousarray(expected.pop("half.svs")[0]).tobytes(), level=9))
(HERE / "expected.json").write_text(json.dumps({k: [hashlib.sha256(np.ascontiguousarray(v).tobytes()).hexdigest() for v in vs] for k, vs in expected.items()}, indent=1) + "\n")
