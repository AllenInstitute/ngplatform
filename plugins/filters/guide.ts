/** The Filters plugin's user guide, in Markdown: read when "About" is opened, so apart from the manifest, which loads with the page. */
export const GUIDE = `The panel shows a picture of what each filter does to the image at the centre of the views. Press one: the filtered image is drawn over the image, as a layer of its own. Press another to change it, or **As it is** to take it away. The settings under the pictures act on the view as you let go of them.

Nothing is written: [chunkmirage](https://github.com/JaneliaSciComp/chunkmirage)'s browser engine computes each piece of the view as Neuroglancer asks for it, at the level shown. Sizes are in voxels of that level, so zoomed out, where voxels are larger, the same setting covers more of the image. The line under the pictures says the voxel size and level they are at.

## Before and after
The line over each section has the image as it was on its left and filtered on its right: drag it, or move it with the arrow keys. **Hold for before** shows the image as it was in every view while pressed. Neither is kept in the link.

## The pictures
- **Smooth noise**: a Gaussian average. **Remove specks**: a median, which keeps edges.
- **Sharpen**: makes fine detail stronger, and noise with it (an unsharp mask).
- **Find edges**: how fast the image changes, in its units per voxel.
- **Even background**: each voxel less the average of its surroundings, so slow shading goes. The values are no longer the image's: 0 is as bright as around it.
- **Find vessels**: how much each voxel looks like part of a tube brighter (or darker) than around it, 0 to 1 (Frangi's vesselness). Slow; computed in pieces of 64 voxels a side, each scaled by its own strongest response, so values can step where pieces meet and are not for comparing far apart. It has a picture once a filter has been applied.
- **Bright parts**: a mask of the voxels in a range of values, shown as a segmentation. It starts at the value that best splits what is in view in two.
- **Own steps**: the filters above and mean, difference of Gaussians, morphology (open or close a mask) and Python of your own, one after another.

Sigma goes up to 10 voxels (6 for a difference of Gaussians) and a radius to 15, so no step reads more than half a piece around each piece. The first filter of a visit loads Python in the page, which takes some seconds.

## Python of your own
Code with \`apply(block)\`, run on each block (a NumPy array, z, y, x); its \`#halo\` and \`#output\` lines say the context it needs and what it returns.

## On another computer
With a computer paired whose runner has the filter service, **Compute on** has the pieces computed there instead (the values and the link are the same). The panel says when a view is computed in this browser all the same: an image only this browser can read, or a filter that service does not have. Python of your own runs there only if its service was started with \`--allow-code\`.

## Keeping a view
The filtered layer's link carries its steps, so it opens wherever the image can be read. **Add as a new view** keeps the view and changes a copy of it from then on. Select a filtered layer to change that one. To save one as a file, use the Layers panel: the row's ⋯, **Export as…**.

Any 3-D image layer with one channel and one time point can be filtered: a file on this computer, or an OME-Zarr, N5 or precomputed volume at a URL.`;
