# Slabs and curves

The brightest, darkest or mean value through a thick slab in the sections,
and a section straightened along a drawn line.

| File | What |
|---|---|
| `slabs.ts` | The scene's slab layers, found by what their sources say (`ComputedPipeline.slab`): one for each direction of view, made, changed and taken away. The computing is the platform's (`src/virtual/slab.ts`, served by `src/virtual/computed.ts`): on the image's own grid and levels, a running extreme or sum along one axis, so its cost does not grow with the thickness. A slab is drawn only in the sections looked at along it (`viewer.showAlong`) |
| `slab_panel.ts` | The Slab panel: nothing is kept but the layers |
| `curve.ts` | The straightened section's geometry: places along a line by length, the plane it bends in, and a frame that does not twist about it (double reflection, Wang and others 2008) |
| `straightening.ts` | The lines drawn, the level read, and the values at every pixel's place, read a stretch at a time through the Annotations plugin's reader |
| `curve_panel.ts`, `picture.ts` | The Straightened panel, and the picture saved with a scale bar |
| `tests/` | The geometry against lines whose answer is known; which image axis each view looks along. `tests/slab.test.ts` (the app's) has the slab's values against the same worked out plainly |
