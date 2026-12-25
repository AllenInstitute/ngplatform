# Download region

![A tilted section of a whole human heart with the box to save outlined over it, and the panel with each voxel size's file and download](../images/plugins/download-region.png)

*The LADAF-2021-17 heart (Human Organ Atlas, 8.01 µm, OME-Zarr), its
section turned; in a headless browser (software WebGL), 2026-12-24.*

**Kind:** tool · off by default, offered in Layers for an image on a server ·
a panel in the Tools section, **Download region…** in the image's own menu in
Layers, and in the command palette ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/download-region)

Takes a piece of an image too large to download whole. Turn a section until
it shows what you want, open Download region, and save that piece at the
voxel size you need. This browser downloads only the parts of the image the
piece meets, straight from where the image is stored.

## Choose the piece

When the panel opens, a box is put where the section is: as large as the part
of the image the view shows, a tenth as thick, and turned as the section is.
Its middle slice is the section you were looking at.

- **Line up with this view** puts it there again after you move. With several
  sections on screen there is a button for each (*Top left*, *Top right*).
- **Edit in views**, or a click on the box's outline, gives it handles: drag
  it to move it, its ring to turn it, its corners to size it.
- **Across**, **Down** and **Thick** are its size in mm. **One slice** saves
  the middle slice alone.
- **Straighten** turns it the least that sets it along the image's own axes.
  Its angles are under **Angles**.

**Use a box…** takes a copy of a box drawn before, in **Annotations** or in
another tool, turned or not. The box you set here is in the other tools'
lists too.

## Choose the voxel size

Each row is a resolution the image is stored at, with the size of the file and
of the download. The one nearest what the screen shows is chosen first, or the
finest after it that is not too large.

An image is stored in blocks, and each block the box meets is read whole, so a
thin or tilted piece can take a much larger download than its file. The panel
says so when it does.

| Limit | |
|---|---|
| Download | 2 GB a save |
| File in Chrome and Edge | 4 GB, written as it downloads |
| File in Firefox and Safari | 1 GB, made in memory first |

Past a limit, the panel says which one and offers the finest voxel size that
fits.

## Values

- **Tilted (values recalculated)**: cubic voxels along the box, each worked
  out from the image's nearest eight (trilinear), which smooths slightly.
- **Upright, original voxels**: the box is set along the image's axes and the
  stored values are copied. Nothing is recalculated.

What lies outside the image is saved as 0, and the panel says how much of the
box that is.

## The file

- **NIfTI** (`.nii`) says where the piece lies, so it opens in its place
  beside the whole image.
- **TIFF stack** (`.tif`) opens in Fiji with its voxel size, and **OME-TIFF**
  (`.ome.tif`) in QuPath, napari and others. A TIFF cannot say where the
  piece lies: that is in the record beside it.

Each keeps the image's number type. Columns run across the section, rows down
it and slices into the screen, so nothing is mirrored.

A file ending `.record.json` is saved beside it: the image's address, its DOI
and licence when the image states them, the voxel size, the box and how the
values were made.

If the server refuses some pieces of the image, they are saved as 0, and the
app, the file's description and the record all say it is incomplete. If the
connection is lost, or you press **Cancel**, no file is left.

## What it does not do yet

- Label images, images with several channels, and time series.
- Several images in one save.
- A piece larger than one file.

## Notes from users

*Add your tips, workflows and problems here (edit this page on GitHub).*
