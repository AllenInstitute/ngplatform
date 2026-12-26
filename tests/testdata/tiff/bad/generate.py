"""TIFF files with one thing wrong each, and two kinds read since (zstd, 16-bit floats), for tests/tiff_problems.test.ts.

    python generate.py     (tifffile, imagecodecs, numpy)

Every image is 6 pages of 16 x 24 pixels, of the value 100 * page + 10 * (row // 4) + column // 4.
"""
import numpy as np
import tifffile

z, y, x = np.mgrid[0:6, 0:16, 0:24]
image = (100 * z + 10 * (y // 4) + x // 4).astype(np.uint16)
kept = dict(photometric="minisblack", metadata=None, software=False)


def hurt(name, page, tile):
    """Bytes of one tile put out of order."""
    with tifffile.TiffFile(name) as f:
        at, count = f.pages[page].dataoffsets[tile], f.pages[page].databytecounts[tile]
    data = bytearray(open(name, "rb").read())
    data[at + 8 : at + count] = bytes(255 - (7 * i) % 251 for i in range(count - 8))
    open(name, "wb").write(data)


tifffile.imwrite("zstd.tif", image, compression="zstd", **kept)
tifffile.imwrite("half.tif", np.array([[0, 1, -2, 0.5, 2**-24, 65504, np.inf, np.nan]], np.float16).repeat(8, 0), **kept)
for name, how in (("damaged_lzw.tif", "lzw"), ("damaged_deflate.tif", "zlib"), ("damaged_zstd.tif", "zstd")):
    tifffile.imwrite(name, image, tile=(16, 16), compression=how, **kept)
    hurt(name, 2, 1)
tifffile.imwrite("lerc.tif", image[0], compression="lerc", **kept)
tifffile.imwrite("cut.tif", image, imagej=True)
data = open("cut.tif", "rb").read()
open("cut.tif", "wb").write(data[: len(data) // 2])
tifffile.imwrite("cut_page.tif", image, tile=(16, 16), compression="zlib", **kept)
with tifffile.TiffFile("cut_page.tif") as f:
    end = f.pages[4].dataoffsets[1] + 5
data = open("cut_page.tif", "rb").read()
open("cut_page.tif", "wb").write(data[:end])
tifffile.imwrite("count.ome.tif", image, ome=True, photometric="minisblack", metadata={"axes": "ZYX"})
data = open("count.ome.tif", "rb").read()
assert b'SizeZ="6"' in data
open("count.ome.tif", "wb").write(data.replace(b'SizeZ="6"', b'SizeZ="9"'))
with tifffile.TiffWriter("sizes.tif") as f:
    for page in (image[0], image[1, :8], image[2]):
        f.write(page, **kept)
