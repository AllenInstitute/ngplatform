# SDK reference

A plugin reaches the platform only through `@ngplatform/sdk`: the root
module and the modules under it, one file each in
[`src/sdk/`](https://github.com/AllenInstitute/ngplatform/tree/main/src/sdk).
This page lists them and their main exports. How to write a plugin, and
how to put a panel together from these parts, is in the
[plugin guide](https://github.com/AllenInstitute/ngplatform/blob/main/plugins/README.md)
and its section
[Building a panel](https://github.com/AllenInstitute/ngplatform/blob/main/plugins/README.md#building-a-panel).

```ts
import { card, field, slider, type PlatformContext } from "@ngplatform/sdk";
import { csv } from "@ngplatform/sdk/format";
```

## `@ngplatform/sdk`

The types, the manifest check and the parts a panel is built from.

| Export | What |
|---|---|
| `PluginModule` | What a tool plugin's `plugin.ts` exports: `activate(ctx)`, and `deactivate()` if it needs one; `turnedOff()` takes out of the workspace what it put there only for looking, before the person's turning it off reloads the page. |
| `Manifest` | What the platform shows before loading a plugin: id, name, kind, `contributes` (commands, panels, scene kinds, state), `guide`. |
| `PlatformContext` | The `ctx` a tool plugin is given: `commands`, `ui`, `workspace`, `viewer`, `views`, `state`, `settings`, `context`, `jobs`, `runner`, `hosts`, `services`, `open`, `log`, `auth` and `subscriptions`. |
| `WorkspaceApi`, `ViewerApi` | Scenes, datasets and layers; the views, positions, layers' specs and drawing in the 3-D view; whether an image has a unit, and asking for it before a length is shown (`hasUnit`, `askUnit`); a layer's box, voxel size and pyramid levels (`LayerBounds`) and the level drawn (`RenderedLevel`). |
| `ViewToolsApi`, `ViewShape`, `ViewShapeHandle` | Shapes with handles in the 2-D and 3-D views (`point`, `sphere`, `box`, `plane`): `add` one (its `onChange(value, done)` gets each drag, `done` when let go; its `card` shows over the view while it is selected; a `caption`, an `onClick` that makes it a link, a `minSize` on screen), `select`, `onSelect`, `pick` (clicks in the views as points) and `lookingAt`. See the plugin guide's [In-view tools](https://github.com/AllenInstitute/ngplatform/blob/main/plugins/README.md#in-view-tools). |
| `RunnerApi`, `HostsApi` | Jobs on this computer, and the computers paired in Settings › Compute. |
| `AuthProvider`, `AuthService`, `SourceSignIn` | A sign-in method of a plugin's own, listed in Settings › Sign-in. |
| `VirtualFormat` | A kind of file a data type plugin reads in place. |
| `Disposer`, `Json`, `DockSlot` | Small shared types. |
| `checkManifest`, `MANIFEST_SCHEMA` | Checks a manifest (the tests run it on every plugin). |
| `PLATFORM_CONTEXT_KEYS` | The names on `ctx`, for checks. |
| `card`, `field`, `slider`, `toggle`, `checkbox`, `info`, `emptyState`, `statusLine`, `readout`, `region`, `roving`, `icon`, `iconButton`, `el` | The parts of a panel, also in `@ngplatform/sdk/dom` (below). |

## `@ngplatform/sdk/dom`

Elements, the parts of a panel and files to save. The rules the parts keep
are in [Building a panel](https://github.com/AllenInstitute/ngplatform/blob/main/plugins/README.md#building-a-panel).

| Export | What |
|---|---|
| `el`, `svgEl`, `append`, `clear` | Make an element with attributes and children; add or replace children. |
| `card` | A group of a panel's controls that folds away and remembers whether it is open. |
| `field` | A control with its label (and an optional info control). |
| `button`, `iconButton` | A button; an icon button with an accessible name. |
| `select`, `numberInput` | The one select and the one number box. |
| `slider`, `stepText` | The one slider, with its number beside it. |
| `toggle`, `checkbox` | A switch turns a feature on; a checkbox picks items or options. |
| `info` | An explanation behind a small (i) that keyboard and touch reach. |
| `emptyState` | One line and its action, for a panel with nothing to show. |
| `statusLine` | Progress, with a Stop button, and errors, each with its action (Retry, say). |
| `readout` | A value shown, not edited (a size, a count, a coordinate): in Source Code Pro with tabular digits, its unit quiet after a thin space; `set()` shows another. |
| `region` | Part of a panel drawn again only when what it shows changes. |
| `roving` | Arrow keys, Home, End (and a letter, in menus) within a group of items: a list of tabs, a menu, a picker. |
| `icon` | One of the app's icons by name (`IconName`): one set of line drawings at 16 px. |
| `fold` | A part folded away inside a panel or card, which remembers whether it is open. |
| `runsOn`, `RunsOnComputer`, `RunsOn` | Where a tool's work runs: this browser or a paired computer, by name. |
| `downloadBlob`, `safeFileName` | Save a file the browser downloads; a file name made safe. |

## `@ngplatform/sdk/work`

| Export | What |
|---|---|
| `asJob` | Runs a panel's long work as a job in Activity, stopped there or by the panel's own Stop. |

## `@ngplatform/sdk/follow`, `/undo`, `/boxes` and `/space`

| Module | Export | What |
|---|---|---|
| `follow` | `FollowSelection` | The layer a tool works on, following the layer selected in Layers. |
| `undo` | `chooseUndo` | Which comes back first: the tool's last change or the workspace's. |
| `boxes` | `boxPicker` | "Use a box…": takes a copy of a box drawn in the scene, by any tool. |
| `boxes` | `boxBetween`, `uprightOf`, `annotationBoxes` | A box from two corners; the upright box round a turned one; the boxes in annotation layers. |
| `space` | `globalSpace`, `GlobalSpace`, `mmOf`, `annotationToGlobal` | The scene's axes and their steps, and where a layer's own coordinates are in them. |

## `@ngplatform/sdk/testing`

| Export | What |
|---|---|
| `fakeDocument` | A stand-in document for panel tests in Node: build a panel, read its text, click and type as a person would. |
| `FakeElement`, `FakeEvent`, `FakeDom` | Its parts and type. |
| `fakeViewTools`, `FakeViewTools` | A stand-in for `ctx.views`: the shapes a plugin added, dragged (`drag(id, value, done)`) and clicked (`click(at)`, for a picker) as a person would. |
| `fakePanel` | A stand-in for `ui.panelShown` and `ui.onPanelShown`: `show(false)` puts another tool in its place. |
| `fakeSelection` | A stand-in for the layer selected: `select(name)` selects another. |
| `fakeBoxes` | A stand-in for `ctx.boxes`: `there` is what others drew, `offered()` what the plugin offers. |
| `fakeJobs` | A stand-in for `ctx.jobs`: the jobs run, each with the Stop that Activity has. |

## `@ngplatform/sdk/workers`, `/worker_rpc` and `/virtual`

| Module | Export | What |
|---|---|---|
| `workers` | `asyncComputationWorker` | A worker for Neuroglancer's chunk decoders (zstd, blosc, gzip…), for a plugin's own worker that reads chunks. |
| `worker_rpc` | `WorkerRpc` | Requests to a worker as promises, with progress and cancelling; a worker that dies fails its requests, or is started again if asked. |
| `virtual` | `serveVirtualStores` | Serves a format's virtual stores from its worker: a function that opens one from a file answers each key. |

## Data and formats

| Module | Main exports | What |
|---|---|---|
| `format` | `csv`, `csvField`, `ticks`, `mmText`, `bytesText`, `parseBytes`, `splitAddress` | Numbers, sizes and tables as text; an address as where it is, the path and the store's name. |
| `mat4` | `Mat4`, `Vec3`, `identity4`, `multiply4`, `apply4`, `invert4` | 4 × 4 matrices. |
| `ome` | `summariseOme`, `describeTransform` | OME-Zarr metadata and transforms in words. |
| `sources` | `precomputedUrl`, `layerSourceUrl` | A layer's source as a URL. |
| `precomputed` | `readInfo`, `PrecomputedScale`, `ShardedReader`, `httpRead`, `httpJson` | Neuroglancer precomputed volumes read in a plugin's worker: scales, chunks, sharding, and what a chunk takes as stored (`PrecomputedScale.stored`). |
| `pieces` | `readFile`, `RefusedError`, `UnreadError`, `incomplete` | Reading an image's files so that one that could not be read is never taken for an empty piece; what to say beside a number made with some refused. |
| `precomputed_annotations` | `PrecomputedAnnotations`, `readAnnotationInfo`, `decodeSpatialChunk` | Precomputed annotations that meet a box, by their spatial index. |
| `lookup` | `parseLookupTable`, `hexColour`, `LookupTable` | Label lookup tables (FreeSurfer, ITK-SNAP, FSL, Allen and plain lists). |
| `record` | `makeRecord`, `saveRecord`, `recordAttributes`, `pngWithRecord`, `makerText`, `cleanAddress` | Where a saved result came from: the version, when, the tool and its settings, each image's address (without its sign-in), level, voxel size and licence. Saved beside a file, or inside an OME-Zarr or PNG. |
| `feather` | `readFeather` | Reading Feather (Arrow IPC) files. |
| `graph_out` | `graphmlFile` | Writing graphs to GraphML. |
| `volume_out` | `niftiFile`, `mghFile`, `omeZarrFiles`, `zipFiles`, `pyramidGrids` | Writing images to NIfTI, MGH, OME-Zarr and zip. |
| `filters` | `FilterSpec`, `filterName`, `parseFilterName` | The filters computed on the fly (Filters' steps). |
| `tensors` | `eigenSym3` | The eigen-decomposition of a symmetric 3 × 3 tensor. |
