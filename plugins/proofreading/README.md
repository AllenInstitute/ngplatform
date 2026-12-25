# Proofreading

![Previewing a split: two places clicked, red and blue, and the side each supervoxel would fall on](../../docs/images/plugins/proofreading.png)

A tool plugin (off by default) that corrects skeletons and segmentations kept
in Zarr Vectors stores, through the service that writes them (`zvtools
proofread serve`, in zarr-vectors-tools). Skeleton editing is after CATMAID,
merging and splitting after CAVE and its PyChunkedGraph.

User guide: [docs/plugins/proofreading.md](../../docs/plugins/proofreading.md)
(and the manifest's `guide`, shown in the Plugins panel).

## Files

| File | What it does |
|---|---|
| `manifest.ts` | Id, the panel, the commands and their keys, the context keys that say when they apply, the user guide. |
| `plugin.ts` | Starts the session, the two editors, the overlay and the panel; takes up the project in a link when the app restores it. |
| `client.ts` | The service's web API, through a runner or at an address of its own; tokens, kept in the browser for each address. |
| `session.ts` | The project: its layers in the scene, edits sent one after another, other people's as they come (polled), tasks. |
| `skeleton.ts` | One skeleton as the page holds it, changed as the service's answers say; branches, open ends, the nearest node or link. |
| `skeleton_editor.ts` | Clicks, drags and keys on a skeleton. |
| `tracer.ts`, `trace_worker.ts`, `trace.ts` | The way along a branch and its widths, from the image: a coarse level is read whole, a fine one near the way found; the search and the measuring run in workers. |
| `warnings.ts` | The places listed under Worth a look. |
| `segment_editor.ts` | Merge, split with its preview, and path; the layer then shows the new segments. |
| `release.ts` | A release: reads what its folder says is in it, and what each store is shown as. |
| `overlay.ts` | Nodes, links and picked places, drawn over the views after each frame. |
| `panel.ts` | The panel's cards. |
| `space.ts`, `values.ts` | Global coordinates to nanometres and back; the object under the mouse. |
| `tests/` | `model.test.ts` and `plugin.test.ts` run against a stand-in service (`fixtures.ts`). `service.test.ts` runs against a real one. |

To run `service.test.ts`, serve an example (it undoes what it does):

```bash
zvtools proofread example trial && zvtools proofread serve trial
PROOFREAD_SERVICE=http://127.0.0.1:8767 npx vitest run plugins/proofreading/tests/service.test.ts
```

## How it works

- **The service decides.** The page sends steps (`create`, `move`, `join`, …)
  and changes its copy only from the answer. When it cannot tell what changed
  (a join, a cut, somebody else's edit in between) it reads the skeleton again.
- **Ids.** A segment's id can be larger than a number holds, so object ids are
  text. A node's id is a number and never changes. Positions are nanometres.
- **Tracing.** A step costs more the less its place stands out from what
  surrounds it, compared with the two places clicked. What is much brighter
  than both is dear too, though never as dear as no branch: that keeps the way
  off a brighter neighbour. Each node is then moved to the middle of the branch
  as measured there.
- **Layers.** Segments are a `graphene://` layer, which needs
  `neuroglancer/datasource/graphene:enabled` in `vite.config.ts`. Skeletons are
  a Zarr Vectors layer on the store as the service has it now, read again after
  an edit (`plugins/zarr-vectors/src/reload.ts`). The skeleton being edited is
  drawn by the overlay, so it never waits for that.
- **Surfaces.** *Show surfaces* adds a second layer, on the store of surfaces
  that `zvtools proofread mesh` made, with `#changes=` and the project's address
  (see [Segments that are being edited](../zarr-vectors/README.md#segments-that-are-being-edited)).
  The graphene layer stays the one that is opened: only it can colour 2-D sections by segment.
- **Segments shown.** After an edit every layer of the project that shows a changed
  segment shows the new ones, and one that shows none is left alone.
- **Dividing a supervoxel.** When both groups of a split hold one supervoxel, the
  places sent are those clicked, not the supervoxel's middle, with `divide: true`. The label
  volume then reads differently, so its chunks are read again, here and wherever
  the edit turns up in the log.
- **Through a runner** layers cannot send the runner's token, so they use the
  address `/links/<key>/proofread/…` that the runner gives such a service (see
  [Services](../../runner/README.md#services)).
- **Signing in** happens on the service's own page, in a window
  (`signInWindow`), as for any CAVE server. The service talks to the provider
  and gives this page a token that only it takes. The app's own AWS sign-in is
  never sent to a service: whoever runs one could read private folders with it.
- **What a link keeps**: where the service is and the project's name. Never a
  token.
