/** The OME Collections plugin's user guide, in Markdown: read when "About" is opened, so apart from the manifest, which loads with the page. */
export const GUIDE = `A collection keeps images and labels together with where each one lies, as one small file to save, share and open again. It holds names, addresses, spaces and links; the images stay where they are.

## Make one
Open the **Collection** panel in a scene of OME-Zarr images. It lists each with its size and how it lies; untick any to leave out, and press **Make the collection**. It opens in a tab of its own, each image where it was, and looking as it did. The **Add collection +** tab does the same, and opens a collection by address (a \`.json\` file, or a Zarr group that holds one), from a file on this computer, or the example.

## Images
Each has a small picture, its size and voxels, and where it lies. The buttons beside it hide it, go to it, or take it out. What is not right is said under it, with what mends it:
- **Moved in the views since**: you moved the layer (with Registration, say). **Keep** writes that in the collection; **Put back** undoes the move.
- **Not shown: nothing joins it to…**: **Place it as its file says** joins it.
- **Its image could not be read**: **Try again**.

## How they are joined
A drawing of the spaces, the images, and the links between them in words (*moved 11.1 mm, turned 12.0°, scaled 0.95*). Press a link for its numbers, or the matrix itself; press a space for its name and unit. Below are a space and a link to add. With two spaces or more, **Shown in the space** chooses which one the images are placed in.

## Keep it
**Save as a file** downloads the collection as \`.json\`. Until then it is kept in the page's link. Every change can be undone. A collection read from the web is never written back there.

The format is a draft: this reads and writes version 1 of RFC-8 (October 2026). A file written as version 3 (December 2026) is refused, and says so.`;
