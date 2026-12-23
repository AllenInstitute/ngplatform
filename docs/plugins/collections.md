# OME Collections

**Kind:** tool · **Off by default** (offered when you open an image inside an OME collection; or turn it on in the Plugins panel) · the
**Add collection +** tab ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/collections)

A collection keeps images and labels together with where each one lies, as
one small file to save, share and open again. The file holds the images'
names and addresses, the spaces they share and the links between them; the
images stay where they are. The format is
[RFC-8](https://ngff.openmicroscopy.org/rfc/8/) of OME-NGFF ("Collections
and Extensibility"), which is still a draft: this plugin reads and writes its
version 1 (October 2026). A file written as version 3 (December 2026) is
laid out differently; it is refused, and the message says so.

## Make one of a scene

Open the **Collection** panel in a scene that has OME-Zarr images. It lists
each image with a small picture, its size, and how it lies (for example
*Moved 11.1 mm, turned 12.0°, scaled 0.95; inside subject*). Untick any to
leave out, change the name if you like, and press **Make the collection**. It
opens in a tab of its own with every image where it was and looking as it did;
the scene stays as it is. Layers that are not OME-Zarr are left out, and named.

## Open one

**Open a collection…** in the panel, or the **Add collection +** tab after the
scenes, opens a sheet:

- **Of this scene's images**: the same list and button as in the panel.
- **Found**: when an image in the workspace sits in a Zarr group that is a
  collection, it is offered here.
- **Open one**: by address (a `.json` file, or a Zarr group whose `zarr.json`
  holds the collection), or a `.json` file on this computer (its images'
  addresses must then be full ones).
- **Example**: the SRB 2026a template three times: as it is, moved, and
  mirrored. It is read from the web.

## Images

Each image has its picture, size, voxels and where it lies, with buttons to
hide it, go to it and take it out. A label image is shown as a segmentation.
**Add an image** takes one of the workspace's, or an address.

What is not as it should be is said under the image, with what mends it:

| It says | You can |
|---|---|
| Moved in the views since: … | **Keep** writes the move in the collection; **Put back** returns the image to where the collection has it. Moves come from Registration, or the layer's own transform. |
| Not shown: nothing joins it to … | **Place it as its file says** joins it to the space shown. |
| Its image could not be read: … | **Try again** asks for it anew. |
| Its layer was taken out of this tab. | **Put it back**. |

## How they are joined

The drawing has a box for each image and each space, and the links between
them in words. Beyond 12 images in a space the rest fold into **+N more**. By
keyboard, Tab reaches the drawing, the arrow keys, Home and End move in it,
and Enter presses.

- **Press a link** for its numbers: how far it moves the image, turns it, and
  its size, about the image's middle. **As a matrix** has the same as twelve
  numbers, to type or paste (rows x, y, z; the last of each in mm).
- **Press a space** for its name and unit, to show the images in it, join it
  to the space shown, or remove it.
- **Shown in the space**, at the top once there are two or more, chooses the
  space the images are placed in. Links are followed either way round, and
  through other spaces.
- **Add a space** and **Add a link** are below the drawing. A link says two
  things are in the same place until you set its numbers, or give the address
  of a displacement field.

## Keep it

**Save as a file** downloads the collection as a `.json` file, and **Copy its
text** copies the same. Until then it is kept in the page's link. Every change
can be undone (Ctrl+Z). A collection read from the web is not written back
there: save it, and put the file where it belongs.

## What it reads

- **Displacement fields**: when the chain from an image to the chosen
  system holds a displacement field (OME-NGFF 0.6's `displacements`: a
  field of shifts stored as a Zarr array, often after an affine from a
  registration), the image is shown resampled through it, computed as you
  view it, and drawn with a dashed box. A field written from the system to the image (as
  registration tools write it) is applied as it is; one written the other
  way is inverted by iteration. A chain may go through up to three fields.
  A coordinate map (`coordinates`) written from the system to the image is
  applied too; one written the other way needs its inverse given (a
  `bijection`). Limits: a field is looked up trilinearly whatever its
  `interpolation` says, past its edge the edge's displacement holds, and the
  warped image is cut to the member's own grid.
- **Transforms read**: identity, scale, translation, rotation, `mapAxis`,
  affine, sequences of them, `bijection`, displacement fields and
  coordinate maps. A member whose chain needs another kind (such as
  `byDimension`) is hidden, and the line under it names the kind.
- An image with channels or time is placed by its x, y and z; its other axes
  are left alone. A label image is not shown through a displacement field,
  which would blend its labels.
- Lengths are read in the unit each space names, so spaces in different units
  can be linked. A unit OME-NGFF does not name is read as a millimetre, and
  the space says so when pressed.
- A collection, or an image's metadata, that does not answer within 15
  seconds is given up, and the panel says so.

The tab keeps its collection and chosen system, like any scene, in the
link. An image's own coordinate systems and transforms (OME-Zarr 0.4 to
0.6) are also shown in the source at the top of its dataset's card, under
the layer's transform.

## Notes from users

*Add your tips, workflows and problems here (edit this page on GitHub).*
