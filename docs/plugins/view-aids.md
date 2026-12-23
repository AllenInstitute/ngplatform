# View aids

![The 3-D view of the SRB 2026a template seen from the front: the orientation cube top right, point labels at the sides, three bookmarks along the bottom edge](../images/plugins/view-aids.png)

*The SRB 2026a example with volume rendering on and eight point
annotations, the 3-D panel maximised, in a headless browser (software
WebGL), 2026-11-14.*

(The picture shows the version before December 2026: a smaller cube and strip.)

**Kind:** tool · on by default · in the 3-D view: the cube (top right), the
views you keep (bottom left), the switches **Orientation cube**, **Labels**
and **Graphics** in the **View** menu (bottom right); every action is also in
the command palette · [Source and developer README](https://github.com/AllenInstitute/ngplatform/tree/main/plugins/view-aids)

Aids for finding your way in Neuroglancer's 3-D view and keeping the views
you find, after those of Siemens' Cinematic Anatomy. They work in every
scene, whatever the data.

## The cube

In the 3-D view's top right, turned exactly as the view is and seen in
perspective as the view sees the data.

- **Drag it** to turn the view: its front follows the pointer.
- **Press** a side, an edge or a corner to look at the data from there. The
  view stands upright: superior up (anterior up when seen from above or
  below); for other data, Neuroglancer's own way up.
- **Its sides** are named by the data's when the scene has x, y and z in
  micrometres or more: **R**ight and **L**eft, **A**nterior and
  **P**osterior, **S**uperior and **I**nferior. The axes are *taken* as
  pointing right, anterior and superior (RAS); the data does not say so
  itself, so check a scan stored another way. Other data is named by axis:
  ±x, ±y, ±z.
- **Edges**, thin, are in the axes' colours: red along x, green along y,
  blue along z.
- **With the pointer on it** (always, on a touch screen) buttons show round
  it: 90° left, right, up and down as you see the data, clockwise and
  anticlockwise, and, bottom right, **Straighten**, which turns to the
  nearest of the six standard views. The keyboard's Tab reaches them too.
- On a small 3-D view the cube is smaller; below 200 px across there is none.
- The palette has *3-D view: look from …* for each side.

## Keeping views

- **Keep this view**, at the 3-D view's bottom left (or in the palette),
  keeps the position, the 3-D view's turn, zoom and depth, the sections'
  turn and zoom, and the layout. Its picture follows once what the view shows
  has loaded: of the 3-D view, else of the first section.
- **Press a picture** to go back. The one you are at is outlined.
- **Drag** a picture to put it elsewhere in the order; **double-click** its
  name to rename it.
- The button on a picture, or a right press, has *Rename*, *Replace with this
  view*, *Move left* and *right*, and *Delete*.
- By keyboard: the arrows go along them, Enter goes there, F2 renames, Alt
  with an arrow moves, Delete deletes.
- The arrow at the end of the bar folds the pictures away. On a view with
  little height they are names alone.
- With no 3-D view in the layout, they lie over the last section.

**What a view brings back.** Not which layers are shown, unless you ask for
it: *Bring back the layers shown now, too*, on its menu, notes which layers
are shown and hidden at that moment. A layer added later is left as it is.
Contrast, colours, shaders and chosen segments are never part of a view.

They are kept in the scene: in the link, and undone with undo. Each picture
makes the link about 3 to 5 kB longer.

### Playing them as a tour

**Play** goes through the views in order, resting 2.5 s at each, and ends at
the last. While it plays the button is **Pause**, and a click, a scroll or a
key in the views pauses it too. Play goes on from there; else it
starts from the view you are at, or the first. The tour does not wait for data still loading.
Undo after a tour goes back to where you were before it.

With reduced motion asked for in the system settings, the view jumps
instead of turning or flying.

## Labels

Every point annotation that has a description, in the scene's visible
annotation layers, is named at the left or right side of the 3-D view,
with a thin line to its point.

- A label goes to the side its point is on. Down each side the labels keep
  the order of their points as seen from the far side, so the lines fan out
  and do not cross, and they are spaced so they never overlap.
- When a side is full, the points nearest you keep their labels.
- Labels are drawn into captures and Neuroglancer's screenshots; the cube
  and the views' pictures are not.
- **Labels** in the **View** menu shows or hides them, and with them every
  name drawn beside a shape in the views (the zoom boxes' names, say).
- Only annotations kept in the layer (local annotation layers) are read,
  not precomputed annotation sources. A point hidden behind tissue is not
  greyed.

For labels you place and style yourself, in the 2-D views too, see the
[Annotations](annotations.md) plugin's Labels section.

## Hide graphics

**Graphics** in the **View** menu, off, hides Neuroglancer's axis lines,
the data's bounding box (its default annotations, in the 2-D views too),
the scale bar, these aids and every tool's shapes in the views (Track
filtering's regions, cut planes, landmarks, zoom boxes), for a clean
picture. On again puts back
exactly what was shown before. It is in the link and undone with undo.

## The View menu

The 3-D view's switches (**Orientation cube**, **Labels**, **Graphics**, the
Scale navigator's **Zoom boxes**, any plugin's) are in one **View** menu in
the view's bottom right, before Neuroglancer's **Sections**. In the 3-D-only
layout, where Neuroglancer has no **Sections**, the menu is there alone.

## Notes from users

*Add your tips, workflows and problems here (edit this page on GitHub).*
