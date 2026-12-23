# OME Collections

OME-Zarr collections as RFC-8 of OME-NGFF drafts them ("Collections and
Extensibility"): images and labels, the coordinate systems (called *spaces*
in the panel) they share, and the transforms (*links*) between them. Version 1
of the RFC (October 2026) is read and written; version 3 (18 December 2026)
lays documents out differently, and is recognised and refused by name.

Each collection is a scene of the plugin's kind (`contributes.sceneKinds`)
whose viewer shows its images, each placed by the chain of transforms to the
space chosen. In any other scene the panel lists the scene's OME-Zarr images
as a collection would hold them, with one button to make it. The tab keeps the
document whole in its state once it is made or edited here; read from an
address and unchanged, only the address.

| File | What |
|---|---|
| `manifest.ts` | The Collection panel, the scene kind with its Add collection tab, the `collections.add` command and the state slice (per scene: the collection's address, its document once made or edited here, and the space shown) |
| `plugin.ts` | The class `Collections`: opening, making, editing and saving; a tab's layers and their placing; what is wrong with a member and what mends it. Every read of metadata has a deadline (`READ_TIMEOUT`, 15 s) |
| `panel.ts` | The panel: the images' rows, the drawing, and the editors of a link's and a space's numbers |
| `sheet.ts` | The scene's images with the button that makes a collection of them (in the panel and the sheet), and the Add collection sheet |
| `collection.ts` | The model: reading the tree, building and editing one, transforms as 4 × 4 on x, y, z, chains of them in either direction, chains through a displacement field (pure) |
| `placing.ts` | A placement in mm to and from a layer's Neuroglancer matrix, axes matched by name, axes other than x, y, z left alone (pure) |
| `words.ts` | A transform, a box's size and how one box lies in another, in words (pure) |
| `graph_view.ts` | The drawing's layout, and `nextBox` for the arrow keys (pure) |
| `pictures.ts` | An image's small picture: a middle section, from the coarsest level that still fills it, read once in a worker |
| `examples/srb_gallery.json` | The SRB 2026a template as is, moved and mirrored |
| `tests/` | Each of the above; the class and panel against a fake context and fetch |

Things worth knowing before changing it:

- **Moves in the views.** A layer whose matrix differs from what the document
  asks is reported, not corrected; an edit re-places only the members whose
  wanted placement changed (`place`).
- **One undo step.** Opening adds a scene, then layers, placements and
  contrasts as they are read; `beQuiet` makes these part of the step that
  opened it.
- **Reading again.** Neuroglancer keeps for the visit that a file was not
  there, so *Try again* asks with a `./` more in the address (`askedAnew`);
  `zarrGroupUrl` drops it.
- **Units.** Each system's lengths are read in its own unit, so a link between
  systems of different units is scaled. A unit OME-NGFF does not name is read
  as a millimetre, and the panel says so.

Read: identity, scale, translation, rotation, `mapAxis` (0.6's indices, or
the draft's names), affine, sequences of them, a `bijection` (its forward
side, or its stated inverse walked backwards), displacement fields and
coordinate maps (below). A member whose chain needs any other kind
(`byDimension`, or a transform on axes other than x, y and z) is hidden, and
the panel names the kind.

## Displacement fields

What OME-NGFF 0.6 (RFC-5, the spec's draft of October 2026) says of a
`displacements` transform:

- It is `{"type": "displacements", "path": ..., "input", "output"}`, with
  an optional `interpolation` (`linear` by default; `nearest`,
  `bspline-cubic`) for looking the field up between its samples. `path` is
  "the location of the multiscale group in this (or another) container";
  the spec suggests a `coordinateTransformations` group beside the images.
  Here it is resolved against the document the transform is written in
  (`coll.zarr/zarr.json` + `coordinateTransformations/swirl`).
- The field is an OME-Zarr multiscale image with one axis more than the
  input system: an axis of `"type": "displacement"` (`discrete: true`),
  placed after a time axis and before the spatial axes (`c, z, y, x`), of
  length N (the number of axes). Component i is the displacement along the
  i-th axis of the output system. Its own `coordinateTransformations` (a
  scale, a translation) place its samples in the input system.
- Like every transform it maps points forwards, input to output: a point x
  of the input goes to x + D(x), D looked up (interpolated) at x. It is
  not invertible in closed form; implementations may estimate the inverse.
  To render an image into a fixed space, the transform the spec expects is
  the one from the fixed space to the image (registration tools write that
  one), applied directly.

How the plugin uses it: for the system chosen, a member whose chain of
transforms holds a displacement field (alone, or in a sequence with
affines) is not placed by a layer transform. `chainInto` finds the chain
(affines and up to three fields, `MAX_FIELDS`, either way round);
`fieldWarp` turns it into a layer computed as it is viewed
(`workspace.computed.url` with a `{kind: "field"}` warp, or `{kind:
"fields"}` with a part per field, applied in turn, src/virtual/warp.ts): on the member's own grid,
placed by the chain's affines (the field left out), each voxel taken back
through the chain to the member (the affines undone, then the field) and
the member sampled there. A field walked as written (fixed to member, the
usual case) is applied directly; one walked against its direction (member
to fixed) is inverted by iteration (x ← q − D(x)). The panel draws such
members with a dashed box. The warped layer is float32; it takes the image's
contrast (its omero window, or its integer type's range).

Limits: the field is looked up trilinearly whatever `interpolation` says;
past its edge the edge's displacement holds; the displacement axis must
come before z, y, x (the order the spec now asks for; an earlier draft had
it last), and component values are read in the field's spatial unit. A
chain needing more than three fields is not applied. A `coordinates` map
(the field's values are the places themselves) is applied as written, so
an image is shown through one written from the system to it; one written
the other way would need its inverse, which is not computed (give it as a
`bijection` with its inverse). A
transform walked backwards is read as its inverse (`inverseOf`): a sequence
reversed, each part inverted, and a `bijection`, alone or inside a
sequence, by its stated `inverse`. The warped layer keeps the member's grid, so a
part pushed by the field beyond that grid is cut off.
