# Anatomical rendering

![S-21-46 (HiP-CT, 100 µm) path-traced on a workstation's GPU and drawn in the 3-D view](../images/plugins/anatomical-rendering.png)

**Kind:** tool · **Off by default** (offered when you open an OME-Zarr or N5 image; or turn it on in the Plugins panel) · a
**Render** switch in the 3-D view's **View** menu, and the **Anatomical** panel in the Tools section ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/anatomical-rendering)

Photorealistic views of an OME-Zarr or N5 image (not precomputed volumes such as EM), path-traced on a GPU and drawn in
Neuroglancer's 3-D view. Light is followed through the tissue as it
scatters, so surfaces get soft shadows and depth and translucent tissue
glows, in the manner of "cinematic rendering". The image is read straight
from its OME-Zarr store; nothing is converted.

## A picture in three steps

1. Open an image, and the **Anatomical** panel in the Tools section.
   **Look** lists the looks, each with its colours: press one. **Cut** and
   **Light** are small pictures of your own image: press one of each.
2. Turn and zoom the 3-D view as the picture should be (with **Render**
   on, it shows the look at once).
3. **Take a picture**, at the top of the panel. It is path-traced at the
   size and quality set under **Picture**, with how far it is, about how
   long is left and **Cancel**; then it is saved as a PNG (clear where
   there is no tissue) and shown in the panel, to save again or copy.
   With Render off, it is switched on first.

A look's bar is its colourmap, from the lowest value it shows to
where the colours stop changing. The look in use shows its colours as you have tuned them.

The small pictures are quick drawings, not path-traced: made in the page
from a small copy of the image (at most 2 million voxels; the panel says
at what voxel size), turned as the 3-D view is and framed on the tissue.
To place the colours as the view will, the level the view reads is read
too when it has at most 16 million voxels, else the nearest one below
that; the colours can then differ a little from the view's.

Without a graphics card (or where the browser may not use it), the view
is drawn simply, with no light followed through the tissue, and a picture
can take many minutes: the panel says so. Try **Quick** first, small.

It renders in one of two places, chosen in the **Where it renders** card:

- **In this browser** (the default): on this computer's own GPU, through
  WebGPU (and WebGL for the object in the 3-D view, so it renders without
  WebGPU too). It holds a coarser level of the image (64 million voxels by
  default; **Detail › Object**) and has no region colours.
- **On a host**: the runner's **render** service, on a computer with an
  NVIDIA GPU (CUDA): this computer, a workstation or a cluster node reached
  over SSH (see [Jobs on this computer](../guide/local-jobs.md)), chosen in
  **Where it renders** with its computer. It holds the image at full detail, and
  renders stills, movies and splats.

## Starting it

Images are OME-Zarr (0.4–0.6) or N5 multiscales (`n5://…`, as the Human
Organ Atlas serves most of its scans; on a host).

1. Where the GPU is, start a runner with the render service, in a Python
   with `numpy`, `zarr` (3), `fsspec`, `aiohttp`, `pillow` and `cupy`:
   ```
   cd ngplatform/runner
   python -m ngplatform_runner --root ~/data \
     --service render="python -m ngplatform_render.server"
   ```
   On another computer, add `--public-url http://localhost:7000` and open the
   tunnel from the computer with the browser:
   `python -m ngplatform_runner tunnel me@workstation` (it prints the pairing
   link). On a cluster, start the runner inside an interactive GPU job and
   tunnel through the login node (`--jump`). An image on that computer's own
   disk is opened from its **Activity** section (**Open a file…**) and
   rendered from the disk. An image a server refuses to give is reported as
   refused, not drawn empty.
2. Pair the app with that runner: its link, or **Settings › Compute**
   (**This computer**, or **Add a computer (SSH)…**; **Pair a computer…** in
   the panel's **Where it renders** card opens it). Addresses and tokens are kept
   there, for every function, not per image.
3. Turn the plugin on and open the **Anatomical** panel in the Tools section. Switch on
   **Render** at the top (also in the 3-D view's **View** menu); the
   line under it shows work under way (the image loading), or the
   error when something has gone wrong, with **Retry**. **Where it renders** picks the **Computer**:
   **Automatic** (Compute's choice, else the first computer with the render
   service ready) or one of the paired computers whose runner has the
   render service.

With more than one image or surface in the scene, a list at the top of the
panel says which are rendered; press a name for its own look and cuts.

The panel's cards: **Look** (the looks with their colours, density, exposure;
**Colours and values** has the window, the colourmap and looks from
files), **Cut** (the usual cuts as pictures; **More planes and boxes**),
**Light** (styles as pictures, a ball to drag the light over; **Exact
light** has the numbers), **Picture** (size and quality; **Exact size and
samples**, **Movie** and **3-D copy for the web (splat)**), **Regions** and
**Objects** (on a computer), **Detail** (how much of the image the GPU
holds, what is rendered now, **Multiscale**) and **Where it renders**.
Each stays open or closed as you leave it.

Before it opens an image, the panel checks its axes. A 2-D image is not
rendered (it says so under **Look**). On a computer, an image with several
channels or time points renders one of each: **Look** then has a
**Channel** choice and a **Time point** slider (numbered from 0, as
Neuroglancer numbers them). Choosing another opens a new session on the
computer, kept with the scene as one undo step. This browser's renderer
takes images with one of each only.

## What you can set

- **Looks** (presets), in groups:
  - **Any scan**: the general ones, over the window guessed from it:
    **Greyscale** (black to white as the values rise, as a CT slice),
    **Greyscale, inverted** (white to black), **Anatomy** (dark red-brown
    through pink to ivory), **Thermal** (black, red, yellow, white: the
    most contrast between near values), **Viridis** (even steps of
    lightness, readable by colour-blind eyes), **Soft tissue and bone**
    (translucent red soft tissue, opaque ivory dense structure) and
    **Glass** (a faint bulk with the denser structure inside showing
    through).
  - **Organs** (HiP-CT): one for each organ (below).
  - By modality, under **Any scan** and **Other**: MR T1, HiP-CT brain, histology (BigBrain), a
    translucent one for any image, and **Regions** (each label in its
    colour); their values are percentiles of the tissue, so one preset
    suits scans of different scaling. On a specimen in a mounting medium
    (a HiP-CT organ in its jar) they are percentiles of the tissue alone,
    the medium left out (as for the organ presets' histograms), and the
    preset is clear outside the tissue: the medium, and from 2.5 windows
    on, the jar's wall. A scan is taken to have a medium when the
    commonest value in a ring just inside its sides, with the values about
    it, fills at least 30% of that ring, and lies at least 5 of its
    half-widths above 0: all twelve HiP-CT organ scans tried (47% to 95%
    of the ring, 8.7 half-widths or more), and none of a masked brain (its
    sides are 0), an MR head (air, at 0 with noise as wide as its value:
    2.5) or BigBrain with its background 0. Without a medium the
    percentiles are as before.
  - **From files**: those loaded with **Load a look from a file…**.

  Pressing a look takes its own colours: a colourmap tuned over the look
  before is let go (undo brings it back). A window or density set by hand
  stays; **Look's own** beside Density goes back to the look's.

  A look, or preset, is a transfer function (colour and opacity from the image's
  values) with material and light.
- **HiP-CT organs** (on a host and in this browser): a preset for each organ in the Human Organ Atlas (brain,
  heart, lung, kidney, liver, spleen, colon, eye, placenta, prostate, testis,
  uterus), its colours measured on photographs of real organs (each preset
  lists them, with their authors and licences). These presets spread their
  colours over a **Window** of the image's values, as a window is set in a
  viewer. HiP-CT organs lie in a mounting medium (ethanol and agar) that can
  fill most of the scan and be denser or less dense than the tissue, so
  percentiles do not suit them. The host guesses the window: from just past
  the medium (seen in a ring inside the scan's sides), on the side of it
  where the tissue is, with the tissue's commonest value at the window's
  middle (in this browser, guessed the same way from the level it holds).
  Change the two values if the guess misses; **Guess** goes back to it. Each organ preset also records its tissue's histogram on the scan it
  was made on (its percentiles), and on another scan its colours are placed
  at the same percentiles of that scan's tissue (histogram matching): HiP-CT
  values are not calibrated and vary between scans, but an organ's
  histogram keeps its shape (a brain's two peaks, grey and white matter).
  The brain presets match each class to its own (below), since brains
  differ in how much of them is grey matter.
  A window set by hand is used as it is. **Hide the jar** renders only a cylinder about the scan's axis, which
  leaves out the jar's wall (as dense as tissue).
  To leave out everything but the organ, mask the image: **Use as a mask** in [Segmentation](segmentation.md).
- **Colourmap** (once the image is open; when rendering in this browser,
  from the level of the image it holds, read over all of the image's
  values as the render computer reads it): the image's histogram (grey
  bars, log counts) with the preset's opacity curve over it, at the
  image's own values; under it a strip of the image's own grey values,
  black at its lowest to white at its highest, which moves with the
  histogram; and under that the colourmap as a bar (its colours, a
  checker where it is clear), which moves with the map. Use it to window
  and threshold what is rendered: points with no opacity leave those
  values out, and the map's colours spread over the values between its
  points. Both are moved and compressed in place:
  - the **colourmap**: drag its bar to move it along the values; drag
    either end of the bar (the white brackets) to compress or stretch
    it, the other end staying where it is;
  - the **histogram**: drag it (anywhere there is no point) to slide it
    under the map; Shift-drag to compress or stretch it about the
    pointer. Its blue triangles, at its percentiles, warp it piecewise
    linearly between them (the image's values are remapped before they
    are coloured).
  Once the editor has been clicked, the wheel compresses the map (over
  its bar) or the histogram (over it) about the pointer, and the arrow
  keys move the map, + and − compress it. Ctrl-wheel zooms the view, and
  a double-click on empty space fits it to the map or to the whole
  histogram in turn; the view otherwise stays as it is while you tune, so
  you see what moves. A control point: drag it left or right to move it
  (the stops between its neighbours follow) and up or down to change its
  opacity; double-click it to choose its colour; Ctrl-click to add a point,
  right-click to remove one. **Shift** and **Compress** do the same to the
  map as sliders. Each drag is one step to undo. The tuning is kept per
  image (with the scene), **Reset** returns to the preset, and **Save as a
  preset file** writes the tuned map (at this image's values) to load
  again.
- **Density** (opacity per mm), **Exposure** and the other settings are
  sliders with their numbers beside them (a budget applies when its slider
  is let go).
- **Each image its own**: the panel shows the image selected in Layers.
  Its **Render on / Render off**, preset, colourmap, density and crops are
  its own. Up to five images switched on are drawn as one volume (an
  overview with its volumes of interest, placed by their transforms);
  where they overlap both are there, their opacities adding, so cutting
  one away leaves the others whole.
- **Light**: a style, the look's own, **Soft** (light from all round, faint shadows),
  **Strong** (one strong key light, deep shadows) or **Studio** (a key
  light under a bright ceiling over a dark floor), or none of them once the key
  light or surroundings are moved. Drag over the ball to move the light (or
  use the arrow keys on it); **From behind** puts it on the far side.
  Under **Exact light**, **Light from**: **Front** (from the
  camera's side) or **Back** (from behind the image as the camera sees it,
  a rim of light), both turning with the camera, **Around** and **Up**
  from it; or **A direction in the scene**, fixed to the image as you turn
  (**Around z** from +x toward +y, **Toward z**). **Fix it in the scene**
  keeps the light where it is now. **Key light** and **Surroundings** set
  their strengths.
- **Light map** (on a host): image-based light from an HDR panorama
  (studio, photo studio, sky; CC0 images from [Poly Haven](https://polyhaven.com),
  reduced to 256 × 128), turned about the view's vertical; or the preset's
  sky colours.
- **Cuts by picture** (Cut): **Whole**; **Facing you**, across the view as
  it is now, through the tissue's middle; **Across x**, **y** or **z**
  through the position, taking away the side toward you; **Block**, a box
  about the tissue's middle. Several can be on; pressing one again
  switches it off. Drag a cut's handles in the views to move it.
  The sections in the 3-D view can cover a cut: **Hide them** switches
  them off there. They are never in the picture.
- **Crops of each image**: the Cut card shows the selected image's own
  boxes and planes, which cut it alone, and those for all layers. **All
  layers** beside one moves it to every image switched on (pressed), or
  back to this image alone.
- **Boxes** (Cut): as many as eight, each with a name, a switch, keeping
  its inside or cutting it out (fractions of the volume along x, y and z,
  sliders; a box for all layers is kept in millimetres and shown as
  fractions of the image selected): what shows is inside any crop that
  keeps and in none that cuts out (in this browser's renderer, the box
  about those that keep).
- **Camera planes** (Cut): **Add a camera plane** cuts across the view as
  it is now, through the tissue's centre, keeping what lies beyond it, and
  selects it so it can be dragged at once. The plane stays where it was
  set as the camera moves; its camera button sets it again from the view
  then. There can be several, each named, on or off, with an offset in mm
  along its own direction, and removed with its bin. **Move to the cursor**
  moves the planes (and axis planes) that are on to the point the cursor
  was last over in the 3-D view. At most six cuts apply to an image at
  once (its own camera and axis planes and all layers' that are on).
- **Axis planes** (Cut): clips through the current position across x, y or z, keeping
  either side, with an offset in mm (a slider or a number). Regions listed under **Kept whole** (Regions)
  stay whole (vessels through a cut brain, say).
- **In the views**: while rendering, the boxes and planes that are on are
  drawn in the 3-D and 2-D views with handles (a box once the image's
  level is held in this browser, and when the image's axes are not turned
  against the view's). Click one to select it: a box's corners and face
  centres resize it, its centre moves it; a plane's centre moves it along
  its normal and its ring turns it (an axis plane only moves). The card
  over the view gives the exact values (a box's ends as fractions of the
  volume, a plane's offset in mm), what it keeps, and removes it. Dragging
  renders live and is one undo step when let go, as the sliders are.
- **Regions** (on a host): **Colour by region** with a co-registered OME-Zarr segmentation (its labels'
  FreeSurfer colours), how much of the region's colour to use, regions
  to hide, and regions kept whole through crops. This browser's renderer has no region colours, so the card is hidden there.
- **Whole volume**: how many voxels of the whole image the host holds (400
  million by default: the finest stored level within it). When a store has
  no level near the budget, a level is made by downsampling a finer one as
  it is read (means for images, majority vote for labels) and kept in a
  cache on the host.
- **Finer detail** (on a host): **Off**, **Box** (the default) or
  **Streamed**. Off draws the whole volume's level only. Streamed reads
  every finer level in small pages where the view's rays reach them (see
  [Streamed detail](#streamed-detail-on-a-render-computer) below). Box:
  when the view
  comes close, the region in view is read at a finer stored level and
  rendered from it, while the rest of the volume stays at the whole
  volume's level, so shadows and light scattered from outside the view
  still come from it. The level is the finest whose region fits **Detail**
  (200 million voxels by default) and is no finer than a
  pixel there. The region is what the view meets, with some depth behind
  the surface and a margin; it is read in the background (the line under
  **Samples per pixel** says so) while the whole volume's level is shown, chunk by chunk through
  a cache in the host's memory (8 GB; `NGP_RENDER_CHUNK_CACHE_GB`), so a
  view moved a little reads only the chunks it had not. Reading starts while
  the camera is still moving (from what the view is coming to, planned at
  its full size), and a large region is read at the next coarser level
  first, so the view sharpens in a second or two and again when the finer
  level comes. When a level comes, the picture shown stays until the new
  one has as many samples (up to 24, or 2 s), then fades into it. A view
  that needs no finer level lets the detail go. Stills use the detail held
  for the view; movies use the whole volume's level.
- **The image in the 3-D view** is an object in the view's space, drawn
  in this browser with every frame's camera: it turns, pans and zooms with
  the view at once, and meshes, tracts and sections go behind and in front
  of it as they should. It is one level of the image (**Object**, below),
  with its light path-traced into it in this browser over a few seconds
  after the light, preset or cuts change (**Detail** says how far: "light
  12 of 47 passes"); until then it is lit more simply. Turning the view
  does not light it again: the light is the object's. When the camera
  rests, the object is path-traced where it is, as the render computer
  does, a sample a pixel at a time ("path-traced, 24 samples"): it sharpens
  into the path tracer's look within a second or two, up to **Samples per
  pixel**, and is drawn quickly again as soon as the camera moves.
- **Object** (Detail; 64 million voxels by default, up to 512): how much
  of the image this browser holds for the object, the finest level within
  it. More is sharper, and takes longer to read and more of this
  computer's GPU memory.
- **Multiscale** (beside Render; off by default): each part of the image
  is drawn at the level the view calls for there. The level held
  (**Object**) stays as the base; finer levels are read in pieces of 32³
  voxels (bricks) where they are needed, and both the object and the
  path-traced picture at rest draw them. The **Resolution** chart shows
  the mix. Under the chart:
  - **Refine what the camera sees** (on by default): rays are cast from
    the camera through the level held, at a quarter of the view's
    resolution and with the look, crop and cuts, to find the tissue they
    meet and how far light gets into it. Only that is refined, and of
    each part only the bricks near the surface are read: what lies behind
    the surface, is cut away or is off screen stays coarse. The rays are
    cast again when the view, the crop or a cut changes. Off, each part is
    refined by its size on screen alone, inside and out.
  - **Max GPU usage (GB)**: the most GPU memory the bricks may take,
    decimals allowed, from 0.1 (the default) to 5.7. Bricks are held in
    layers of 94 MB, at most the whole layers within it (0.25 allows
    two). It is a ceiling, not a reservation: only the layers the view
    needs are made, and when the pool is full, bricks of earlier views are
    let go before the view's own. The level drawn for the whole image
    (**Object**) is held besides. A view also reads at most ten times this
    from the store (chunks read lately count nothing). More gives finer
    detail over more of what is seen, and a longer wait. If the GPU cannot
    make more layers, the pool stays at the size it has (half the size
    asked for when it has none), and the line under it says so.
  - Once a brick is on the GPU, this tab keeps no other copy of it.
    Switching between the WebGL and WebGPU pictures reads the bricks again.
    A brick whose download fails or stalls (no data for 30 seconds; two
    minutes in all) is tried again twice, a little later each time.
  - **Complete, then render once** (off by default): every brick the view
    needs (within Max GPU usage) is read before the light and the path tracer
    start, each part straight at its level; the preview shows them as
    they come. Then the picture is path-traced once to the end. Off, the
    picture starts after a few seconds and starts again every 15 seconds
    as finer bricks come.
  - A line under these says what the view needs at full detail, and what
    is held and read within Max GPU usage.
  - **Composite**: opens the image as Multiscale sees this view, as an
    OME-Zarr layer that any viewer reads, served by this tab. Its levels
    run from the finest down to the level held. Each part is the store's
    own data where the camera's rays saw it; elsewhere it is the coarser
    level scaled up, and nothing is read for it. Values are 0 to 255
    through the image's window. It is made from what the rays saw when
    you press it: press it again after moving the camera. A second layer
    (hidden at first) shows which level each brick truly holds, red the
    finest to blue the level held. **Close** stops serving both. The
    composite is not saved: it goes when the tab closes.
  - **Surface map**: a check of the surface from every side. Two layers:
    the level each part would be drawn at from how deep it lies below the
    tissue's surface (the finest near the surface, a level coarser each
    time the depth doubles), and each region's depth (hidden at first).
    **Hide** removes them. Multiscale itself reads by what the rays see,
    not by this map.
- **Path-traced picture when still** (Detail; off by default): once the
  camera rests, the host's path-traced picture of the view, at the image's
  full detail, comes in over the object, and goes as soon as the camera
  moves. Off, the host renders only stills, movies and splats (lit as the
  object is), and **Finer detail** (which follows the views sent) is not used.
- **Samples per pixel**: when a still view stops refining. Under it, the
  level held and the last frame's samples, size and time a pass.
- **Load a look from a file…** (Look › Colours and values): a preset (or a list) as JSON, in the form of
  `runner/ngplatform_render/presets/*.json`; it is kept with the scene.
- **Take a picture**, on a host: the view now, path-traced there at the
  Picture card's size and twice a movie's samples (**Quick** 32 light
  paths a pixel, **Good** 256, **Fine** 1024), as a job: its progress in the
  panel (with **Cancel**) and in Activity; it downloads when done. Width × height × samples is
  kept within 8192² × 256.
- **Movie** (Picture): **Add keyframe** as you move, set each one's time (**Go to**
  moves the view back to a keyframe, **Replace** puts the view now in its
  place, the arrows move it earlier or later), then **Preview movie…**: a small, quick version (about 384 pixels, 8
  samples, 12 frames a second) plays in a window. From there **Render the
  movie** starts the movie itself as a job, its progress under Movie (with
  **Cancel**) and in Activity; the view stays live while it
  renders (its passes go to the GPU one at a time beside the view's). Every
  frame is path-traced to the sample count and encoded as an MP4 (H.264)
  on the host, and downloads when done. The camera flies through the keyframes
  without stopping at them, turning about the position; the cuts, crops,
  density, exposure and light move along with it. A cut that only some
  keyframes have drifts in from outside the specimen, and out again. The
  camera turns the shorter way round: for more than half a turn, add a
  keyframe between. Two keyframes at one time are a jump. **Motion** says
  whether the movie starts and ends gently, or moves steadily throughout.
  **Layers** says how what cannot be in between (the image, the labels, a
  region of them or the objects switched on or off, or another look)
  changes on the way to the next keyframe: one picture fades into the
  other, eased (the default) or evenly, and those frames take twice as
  long; or it switches halfway, or at the next keyframe.
  **Save plan…** saves the keyframes, these settings and the scene (the
  image, the labels a keyframe shows, the objects) as a movie plan, a JSON
  file another computer renders with no browser:
  `python -m ngplatform_render.movie render plan.json --out movie.mp4`
  (`runner/README.md`, Movie plans). The stores must be readable there: the
  panel says when one is on this computer only. A keyframe of the plan may
  have a blend of its own, the image may be faded (`"volume": {"show":
  false}`), and `--voxels` reads finer than this computer could. **Load
  plan…** takes a plan's keyframes and settings back.
- **Rotation** (Movie): a turn about the position from the view now, about
  the vertical or the horizontal, a full or half turn, by a step in
  degrees; **Preview rotation…** works as the movie's preview.
- **Jobs**: stills, movies and splats are listed in their cards and kept
  in this browser: after a reload the list comes back, those still running
  on the computer are followed again (in Activity too), and finished ones
  can be downloaded while the computer keeps them.
- **3-D copy for the web (splat)** (Picture; for the web, phones and VR): **Make splat**
  path-traces the look now from all round the position (**views**, each
  **size** pixels along its longer side at **samples**; **from** every side,
  this half, or near this side; a quarter of them closer in), then fits
  3-D Gaussians to them (**fit steps**; 0 makes the views only). It shows
  as a job listed there; **View** opens the result in a sheet (drag to
  turn, right or shift drag to move, wheel to come closer) with downloads
  of the `.splat` and `.ply`, and **Open file…** opens one from
  this device. What would differ from view to view is held still: the
  light where it is now (in world space), no lens blur, no smoothing; cuts
  facing the view stay where they are. A splat is fitted to one scene: a
  change to the preset, colours, light or cuts needs a new one. 256 views
  at 1024 pixels and 512 samples take roughly 50 minutes on an RTX A6000
  for a whole brain, and the fit 15 to 30 minutes more.

  The fit needs torch and gsplat in a Python of their own: start the render
  service with `--splat-python PATH` (or set `NGP_SPLAT_PYTHON`); see
  `runner/README.md` for making that Python (gsplat 1.4.0, which builds its
  CUDA kernels with nvcc the first time, in about 4 minutes). Without
  one, the views are still made, and the folder (images, `cameras.json`,
  nerfstudio's `transforms.json`, `points.ply`) can be fitted later with
  `python -m ngplatform_render.splat.fit FOLDER` or another splat trainer.

## Objects

On a render computer, the **Objects** card draws objects with the
image, path traced as exact geometry, from either kind of layer.

**A precomputed segmentation's chosen segments** (the first 64), such
as cells or axons of the MICrONS segmentation:

- **Surfaces**: their meshes. Set from clear (0) to opaque (1).
- **Image within**: the image inside them only, at the finest stored
  level within the voxel budget. There is no box round them: only the
  pages (about 0.5 µm a side) the meshes pass through or enclose are
  read, each voxel kept if it is inside.
- **Inside by**: **the meshes** (by ray parity) or **the labels** (the
  segmentation's own voxels, at its level of the same voxel size). The
  meshes are simplified from the labels, so the labels are exact.
- **Segment colour**: tints the image within each segment.
- **Loading**: a coarse version shows first (within 16 M voxels) while
  the whole budget's is read; choosing other segments opens them again.
- **Look**: the preset is placed on the values inside the objects, not
  the whole image's. **EM: membranes** suits electron microscopy:
  membranes dark and opaque, cytoplasm nearly clear.

**A Zarr Vectors layer** (a tractogram, skeletons, points, a mesh) is
drawn as solid surfaces inside the volume, from the finest level within
the budget:

- **Streamlines, polylines and lines** are tubes, coloured by their
  direction (red x, green y, blue z).
- **Skeletons and graphs** are a tube per edge, using a `radius`
  attribute where the store has one.
- **Points** are spheres.
- **Meshes** are triangles.
- **Everything else** is coloured by object.
- **Coloured as the layer**, when **Colour by** in its card (Rendering tab)
  colours by a group or an attribute: each tube, sphere or triangle in its
  group's colour (the store's, or a palette's), the groups not chosen
  left out; or by the attribute through the layer's colour map between
  its low and high, values outside hidden when the layer hides them.
  Only the attributes the colouring needs are read with the geometry (a
  cell atlas holds hundreds); dragging low and high or choosing groups
  re-colours the render as it is, another attribute opens it again.

**A Zarr Vectors layer alone**, in a scene with no image (points of a
cell atlas, a tractogram, a surface), is rendered by itself: it is the
scene, in an empty volume about it, with the panel's lighting, quality,
crops, stills and movies. The image's own settings (its choice, density,
window, the colourmap editor, the jar, regions) are hidden. A render
computer draws any kind as exact geometry; so does this browser.

**Geometry in this browser, each layer by its own switch.** A Zarr
Vectors layer and a precomputed segmentation with meshes (its chosen
segments, the first 64: cells of the MICrONS segmentation, say) have a
**Render on / Render off** switch, as an image has: select the layer in
Layers. A Zarr Vectors layer alone in a scene starts on; beside an image,
off. Switched on, it is traced as exact geometry with the images switched
on, and Neuroglancer's own drawing of it is hidden meanwhile:

- **Meshes** are triangles, each segment in its colour as the layer
  colours it now.
- **Points** are spheres, a quarter of their mean spacing in radius.
- **Lines** (streamlines, skeletons, SWC) are tubes between their
  vertices: the store's radii where it has a `radius` attribute, else a
  sixth of a segment's length.

Points and lines are coloured as the layer colours them: by group, else by
object. Every group is kept in the geometry, so choosing which show, or
their colours, takes effect at once without reading the layer again;
choosing another attribute to group by reads it again.

**How it is drawn.** The geometry is read at the finest level within its
share of the budget (below), built into a BVH in the background (about a
second for 2 million triangles) and traced with the images:

- each surface is shadowed by the others and cut by its layer's planes,
  so a dendrite is as thin as its mesh;
- once the view is still, it is path-traced with the volumes: surfaces
  shadow each other and the tissue, and light bounces off them;
- a branch thinner than a pixel shows by how much of the pixel it covers.

**A geometry layer's settings** (Look card, the layer selected in
Layers):

| Setting | What it does |
|---|---|
| Size | Points' and lines' radius, times their natural one (0.1–5 ×) |
| Opacity | How much light the surfaces stop. Below 1 they are see-through: up to three blended while the view moves, all of them in the path-traced picture. Lower opacity costs more, as rays go on through |
| Roughness | How broad the highlights are: low is polished, high is matte |
| Specular | The share of light reflected as a highlight rather than in the surface's colour |
| Emission | Light given off in the surface's own colour (the key light is 1) |
| Close cut objects | On (the default): where a cut or crop goes through an object, a flat face in its colour closes it, so it looks solid. Off: the cut leaves it open and its inside shows. Only closed surfaces close properly; one with holes shows the face through them |

A material change redraws at once; only Size builds the geometry again.

**Detail › Geometry** is the budget: the triangles, spheres and tubes
read and traced, 2 million unless set (0.25–8 million), shared equally by
the geometry layers switched on. A segmentation's chosen segments are
read one by one, each at the finest level the layer's share leaves room
for (small cells finer, large ones as fine as fits). More is finer but
takes longer to read and build, and needs about 55 MB of GPU memory a
million.

**Detail by distance.** A mesh is read finer near the camera and coarser
away from it, within its share of the budget: once the camera rests
somewhere new, its chunks are chosen again across the store's levels, and
the chunks it already holds are not read again. This applies to each
segment of a precomputed segmentation and to a Zarr Vectors mesh store
with more than one level. Where a store's levels do not nest, a coarse
chunk is replaced by every finer chunk it overlaps, so a thin sliver along
the boundary can be drawn twice. Points and lines are read at one level,
since mixing levels would change their density, and so their size, across
the view.

**Pictures and movies here.** Take a picture in this browser
path-traces the view at the Picture card's size and twice its samples, the
geometry read at four times its budget meanwhile, and saves a PNG,
transparent where nothing is met. Render movie and Render rotation (Picture ›
Movie) path-trace every frame the same way, at the Picture card's size and
samples, and save an MP4 (H.264, over black). This needs a browser with
WebCodecs, such as Chrome or Edge. There is no preview, since each frame
costs as much as a still. The camera, the cuts, the crops, the
densities, the exposure and the light move through the keyframes as they do
on a render computer; which layers are drawn, and their presets, stay as
they are now. Keyframes of an earlier version move the camera only: Replace
them to keep their cuts. Splats need a render computer.

**Choosing segments.** Each segment's mesh is built on its own, so
choosing another reads and builds only that one, and switching one off
takes it out at once; the others stay as they are. A traced surface is
picked as Neuroglancer's meshes are: under the mouse, the layer shows its
segment, and a double-click selects it. At most four geometry layers
are traced together, and a GPU whose textures are too small for the
geometry says so in the status line.

Cuts and crops apply to geometry as to the volume. Stills and movies
draw it too. With WebGPU, one image with geometry layers gets its
path-traced picture at rest from the WebGPU tracer, surfaces included;
geometry alone, or several images, are path-traced by the object.

## The HiP-CT organ presets

Each organ's tissues were given colours measured on openly licensed
photographs of real organs: 75 photographs from many photographers (4 to 8
an organ) with each tissue marked by boxes, of which 54 are used (not those
with strong casts and nothing neutral, animal fat where human is shown, or
fixed tissue where fresh is shown for a fresh look); photographs with
something neutral in them (a steel table, paper, a white background)
white-balanced on it. Each photograph's own exposure and cast are taken
out by fitting every tissue's colour together with an offset per
photograph (photographs showing two tissues fix the difference between
them, as grey and white matter on one brain slice), and each photograph
counts once. A tissue then has a dark, a middle and a light shade (the
25th, 50th and 75th percentiles of its lightness), spread across its band
of the image's values, and the colour runs smoothly (in Lab) from one
tissue to the next, so the image's own texture shows as shades of the
tissue rather than one flat colour. The organ presets now take only their
hues from the photographs; their lightness follows the tissue's own
histogram, as the brain presets' does (below): a contrast-limited
equalisation of each organ's tissue histogram on its scan (clipped at 4
times its mean height, 2 for the lung, whose tissue is a sparse tail),
from L* 16 at its 0.5th percentile to 92 at its 99.5th, lighter with
density, smoothly. The hue runs by rank through the photographed tissues'
shades, each at the rank of its band's middle (a kidney's sinus fat, then
its parenchyma; a heart's epicardial fat, then myocardium); a photographed
tissue denser than the tissue's 99.5th percentile (valves, the kidney's
capsule, calcification, the lens) colours the dense tail. Each organ's cuts
render with a rank correlation of 0.96 to 0.99 between value and lightness
(0.84 to 0.97 before, and none for the lung) and span 45 to 62 L* over the
tissue's 5th to 95th percentile (30 to 48 before), except the lung, whose
tissue in a plane is mostly thin vessels (35), and the eye, whose wall is
thin against the clear vitreous (43; its cut also keeps only 0.81 of the
map's lightness range, as before). Because lightness now
follows density rather than the photographs, some exteriors are further
from their photographs than before (a kidney's or prostate's surface
darker, a liver's lighter); the cuts carry the contrast. Each colour was
then made into a material colour by
rendering a flat slab of tissue under the renders' light (the photo-studio
map and the key light) and tone curve, and changing the material until the
slab shows the photograph's colour relative to its white. Multiple
scattering darkens and saturates colour, so the material colours are
darker than the photographs'. Each preset lists its photographs (author,
licence, what they show, and caveats) under `reference`, and the colour
measured for each tissue under `measured`.

Few photographs of normal fresh human organs are openly licensed. Animal
organs stand in for the kidney and eye (pig) and the testis (bull). The
brain and uterus are fixed specimens, as HiP-CT organs are. The colon was
measured on colonoscopy views of its lining. The heart, liver and spleen
photographs have warm or pink casts. Tissues no usable photograph shows
were given a colour by hand and are marked "not measured".

| Organ | HiP-CT scan (Human Organ Atlas) | Photographs the colours were measured on | Not measured |
|---|---|---|---|
| brain | LADAF-2021-64 brain | [Human brain frontal (coronal) section.JPG](https://commons.wikimedia.org/wiki/File:Human_brain_frontal_(coronal)_section.JPG) (John A. Beal, PhD, Dept. of Cellular Biology & Anatomy, LSU Health Sciences Center Shreveport, CC BY 2.5, fixed (appearance of a formalin-fixed brain slice; not stated on the file page)) | — |
| heart | LADAF-2021-17 heart | [Пересаженное сердце в грудной клетке реципиента.JPG](https://commons.wikimedia.org/wiki/File:%D0%9F%D0%B5%D1%80%D0%B5%D1%81%D0%B0%D0%B6%D0%B5%D0%BD%D0%BD%D0%BE%D0%B5_%D1%81%D0%B5%D1%80%D0%B4%D1%86%D0%B5_%D0%B2_%D0%B3%D1%80%D1%83%D0%B4%D0%BD%D0%BE%D0%B9_%D0%BA%D0%BB%D0%B5%D1%82%D0%BA%D0%B5_%D1%80%D0%B5%D1%86%D0%B8%D0%BF%D0%B8%D0%B5%D0%BD%D1%82%D0%B0.JPG) (Vasily I. Kaleda, CC BY-SA 3.0, fresh (living, in situ)); [Human heart male adult autopsy.jpg](https://commons.wikimedia.org/wiki/File:Human_heart_male_adult_autopsy.jpg) (Jebulon, CC0 1.0, unknown (autopsy specimen; fixation not stated)) | valves and fibrous tissue |
| lung | LADAF-2020-27 left lung | [Normal lung (3661495238).jpg](https://commons.wikimedia.org/wiki/File:Normal_lung_(3661495238).jpg) (Yale Rosen, CC BY-SA 2.0, formalin-fixed (formalin-perfused, autopsy)); [Lungs filled with air.jpg](https://commons.wikimedia.org/wiki/File:Lungs_filled_with_air.jpg) (Pöllö, CC BY 3.0, fresh) | — |
| kidney | LADAF-2020-27 left kidney | [Pig-kidney.JPG](https://commons.wikimedia.org/wiki/File:Pig-kidney.JPG) (Thor-Rune Hansen, Public domain (PD-self), fresh) | — |
| liver | LADAF-2021-17 liver | [Human Hepar.jpg](https://commons.wikimedia.org/wiki/File:Human_Hepar.jpg) (Suseno, Public domain (PD-self), fresh (autopsy)) | — |
| spleen | LADAF-2020-27 spleen | [Gross pathology of an accessory spleen.jpg](https://commons.wikimedia.org/wiki/File:Gross_pathology_of_an_accessory_spleen.jpg) (Mikael Häggström, M.D., CC0 1.0, partially fixed (fixed grey outer rim, unfixed red-purple centre, per file description)); [Spleen.jpg](https://commons.wikimedia.org/wiki/File:Spleen.jpg) (Hic et nunc, CC BY-SA 3.0, fresh (living, in situ)) | — |
| colon | LADAF-2021-17 colon | [Colonoscopy splenic flexure.jpg](https://commons.wikimedia.org/wiki/File:Colonoscopy_splenic_flexure.jpg) (melvil, CC BY-SA 4.0, fresh (living, colonoscopy)); [Rectum-2016-12.jpg](https://commons.wikimedia.org/wiki/File:Rectum-2016-12.jpg) (melvil, CC BY-SA 4.0, fresh (living, colonoscopy)) | — |
| eye | LADAF-2024-38 right eye | [Eye pig cut open.jpg](https://commons.wikimedia.org/wiki/File:Eye_pig_cut_open.jpg) (Carsten Niehaus, Public domain (PD-self), fresh); [Schweineauge.jpg](https://commons.wikimedia.org/wiki/File:Schweineauge.jpg) (Honge, Public domain (PD-user-de), fresh (2 days after slaughter)) | — |
| placenta | MR-1 placenta | [Human placenta baby side.jpg](https://commons.wikimedia.org/wiki/File:Human_placenta_baby_side.jpg) (Habj, Public domain (PD-self), fresh (minutes after birth)); [Human placenta uterine side.jpg](https://commons.wikimedia.org/wiki/File:Human_placenta_uterine_side.jpg) (Ravedave, Public domain (PD-self), fresh (minutes after birth)) | — |
| prostate | LADAF-2021-17 prostate | [Prostate middle lobe orig.jpg](https://commons.wikimedia.org/wiki/File:Prostate_middle_lobe_orig.jpg) (Steven Fruitsmaak, CC BY-SA 3.0, fresh (surgical specimen)) | glandular tissue, calcification |
| testis | LADAF-2021-17 testis | [Bull testicles Бычий семенник 1.jpg](https://commons.wikimedia.org/wiki/File:Bull_testicles_%D0%91%D1%8B%D1%87%D0%B8%D0%B9_%D1%81%D0%B5%D0%BC%D0%B5%D0%BD%D0%BD%D0%B8%D0%BA_1.jpg) (Jurfeld, CC BY-SA 4.0, fresh) | parenchyma |
| uterus | AUMC-005 uterus | [Uterus in museum.jpg](https://commons.wikimedia.org/wiki/File:Uterus_in_museum.jpg) (Tiia Monto, CC BY-SA 3.0, fixed/preserved museum specimen (method not stated)) | — |

**Grey and white matter.** A brain's tissue is two classes (three in an MR
T1: CSF, grey and white matter), and brains differ in how much of each they
hold. On LADAF-2021-64 grey matter's median is the tissue's 18th percentile
and white matter's the 69th; on S-21-46, where the presets were made, the
two meet near the 62nd. Matched as one histogram, the presets would carry the
62nd percentile to every brain, and most of LADAF's white matter would take
grey matter's colours. So the brain presets name their classes (`classes`,
and for a percentile preset the percentiles they meet at, `split`), each
scan's classes are found from its own tissue (Otsu's thresholds on its
values at the 5th to 95th percentiles, each of the same weight), and each
class of the preset is matched to the same class of the scan, piecewise
between the splits.

A brain's histogram is not two separate peaks but one continuous spread
(grey matter shading into white, deep nuclei, the internal capsule,
cerebellar folia, vessels), so the brain presets' colours follow it rather
than stepping between the classes. Their lightness comes from a
contrast-limited equalisation of the tissue's histogram on the scan each
preset was made on: the histogram clipped at 4 times its mean height, the
excess spread evenly over the values, then cumulated, from L* 16 at the
tissue's 0.5th percentile to 92 at its 99.5th, smoothly. Because each scan's
values are placed by their ranks (within their classes), this equalises
every scan's own histogram. The hue runs smoothly by rank through the
photographed shades (fixed: grey-brown grey matter to cream white matter;
fresh frozen: pinkish grey to pale pink-white; MR T1: warm grey to pale;
histology: stain blue to pale blue-grey). The tails read as their own: the
low end (partial volume, CSF) darker as it fades to clear, the dense end
(vessels, calcification) in the photographs' vessel hue where they show
vessels. Grey and white matter's typical voxels end 29 to 32 ΔE2000 apart,
and the lightness changes within each.

A cut keeps that contrast only if the renderer does not shade it as a
surface: inside tissue the data's gradient is noise and boundaries, and a
face lit by it (or coloured from beside the collision, `surface_inset`)
reads as embossed and flat. On cuts through LADAF-2021-64, S-21-46, the MNI
T1 and BigBrain, the old brain presets rendered with a rank correlation of
0.82 to 0.93 between each point's value and its lightness, and their
lightness range shrank to 0.61 to 0.75 of the map's. The brain presets
therefore shade cuts as the calibration's uniform slab is shaded (`shade_mix`
0.3, 0.15 for MR T1; `gradient_scale` 5) and use an exposure of 3.3 (3.5 for
HiP-CT brain), so a cut seen head on shows white near white. Their cuts now render with a rank
correlation of 0.98 to 0.99, keep 0.85 to 0.91 of the map's lightness range,
and span 45 to 56 L* over the tissue's 5th to 95th percentile. The organ
presets are shaded the same way (the colon, eye and uterus with less surface
shading and more exposure, `shade_mix` 0.05 to 0.15, exposure 3.6 to 4.5).

A surface, unlike a cut, forms on the partial-volume voxels between the
tissue and its medium, which an equalised map colours with its darkest
shades: a brain's exterior rendered nearly black-brown (L* 19 on
LADAF-2021-64, against 68 for the photographed grey matter). Two things
now give a surface its tissue's colour. Below the rank where a preset's
opacity reaches its first plateau (where it counts a value as tissue, and
never above the lowest photographed tissue's band or the 10th percentile),
the colour holds while the opacity fades; and an inset (`surface_inset`, 3
voxels for the brains, 1.5 for the organs, 2 for HiP-CT brain) takes the
colour from beneath a collision that lies in a surface's partial volume
(less than 0.3 of the opacity beneath it), never inside tissue, so cuts
keep their colours. The darkest shades are also desaturated (chroma scaled
down below L* 40). The brains' exteriors render at L* 30 (19 before); they
stay darker than the photographs because grey matter is dark in a map that
spends its lightness on contrast. HiP-CT brain's exterior on
LADAF-2021-64 renders at L* 36 (26 before).

White matter is brighter than grey matter in every scan checked (HiP-CT
LADAF-2021-64 and S-21-46, the MNI ICBM152 T1, BigBrain's stain). The HiP-CT
brain and MR T1 presets use three classes (the lowest: partial volume at
the surface and CSF, kept clear), the BigBrain and HiP-CT organ brains two.
On a brain in its jar's medium the medium's cut takes away the lowest
class (what lies against the medium), and three classes would split grey
matter in two (on LADAF-2021-64, at its 22nd and 56th percentiles), so
there a three-class preset's lowest two classes count as one: the HiP-CT
brain preset on LADAF-2021-64 then shows grey and white matter a ΔE2000
of 31 apart (4 when its percentiles took in the medium).

The brain has two organ presets. **Brain (fixed)** is a formalin-fixed brain, as
HiP-CT's are (tan grey matter, cream white matter). **Brain (fresh frozen)**
shows the same scan as fresh or fresh-frozen tissue looks: pink-tan grey
matter, pink-white white matter and red vessels. It was measured on the
unfixed centres of a part-fixed brain (Häggström, CC0); the cortex takes
the unfixed deep grey matter's colour, and the vessels take blood measured
on the heart photograph. Both brain presets were calibrated on a cut face
(light scattered within the tissue), since their photographs are slices;
the others were calibrated on a surface.

Lungs: at the 0.34 mm of a whole-organ scan the alveoli are finer than a
voxel and the parenchyma has the mounting medium's value, so the lung
preset shows the vessels and airways, with the parenchyma only as a faint
haze.

### Cinematic presets

The photographed presets are accurate, and that makes most organs one
dark red or brown: on the heart the rendered pixels' hue has a spread of
4° on the outside and 8° on a cut. The **Cinematic** presets
(`Cinematic: heart`, one for each organ) colour like an illustration, after
cinematic anatomy renders: contrasting colours where the scan changes, not
the colours of the tissue.

- The histogram is divided into tissue bands by rank (the heart: epicardial
  fat to the 6th percentile, myocardium, then the dense tail from the 99th
  to the 99.7th percentile as valves and fibrous tissue), blended over 3
  percentiles at each border.
- Each band has a dark, a middle and a light colour (the myocardium:
  crimson, orange-red, ivory), and lightness through the band follows the
  equalised histogram (clipped at 4 times its mean), from OKLab L 0.28 to
  0.93. Hue and chroma are interpolated in OKLCh.
- Extinction comes from a mean free path for each tissue (0.04 mm for
  myocardium, 0.25 mm for fat), times the photographed preset's opacity
  ramp, so a fat band can be translucent over the muscle beneath it.
- The colours are calibrated by rendering a cut face of uniform albedo head
  on, so that each target colour is the colour rendered.
- They use the `filmic` tone curve and edge colours (below).

`python -m ngplatform_render.cinematic build` remakes
`presets/cinematic.json`; the palettes are at the top of `cinematic.py`.
With the cinematic heart preset, the hue spread of a cut's pixels is 16° (8°
with the photographed preset), going from ivory and peach to orange-red
fibres. The outside is lighter (L 0.22 to 0.68, from 0.14 to 0.55) but still
one hue.

Two preset fields serve them; any preset may use them:

- `tone`: `aces` (the default) maps each colour channel on its own, which
  turns bright saturated colours pale (a bright red goes to pink);
  `filmic` applies the same curve to the brightest channel and scales the
  others with it, so hue is kept, blending to `aces` near white.
- `edge` on a stop, with `edge_mix` and `edge_scale`: a second colour used
  where the scan changes quickly. A collision's colour moves towards the
  edge colour by `edge_mix × (1 − exp(−edge_scale × g))`, where `g` is the
  change in value over one voxel, in windows. The outside of tissue and
  vessel walls take the edge colour; the inside of a cut (no gradient)
  keeps its colour. Not applied with labels.

## How it works

The renderer follows the published methods of Monte Carlo volume
rendering: free paths sampled by delta tracking against a grid of the
largest extinction in each 8³ brick (empty space is skipped), shadow rays by
ratio tracking (Novák et al. 2018); at each collision either surface
scattering with the gradient as normal or volume scattering with a
Henyey–Greenstein phase function, chosen by the gradient's magnitude (Kroes
et al. 2012); a directional key light and a sky-like environment; a thin-lens
camera; a filmic tone curve. Where a preset asks for it (`surface_inset`, in
voxels), a collision that lies in a surface's partial volume (less than 0.3
of the opacity a voxel or two inwards) takes its colour from there, along
the gradient on the more opaque side, so a surface shows the tissue beneath
it rather than the values between it and the medium around it (which would
otherwise colour a kidney's capsule as fat); a collision inside tissue, as
on a cut, keeps its own colour. Each pass adds one sample per pixel and the
image is their mean, so it refines while the view is still. Frames made
while the camera moves (see below) are half size. For the first 12 samples
after a change the view is denoised, less with each sample and not at all
from 12 on. A render computer with the `pyoidn` package (Intel Open Image
Denoise, installed with the runner's `render` extra on x86-64 Linux and
Windows) does this on its GPU, guided by the colour where each pixel's ray
first scatters and the surface's normal there (30 ms a frame at 1080p);
without it, an edge-avoiding wavelet filter guided by the distance to the
tissue does. **Denoise** switches it off. Past those first samples, and in
stills and movie frames, the image is not denoised unless **Smoothing**
(render computer, 0 to 1, default 0; a view's `denoise_strength`) asks for
it: that share of the denoised image is mixed in, in the view at rest,
stills and movies alike. A denoiser cannot tell a scan's own grain and fine
structure from the path tracer's noise, and takes away some of both; some
images, noisy with little fine structure, look better with a little. On the
LADAF-2021-17 heart, 16 samples fully denoised were nearer a 1,024-sample
render by PSNR (32.7 dB) than 64 plain samples (28.6–29.4 dB), but with fine
specks and texture visibly softened.

Each frame comes with the distance along each pixel's ray to where it meets
tissue, and the page draws it as a surface in space (a vertex a pixel) with
the camera it has now, not as a flat picture. While the camera moves
(dragging, the wheel, or the turn that carries on after a drag) the picture
stays where the tissue is and moves with the view, and nothing new is
rendered; when the camera has been still for 200 ms, the view is rendered
again at full size. Only a camera that goes far from the picture's (turned
more than 20°, twice as near or far, or the position near the picture's
edge) gets quick half-size pictures while it moves, each placed in space
too. A frame is never drawn stuck to the screen in place of one placed in
space. While the camera is away from the picture's, a fold's edge shows a
brief gap rather than a stretched skin.

While the camera moves, frames are made for speed, then the still view is
refined, without the picture jumping:

- **Moving** (half size): tracking through dense tissue steps a voxel at a
  time, summing optical depth, and finds the collision by bisection, so a
  pass costs what the voxels crossed cost, not what the density does (a
  little darker than exact tracking: 2–3% at the presets' densities), with
  as many bounces as a still view (fewer made the moving frames darker, a
  change of colour each time the camera stopped).
- **Still**: the first 32 samples are tracked as the moving frames are, then
  exact delta and ratio tracking adds to them, so the image comes several
  times sooner and goes over smoothly to the exact one.
- When the camera stops (or the look changes), the picture shown stays
  until the still view has 12 samples (or 0.4 s), past the smoothing of the
  first frames; then each new frame of the same camera fades in over the one
  before, in the page, over a quarter of a second.
- A pass is one launch over the whole frame, cut short when a new view comes
  (the blocks not yet started return at once). Passes in bands of rows,
  as before, left the GPU idle at the end of every band and took up to
  three times as long.
- Each brick of 4 voxels that empty space is skipped by is bounded by its
  values and the one voxel around it (not its neighbours' whole bricks), so
  a speck of noise in the mounting medium does not slow every ray through
  it.
- Frames come as a JPEG and a deflated alpha plane (the colour divided by
  the alpha on the GPU); the first frame of each view also carries its
  points (every second pixel's distance, as half floats), so a moving view
  costs one request a frame.
- A session no page is waiting on (a closed tab) stops rendering after 5 s,
  and goes on when one asks. The page closes its session when it closes,
  and when another computer is chosen or **Reconnect** is pressed; one
  nothing has asked about for 3 minutes is closed on the host all the same,
  and the page opens a new one if it is still there.
- The render computer shares one GPU budget between every session and job
  (all its tabs and users). **Where it renders** shows it, with the queue, as
  "GPU: 12.3 of 38 GB in use · 1 job running". When a new session (or a
  larger view) would not fit, the line says "The render computer's GPU is
  busy (needs 900 MB, 300 MB free). Retry, or close another view."; close
  another tab's view or wait for a job, then **Retry**. Nothing is retried
  by itself.
- Stills, movies and splats run one at a time on the render computer. One
  waiting its turn is listed with its place ("Still: waiting, 2 jobs
  ahead"), and at its turn it may wait for GPU memory ("waiting for GPU
  memory (…)"), also in Activity. With 8 waiting already, a new one is
  refused ("Too many jobs waiting on the render computer"); when the
  computer's disk is nearly full it is refused too ("The render computer's
  disk is nearly full (needs 2.0 GB, 900 MB free)"); the line says which,
  with **Retry**. A job too large ever to fit the budget is refused with
  the computer's reason: make it smaller.
- **Splat** shows the computer's warning when its gsplat is not the version
  the fit is written for.
- A session that runs the GPU out of memory stops and lets its memory go;
  the line says so, and **Retry** opens it again (with a smaller **Whole
  volume**, say). A computer that stops answering is asked again less and
  less often for about a minute, then the line says so.
- One request is kept within limits: sides of 8–8192 pixels, up to 4096
  samples, movies at 1–120 frames a second with even sides (H.264), and a
  movie's frames and pixels within what the host allows. Movies need
  `ffmpeg` on the render computer; the panel says so when it has none.

On an RTX A6000, zooming into S-21-46 (HiP-CT, 19.6 µm, its 400-million-voxel
level held whole, finer detail where the view looks) in a 1200 × 800 view:
moving frames about 25–30 ms from the view sent to the frame; still passes
15–50 ms (whole brain to the cut face up close) where they were 15–400 ms;
and the picture shown changes by at most about one grey level in 255 from
one screen refresh to the next while the camera is still (it was 9–17,
from noisy first frames and detail coming in at once).

## Streamed detail on a render computer

With **Finer detail** set to **Streamed**, the render computer holds the
whole volume's level as before and reads the finer levels in pages of 16³
voxels, only where the view's rays reach them. Only the render computer
streams; this browser's own drawing does not.

- **Which level a sample reads.** The finest level whose voxel is at least
  0.7 of the pixel's footprint where the sample is: finer near the camera,
  coarser far away. Each camera path draws its own threshold between 0.7
  and 1.4 of a voxel per footprint, so the change from one level to the next
  is spread over a band of distances rather than showing as a line. Shadow
  rays and light scattered inside the tissue start at the level their
  collision read, and move to a coarser level only once they are 2 of that
  level's voxels away from where they started (a coarser level's version of
  a surface lies a little in front of or behind the finer one's, so rays
  that switched at once shadowed themselves in a regular pattern of
  stripes). Past that, a shadow ray's footprint widens by a quarter of the
  distance travelled, and scattered light starts 4 times wider. Where a page
  is not on the GPU yet, the sample reads the nearest coarser level that
  is, or the whole volume's level.
- **Colour at every level.** A surface takes its colour a little way
  beneath it (the preset's inset), measured in voxels of the whole volume's
  level whichever level the sample reads, so finer levels keep the colours
  the presets were set with. This also applies to **Box**.
- **Stills and movie frames** first find their pages. Passes of 2
  samples a pixel ask for the pages their samples read; the pages are loaded;
  this repeats until a round asks for fewer than 0.2 % new pages, or 24
  rounds (in frames of a million pixels or more, the first rounds take a
  quarter of the pixels each). The pages are then held unchanged while the
  samples are taken. A still that needs more pages than the pool holds, or
  whose search used all 24 rounds still finding new pages while the pool
  had little room left, is drawn in tiles, each found, held and sampled in turn; every pixel takes
  the same random numbers whatever tile it is in. A movie keeps its pages
  between frames, so a turning camera mostly finds them there; its frames
  after the first search for at most 4 rounds. Where a still's or frame's
  samples read a page that was not on the GPU, the page is loaded and only
  those pixels are rendered again (up to 3 times), with the same random
  numbers, so they come out as if the page had been there from the start.
  The still's answer says how many pages were asked for, the tiles, the
  pixels rendered again and how many pages were still wanted at the end.
- **Detail ratio.** A view's `detail_ratio` (0.25 to 4; default 0.7) sets
  how fine a level a sample reads: the finest whose voxel is at least that
  share of the pixel's footprint. At 1 a sample reads no finer than the
  pixel: a level coarser in many places, about 8 times fewer pages there,
  and a little softer. `movie render --detail-ratio 1` sets it for a movie. A still stopped part way keeps what it has, as a PNG
  marked partial: the tiles it finished and the samples of the one it was
  drawing.
- **The live view** asks for pages as it renders. Each time pages arrive,
  the picture starts again with them; the frame shown stays until the new
  one has a few samples. When a view needs more pages than fit, it stops
  asking and reads coarser levels where it lacks pages; the line under
  **Samples per pixel** says so.
- **Pages** (GB; 0 by default: the render computer takes 0.6 of the GPU
  memory its budget has free, from 0.25 to 32 GB) is the GPU memory for
  the pages: about
  11.7 KB a page. Each view, still or movie drawing on them also takes
  about 0.3 KB a page held and one bit for every page of every finer level
  (93 MB for the LADAF-2021-17 heart at 8 µm). The pages are shared by every
  view, still and movie of the same image on that computer, and counted
  once in its GPU budget. A page whose values the preset makes fully
  transparent is never loaded. Chunks read are kept on the computer's disk
  (20 GB by default) and pages in its memory (8 GB), so a second view of
  the same place reads nothing again.
- **Stores.** Pages are read from sharded zarr v3 levels whose chunks are
  whole pages (multiples of 16 voxels). Other stores use the box instead,
  and the line under **Samples per pixel** says why.

Measured on the LADAF-2021-17 heart (8.01 µm, level 4 at 128 µm held
whole), 'Cinematic: heart', 128 samples, on an RTX A6000 shared with other
jobs at full use: the close view of the surface at 960 × 540 read 11,785
pages of levels 2 and 3 (and found 7,200 empty) in 35 s from Cloud Storage
or 12 s from the disk cache. Its samples took 48 s, against 9 s for the
whole volume's level alone in the same process. Streamed samples cost about
4–5 times as much as the whole volume's alone.

At full size (2880 × 3840 or 3840 × 2160) with 6 GB of pages, the four
views of the same heart took 6 to 17 minutes each, of which finding pages
took 3 to 10 minutes. The two views of the outer surface wanted more pages
than 6 GB holds and drew some areas from coarser levels.

## Limits

- The image is placed by its OME-Zarr transforms in Neuroglancer's x, y, z
  (as the volume view does); a layer's own transform in the viewer is not
  applied yet.
- One image (and one segmentation) at a time, and one channel and time
  point of it (chosen in **Look**, on a computer).
- Rendering is for looking, teaching and figures, not for reading values.
- Finer detail comes only from a host: the browser's renderer holds one
  level. Box reads one stored level at a time. Streamed reads several, but
  its samples cost 4–5 times as much. It does not apply Hide the jar (Box is
  used then). Segments drawn with the image within them are drawn as
  before, from their own copy of the image; streaming does not reach them.
  A Zarr Vectors store's geometry is drawn with the streamed volume. Splats
  use the whole volume's level only.
