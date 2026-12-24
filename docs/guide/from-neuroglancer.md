# Coming from Neuroglancer

Everything you know about Neuroglancer still applies: the views, the mouse
and keyboard, layer types, sources and shaders are Neuroglancer's own.
ngplatform moves the controls around the views and adds a workspace.

| In Neuroglancer | In ngplatform |
|---|---|
| The layer bar along the top | the **Layers** panel in the left column: one row per dataset |
| The layer side panel | each dataset's card in the **Layers** panel, opened on its settings: its Source at the top of the card, then Neuroglancer's other tabs (Rendering, which is its Display, and the others) |
| The state in the URL | still in the URL, now holding every scene; **Share** copies a plain Neuroglancer link to one scene |
| One state per tab | several **scenes** in one workspace, as tabs in the top bar |
| Settings, screenshot, help | the gear (**Settings**), camera (**Capture**) and book (**Help**) icons in the top bar |
| GPU memory 1 GB, system memory 2 GB | sized by your computer's memory (Chrome and Edge): a quarter of it on the GPU, up to 2 GB; three eighths in system memory, up to 3 GB. Change them in Settings › View; when the GPU memory is full, Activity says so |
| Keyboard shortcuts | the same, plus a command palette (++ctrl+k++) |

**Going back is always one click:** the **Neuroglancer** button opens the
current scene in Google's Neuroglancer. Datasets plain Neuroglancer cannot
read (Zarr Vectors, files on your computer) are flagged when you do; this
site's own `neuroglancer.html` reads Zarr Vectors.

What the workspace adds: datasets shared between scenes, files from your
computer read in place, undo across the whole workspace, plugins, and a
Python console (the **Python** panel in the Activity dock).
