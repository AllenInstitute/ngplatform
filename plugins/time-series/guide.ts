/** The Time series plugin's user guide, in Markdown: read when "About" is opened, so apart from the manifest, which loads with the page. */
export const GUIDE = `The **Time series** panel (in the Activity dock at the bottom: click the dock's line to open it) plots an image's values along time: at the crosshair, under the mouse, at pinned voxels, and as the mean over a region. It also maps the voxels whose curves change alike. Images with a time axis are 4-D NIfTI files (their fourth axis is time, in the header's unit, one step every pixdim[4]) and OME-Zarr images with a \`t\` axis; Neuroglancer shows time as the dimension \`t\`.

## Plotting
- The plot shows the voxel at the crosshair at every time point (the finest level, as stored) and follows it. The voxel under the mouse is drawn beside it as a thin line. With several images, choose the **Image**.
- The vertical line is the time shown in the views; the x axis is in the image's time unit. Click or drag in the plot to show another time; point at it to read every series.
- **% change** plots each series as its change from its own mean, in percent.

## Pinning
- **Pin** keeps the voxel at the crosshair (**Alt+P** over the views: the one under the mouse) as a series of its own, in its own colour, until removed (**×**). Up to eight pins.
- **Region**: a box or ellipsoid drawn in an annotation layer; **Pin mean** keeps the mean, at each time point, of the image's voxels whose centres are inside it.
- Pins are kept in the link.

## Voxels that change alike
- **Show the map** compares every voxel's curve with the one at the crosshair and colours the image by r: 1, they rise and fall together; 0, unrelated; −1, one rises as the other falls. Move the crosshair and the map follows. It can be compared with a pin, a region's mean or stimulus blocks instead.
- **Hide within ±** leaves out weak likeness. The line under it says how many time points and which voxel size were used, and how many voxels were left out because they never change or have no value at some time point.
- **Take off drift** removes a straight line from every curve first. Slower waves of other shapes stay.
- The map measures likeness and is not a statistical test: among many voxels some pass any cut-off by chance, and nothing corrects for that.
- It reads every voxel at every time point, at the finest level whose curves fit in 600 MB; the panel says how much before you press the button.
- **Blocks…**: when a stimulus was on, typed (\`0 20 every 40\`) or pasted as a table (FSL's three columns, BIDS events). They are shaded in the plot, and the map can show the voxels that follow them.

## Playing
- **Play** steps through time at the chosen rate (time points a second), looping when **Loop** is on; the buttons beside it go to the first, previous, next and last time point, and the **Time point** slider to any. **Alt+Shift+P** plays and pauses. Neuroglancer's \`[\` and \`]\` also step through time.
- The readout gives the time shown, in seconds (or the image's unit) and as a time point.

## Surfaces
- A GIFTI surface opened from this computer with a CIFTI time series (\`.dtseries.nii\`) beside it: choose the series in **Image** ("surface: name_t (file)") and press **Show name_t as the overlay**. The play and step buttons change the time point the surface shows.
- Move the mouse onto the surface: the plot shows the nearest vertex's values (within three of the surface's median edge lengths of the mouse, so a coarse mesh has no gaps). **Pin**, **Alt+P**, **% change** and **Save CSV** work as for voxels. A vertex on the medial wall has no values.
- **Parcels**: with a parcellation beside the surface (an \`.annot\` file or \`.label\` files in FreeSurfer's \`label\` folder, or a CIFTI \`.dlabel.nii\`), choose a parcel and **Pin mean**, or press **Its parcel** (**Alt+Shift+M**) with the mouse on the surface for the parcel of the vertex under it. The plot shows the mean over the parcel's vertices at each time point, with a band of ± one standard deviation across them; the CSV has a column for the mean and one for the SD. The legend names the parcel the vertex under the mouse is in.

## Saving
- An image layer the panel cannot read (precomputed, N5, a NIfTI from a URL) is named under **Image** with the reason.
- **Save CSV**: a row per time point (its index and time), a column per plotted series, with the values as read.
- A movie of the time-lapse: the camera icon → **Movie: sweep slices or time…**, a sweep along \`t\`.`;
