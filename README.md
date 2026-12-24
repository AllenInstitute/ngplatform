<p align="center">
  <img src="docs/logo.svg" alt="ngplatform" width="313" height="72" />
</p>

A workspace around [Neuroglancer](https://github.com/google/neuroglancer),
extended by plugins. Live at https://alleninstitute.github.io/ngplatform/.
Work ahead of a release is tried first at
https://alleninstitute.github.io/ngplatform/dev/.

ngplatform hosts domain-specific tools for Zarr, OME-Zarr and Zarr Vectors
datasets (track filtering, registration, annotation and segmentation,
filters, data formats) as plugins around an unchanged Neuroglancer. Tools
that are too specialised or too large to add to Neuroglancer itself live
here instead.

The platform provides:

- **A workspace:** datasets, scenes, and a link that holds them all.
- **Local data:** files on your computer read in place as virtual Zarr stores.
- **An SDK** (`@ngplatform/sdk`): plugins add panels, commands, views,
  overlays, jobs and data formats through it.

<p align="center">
  <img src="docs/images/architecture.webp" alt="How ngplatform fits together: the user and plugins (from GitHub or this computer) work through ngplatform, which shows OME-Zarr and Zarr Vectors from cloud storage in Neuroglancer, computes in the browser (Pyodide) into dynamic Zarr, saves to local data, and serves local data of any format to Neuroglancer as virtual Zarr; cloud compute editing cloud storage is to come" width="640" />
</p>

**Browsers:** Chrome and Edge fully. Firefox and Safari work, without
folder access (local files remembered between visits, writing into a
folder) or MP4 export. See [Supported browsers](docs/index.md#supported-browsers).

**Docs:** https://ngplatform.readthedocs.io/ has the user guide, a page for
each plugin and how to contribute (sources in [`docs/`](docs/)).

## Rendering

The [Anatomical rendering](plugins/anatomical-rendering/) plugin path-traces
images on an NVIDIA GPU through the runner's
[render service](runner/README.md#the-render-service), reading finer detail
from cloud storage as each view needs it. Below, cut faces of four
[Human Organ Atlas](https://human-organ-atlas.esrf.fr/) scans: each organ's
whole cut on the left, framed where the close view on the right comes from.

<p align="center">
  <img src="docs/images/organ-cuts.webp" alt="Path-traced cut faces of four Human Organ Atlas scans, one row per organ, each a whole-organ cut with a frame that lines lead from to a close view: brain (grey and white matter, vessels in a sulcus), lung (airways and vessels in the parenchyma), kidney (cortex, and vessels and fat in the renal sinus) and uterus (myometrium and endometrial glands)" width="800" />
</p>

## Add a plugin

Each plugin is a folder in [`plugins/`](plugins/):

```
plugins/
  index.ts             the list of plugins the app ships: add yours here
  workers.ts           worker modules of data-type plugins
  my-plugin/
    manifest.ts        what the platform shows before loading any code
    plugin.ts          export const plugin: PluginModule = { activate(ctx) { … } }
    tests/             *.test.ts, run by npm test
    README.md
```

1. Copy a plugin folder close to what you need:
   [`track-filtering`](plugins/track-filtering/) or
   [`filters`](plugins/filters/) for a tool, or
   [`zarr-vectors`](plugins/zarr-vectors/) for a data format.
2. Give it a manifest with a unique `id`, and import the platform only as
   `@ngplatform/sdk`.
3. Add one line for it to [`plugins/index.ts`](plugins/index.ts) (and, for a
   data format, its worker modules to [`plugins/workers.ts`](plugins/workers.ts)).
4. `npm test` checks the manifest and the entries; the **Plugins** panel
   (left dock) switches it on and off.

To try one without building, the Plugins panel's **Add** loads a
JavaScript module or a Python file from your computer, and reloads it after
each edit.

The full guide, with the manifest, the `ctx` API and examples:
[`plugins/README.md`](plugins/README.md).

## Licence

[Apache License 2.0](LICENSE), Copyright 2026 The ngplatform authors. The
software, label tables and models it uses have licences of their own:
[Licences and notices](docs/notices.md).
