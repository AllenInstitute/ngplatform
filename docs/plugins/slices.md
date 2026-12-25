# Slabs and curves

**Kind:** tool · **Off by default** (turn it on in the Plugins panel) · the **Slabs and curves** panel, and the **Straightened** tab of the Activity dock ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/slices)

Two ways to see more of a structure in one section: through a thickness, and straightened along a line.

## A thick slab
In the **Slabs and curves** panel choose the image and tick a view. In that view each section then shows, at every place, the **brightest**, **mean** or **darkest** value through the thickness you set, half of it in front of the section and half behind. Brightest follows vessels and other bright threads that run in and out of a thin section; darkest does the same for dark ones; the mean takes noise away.
- Each view ticked is a layer of its own over the image, drawn only in that view, shown in the image's colours. Untick it to take the slab away. Move through the image as usual: the slab moves with you.
- The thickness is a whole, odd number of the image's sections. The slab is along the image's own axis nearest the way the view looks; the panel says when the two are more than a degree apart.
- Zoomed out, the views read a coarser level, whose voxels are averages already, so a small bright thing is less bright than it is at full detail. At the finest level the values are exact.
- The link carries the slab. Opened without this plugin, the layer shows in every view.

## A section straightened along a line
1. Draw a line along the vessel, canal or layer with **Annotations**: a polyline, clicked in any of the views and through as many sections as you like.
2. Open **Straightened** in the Activity dock. The last line drawn is laid out from left to right, with the image across it above and below.
- **Across** is how much of the image either side together. **Turned about the line** looks at it from another side: at 0° the section lies in the plane the line bends in, at 90° square to that.
- Lengths along the picture are lengths along the line, from point to point as it was drawn. Across it, what is inside a sharp bend is drawn more than once and what is outside it thinner.
- Point at the picture to see the distance, the value and the place in the views; click to go there. Move the line's points in the views and the picture follows.
- **Save PNG** has a scale bar. **Save TIFF** has the values themselves and the pixel's size, for measuring in Fiji.

By size, the finest level that gives at most 1.5 million pixels is read; **Read at** takes another.

