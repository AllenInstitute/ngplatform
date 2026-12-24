/** The Anatomical rendering plugin's user guide, in Markdown: read when "About" is opened, so apart from the manifest, which loads with the page. */
export const GUIDE = `Path-traced ("cinematic") pictures of an OME-Zarr, N5 or Neuroglancer precomputed image, read straight from its store: light is followed through the tissue as it scatters, so surfaces get soft shadows and depth, and translucent tissue glows.

## A picture in three steps
1. In the **Anatomical** panel, **Look** lists the looks, each with its colours: press one. **Cut** and **Light** are small pictures of your own image: press one of each.
2. Turn and zoom the 3-D view as the picture should be. **Render** (at the top, also in the 3-D view's **View** menu) shows the look there at once.
3. **Take a picture**: path-traced at the size and quality set under **Picture**, with about how long is left and Cancel, then saved as a PNG and shown in the panel.

A look's bar is its colourmap, from the lowest value it shows to where the colours stop changing. The small pictures are quick drawings from a small copy of the image, in the look chosen.

## More control
- **Look**: density and exposure; under **Colours and values** the window, the colourmap over the image's histogram, and looks from files.
- **Cut**: whole, facing you, across x, y or z, or a block; drag the handles in the views. Under **More planes and boxes**, as many as you need. To show one organ alone, use **Use as a mask** in Segmentation.
- **Light**: a style, or drag over the ball; the numbers are under **Exact light**.
- **Picture**: also movies (from keyframes, or a turn about the position) and a 3-D copy for the web.
- **Detail**: how much of the image is held and drawn, and Multiscale.

## Where it renders
In this browser, on this computer's graphics card, unless you choose a computer under **Where it renders**: one with an NVIDIA GPU running the runner's **render** service (\`--service render="python -m ngplatform_render.server"\`), this one or another reached over SSH (Settings › Compute). That one holds the image at full detail, and also has region colours and splats. Without a graphics card the view is drawn simply, and a picture can take many minutes.

Rendering is for looking, teaching and figures, not for reading values.`;
