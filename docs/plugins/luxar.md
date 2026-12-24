# Luxar rendering

![The HCP-1065 tractogram drawn Luxar-style over the SRB 2026a template, in a 2-D section and inside a volume-rendered solid](../images/plugins/luxar.png)

**Kind:** tool · **Off by default** (offered when you open a tractogram or Zarr Vectors store; or turn it on in Plugins) · a
**Luxar** panel in the Tools section (under Vectors), and a command ·
[Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/luxar)

Draws a tractogram (or skeletons, a point cloud, a mesh, or an image) as
smooth light over the image, in the manner of the
[Luxar](https://github.com/royerlab/luxar) viewer, for looking or for a
figure. It draws inside Neuroglancer's own sections and 3-D view, so the
rest of the scene is as it was. It reads Zarr Vectors stores and `.trk`,
`.tck`, `.trx` and SWC files in place, level by level as you zoom; nothing is
converted.

## Using it

1. Switch the plugin on, select the layer and open the **Luxar** panel. With
   several layers it could draw, **Layer** chooses; it follows the layer
   selected in the scene.
2. Press a look. The layer is drawn that way at once, in place of
   Neuroglancer's own drawing:
    - **Glow**: light adds up where lines crowd, so dense bundles stand out.
    - **Solid tubes**: shaded tubes, the nearest in front. Shows shape.
    - **See through**: thin and faint, over everything, the sections in the
      3-D view included, so deep bundles show.
3. Set its **Width** and **Brightness**. Width is on the screen, from edge to
   edge, whatever the zoom; with soft edges a line looks about two fifths as
   wide. Each step of brightness doubles the light.

**Draw with Luxar** switched off gives Neuroglancer's drawing back as it was.
Other layers drawn with Luxar are listed under it, each with **Stop**. The
command *Toggle Luxar for the selected layer* does the same from the
keyboard.

In Glow and See through the lines cover the image as much as they are bright,
so they keep their colour over bright tissue and on the white background of
the light theme, and where many overlap the colour is their mean, never
whiter. Links made before this choice existed keep their light *added* to
the image, which cannot show on white; press a look to change them.

## Colour

- **Direction**: x red, y green, z blue, a line between two axes mixing
  their colours. The axes are the scene's, so a layer turned in the scene is
  coloured by where its lines run now. The panel adds left–right,
  front–back and up–down when the store says its coordinates are RAS (or it
  is a `.trk`, `.tck` or `.trx` file) and the layer has not been moved.
- **A value stored with the lines** (FA along a streamline, say): through a
  colour map, shown as a bar with the values at its ends. They are the lowest
  and highest of what has been read until you type others; **Whole range**
  goes back.
- **One colour**, or **each its own colour**.
- **As Neuroglancer colours each segment**: a track-filtering group is drawn
  in its colour.
- **As set in the layer's card** (Colour in its Rendering tab, see
  [Zarr Vectors](zarr-vectors.md)), when it has one: a group colours each
  vertex, groups not chosen hidden; a value goes through the layer's own
  colour map between its low and high, shown as a bar.

## More

