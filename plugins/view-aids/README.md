# View aids

![The 3-D view of the SRB 2026a template: the orientation cube, point labels at the sides, bookmarks along the bottom edge](../../docs/images/plugins/view-aids.png)

A tool plugin, on by default, that adds aids to Neuroglancer's 3-D view in
every scene, after Siemens' Cinematic Anatomy (see
`docs/dev/cinematic-roadmap.md`, Phase 2): a cube that turns the view,
labels with leader lines for described point annotations, one switch for a
clean view, and views kept as a strip of pictures that plays as a tour.

It is a plugin rather than part of the shell because everything it needs is
in the plugin API (the 3-D panel's projection, `onRendered`, state patches,
`viewToggle`, `overlay`, `screenshotOverlay`, its own state slice for the
link and undo), so it can be switched off like any other, and other
plugins' views (Anatomical rendering's) get the same aids. The one addition
to the API it brought is `viewer.thumbnail`, a small picture of the 3-D
view for bookmarks.

User guide: [docs/plugins/view-aids.md](../../docs/plugins/view-aids.md)
(and the manifest's `guide`, behind **About** in the Plugins panel).

## Files

| File | What it does |
|---|---|
| `manifest.ts` | Id, commands, state key, the user guide. |
| `plugin.ts` | Places the aids each frame; the three switches; Hide graphics; keeping, going to and picturing bookmarks; commands. |
| `geometry.ts` | Pure: quaternions (slerp, easing), the data's axes and their letters, looking from a face, edge or corner upright, quarter turns and the cube's drag, the standard views and the nearest, picking on the cube, the cube's faces and zones. |
| `placement.ts` | Pure: labels to the sides, ordered by angle, spaced by a least-squares fit in order (pool adjacent violators), leaders uncrossed. |
| `cube.ts` | The cube drawn on a 2-D canvas, in two sizes: drag, hover and click; the quarter turns and Straighten round it, shown while the pointer or keyboard is there. |
| `labels.ts` | Described point annotations in global coordinates (through each layer's transform), laid out and drawn on a canvas, and painted into screenshots. |
| `camera.ts` | A bookmark's camera, read from the state and written to it; whether the views stand at one; eased moves (instant with reduced motion), stopped by the user's input. |
| `state.ts` | The saved state: switches, what Hide graphics turned off, bookmarks and their order, the layers one brings back. |
| `strip.ts` | The bookmarks' bar and cards: reordering by drag, renaming in place, the card's menu. |
| `tour.ts` | Playing the bookmarks in order: rest, pause, go on from there. Pure but for its timer. |
| `style.ts` | Styles. |

## Notes

- Points behind tissue are not greyed: that needs the 3-D view's depth read
  back from the GPU, not available cheaply to a plugin.
- Only annotations kept in the state are labelled (local annotation layers).
- The bar stays put and the cards grow above it, so Keep this view is always
  in one place. They keep `RIGHT_3D` / `RIGHT_2D` px clear at the view's
  right, for the View menu and the Scale navigator's map. With no 3-D view
  they lie over the last section, above its scale bar, so a tour through
  layouts always has its Pause.
- A bookmark is written at once and its picture when `viewer.thumbnail` has
  it, as part of the same undo step. If the views have moved by then it has
  no picture until it is gone to again.
- A tour is one undo step: its first move is a step, the later ones are quiet
  (`setPosition(…, { quiet: true })` at their start marks them so).
- State fields added since the first version (`folded`, a bookmark's `layers`)
  are optional: the slice is still version 1, and older builds read it.

Tests: `plugins/view-aids/tests` (geometry, placement, state and cameras, the
tour).
