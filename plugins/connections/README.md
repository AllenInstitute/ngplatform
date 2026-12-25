# Connections

How regions are connected: a matrix from streamlines, time courses or a file,
measures of the network, and balls and sticks in the 3-D view. For users:
[docs/plugins/connections.md](../../docs/plugins/connections.md).

| File | What it does |
| --- | --- |
| `assign.ts` | Streamlines' ends to regions, and the sums between each two (pure) |
| `correlate.ts` | Time courses cleaned; correlation, partial correlation, shrinking (pure) |
| `measures.ts` | Links kept, measures of regions and of the whole, groups (pure) |
| `network.ts` | A network of regions; matrices read from and saved to files (pure) |
| `connect_worker.ts` | Runs the first three off the main thread |
| `connecting.ts` | Which layers; reads regions, streamlines and time courses in parts |
| `model.ts` | What is shown and chosen; the balls and sticks made of it |
| `balls.ts` | Draws them in the 3-D view |
| `matrix_view.ts` | The matrix's picture |
| `panel.ts` | The panel |

Streamlines are read by Track filtering's `RoiEngine`, time courses by the
Time series plugin's reader (`parcels`), labels by Annotations' `Voxels`.

`tests/data` holds a made-up network of 12 regions and what other tools say
of it: MRtrix3 3.0.8 (`tck2connectome`), nilearn 0.14.1
(`ConnectivityMeasure`, `signal.clean`) and the Brain Connectivity Toolbox
(bctpy 0.6). The tests hold the plugin to them.