- **Thickness** (sections): a section shows what lies within half this
  distance on either side of it, fainter the further away: half as bright
  at a fifth of the thickness. It follows the data's size, a fortieth of it
  (about 4 mm for a human brain's tractogram, tens of micrometres for EM),
  until you set it; **Reset** follows the data again.
- **Detail**: about how many vertices each view reads and draws, in
  millions. The coarsest level shows first; finer ones replace it as you zoom
  in, only for what is in view.
- **How light combines**: the looks' own ways, and two more: light added to
  the image, and dense bundles hiding what is behind them.
- **Even out crowded views** dims lines where many crowd the view, so a whole
  brain does not fill in, and zooming in keeps the brightness.
- **Edges** from soft to hard; **Halo**, a blurred glow around the brightest
  parts.
- **Keep turning** (3-D view): let go of a rotation while moving and it goes
  on, slowing to a stop.

## What it draws

- **Segments**: when the layer shows only some objects (segments chosen in
  its Segments tab or in the link, or another tool's choice, such as a
  track-filtering group), only those are drawn. Up to about 8 million
  vertices of them (four times the Detail; at most 100 000 objects) are
  read whole, by id, at full resolution, so all of them show at any zoom
  and nothing else is read; the status line shows how many have been read. A
  view draws about the Detail of them: zoomed out on a big group, the 3-D
  view draws an even sample of its streamlines, each whole; raise the
  Detail to draw them all. More than
  that are drawn from the level's chunks, as when every object shows. *As
  Neuroglancer colours each segment* gives each object the layer's colour for it.
- **The others, faintly**: with the layer's *Opacity (off)*
  (notSelectedAlpha, in its Display tab) above 0, the objects not chosen
  are drawn too, that much fainter, as Neuroglancer does (not with Solid
  tubes). While Luxar draws the layer the slider springs back to 0
  (Neuroglancer's own drawing is kept off that way), but the value you
  set is what Luxar draws with, what the link keeps, and what the layer
  has again when Luxar is switched off for it.
- **Track filtering's groups**: switch a group's layer on and it is drawn in the
  group's colour, its streamlines read by id from the whole tractogram
  until track filtering has made the group a store of its own, then from
  that store; the drawing by id stays until the group's own store has
  loaded, so the group does not blink out in between. The group's answer
  can change (move a region) and Luxar follows it, reading only the
  streamlines it has not read yet.
- Hiding the layer hides its Luxar drawing too, and the layer's own opacity
  (its Rendering tab, or **Faint** in Track filtering) makes it fainter. A link opened where the
  plugin is off shows the layer drawn by Neuroglancer as usual.
- **Meshes** (surfaces): lit in the 3-D view, as a glowing shell or, with
  Solid, opaque. In Glow the light of
  surfaces behind the nearest one fades with how far behind they are
  (**Depth of glow**, a share of the layer's size; 2 % by default, about 4 mm
  for a cortex), so a folded surface such as FreeSurfer's `lh.white` shows
  as a surface with a glow from its folds rather than a white blob; at 0
  every fold adds up as lines do. In the 2-D views the outline where the
  section cuts them glows.
- **A segmentation's meshes** (an EM segmentation such as MICrONS'): switched
  on, the meshes of the segments the layer shows are drawn, read from its
  precomputed meshes, coarse levels first. At most 2,000 segments: with
  more shown, the panel says so under the layer (*Showing 2,000 of 14,203
  segments*). Choosing one more segment reads only that segment's mesh
  files. Segments with no mesh, or whose mesh could not be read, are left
  out, and a quiet note under the layer says how many (*3 of 40 segments
  had no mesh*), once.
- **Signed-in and CAVE segmentations**: the meshes are read with the
  layer's own sign-in (Google, middleauth as CAVE uses, or ngauth), and a
  CAVE (`graphene://`) segmentation's meshes are read from its meshing
  server. If the server refuses, the panel says *Sign in to read this
  layer's meshes* with **Sign in…**, which opens Settings › Sign-in; the
  layer is drawn once you have signed in.
- **Many layers**: the layers share one GPU budget and one 2-D drawing
  context. A hidden layer gives its GPU memory up to the ones you look at;
  if the shown ones need more than there is, the panel says *GPU memory is
  full* and part of the layer is not drawn: lower its **Detail**, or switch
  another layer off.

Not yet: fitted Gaussian splats (Luxar's GPU fit, which makes new files).

## Images as splats

Press **Cloud** or **Glow** with an image layer chosen and it is drawn as Gaussian
splats (soft spots) made from its voxels as they are read, in place of
Neuroglancer's drawing of it: in the 3-D view as an absorbing or glowing cloud, and in the 2-D views as the splats cut by
each section, which look like the image itself. Switch it off and
Neuroglancer draws it again. The link keeps the layer as it was (its opacity
included).

## Notes from users

*Add your tips, workflows and problems here (edit this page on GitHub).*
