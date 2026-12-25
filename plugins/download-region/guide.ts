/** The Download region plugin's user guide, in Markdown: read when "About" is opened, so apart from the manifest, which loads with the page. */
export const GUIDE = `For taking a piece of an image too large to download whole: turn a section until it shows what you want, and save that piece at the voxel size you need. Only the parts of the image the piece meets are downloaded, by this browser, straight from where the image is stored.

## Choose the piece
Open **Download region**, or an image's own menu in Layers. A box is put where the section is: as large as what the view shows, a tenth as thick, turned as the section is. Its middle slice is the section you were looking at.

- With several sections on screen, a button for each lines the box up with that one.
- **Edit in views** (or a click on the box's outline) gives it handles: drag it to move it, its ring to turn it, its corners to size it. Or type its size in mm. **One slice** saves the section alone.
- **Straighten** turns it the least that sets it along the image's own axes. The angles are under **Angles**.

## Choose the voxel size
Each row is a resolution the image is stored at, with the size of the file and of the download. The one nearest what the screen shows is chosen first. A thin or tilted piece can take a much larger download than its file: an image is stored in blocks, and every block the piece meets is read whole. One save downloads at most 2 GB; for more, choose a larger voxel size or a smaller box.

## Values
- **Tilted (values recalculated)**: the voxels lie along the box, cubic, each worked out from the image's nearest eight. Use it to look at, measure and make figures.
- **Upright, original voxels**: the box is set along the image's axes and its stored values are copied, nothing recalculated.

## The file
NIfTI (\`.nii\`), a TIFF stack (\`.tif\`, for Fiji) or OME-TIFF (\`.ome.tif\`, for QuPath, napari and others). Each holds the image's own number type and the voxel size; the NIfTI also says where the piece lies, so it opens in its place beside the whole image. Columns run across the section, rows down it, and slices into the screen: not mirrored. What lies outside the image is 0, and the panel says how much of the box that is.

A small file beside it, \`.record.json\`, says where the piece came from: the image's address, DOI and licence, the voxel size and the box. If the server refused some pieces of the image, the app says so, and so do the file and its record.

Chrome and Edge write to the file as it downloads. Firefox and Safari make it in memory first, up to 1 GB.`;
