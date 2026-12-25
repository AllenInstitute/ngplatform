# Compare labels

Scores one segmentation against another, and combines several people's labels
of an image into one. For users: [docs/plugins/compare-labels.md](../../docs/plugins/compare-labels.md).

| File | What it does |
| --- | --- |
| `scores.ts` | Overlap and surface distances of each label (pure) |
| `agreement.ts` | Most votes, STAPLE, each person's sensitivity and precision (pure) |
| `compare_worker.ts` | Reads the images on the first one's grid and runs the two above |
| `comparing.ts` | Which layers, which level, where; results as layers and CSV |
| `panel.ts` | The panel |

`tests/data` holds one made-up image labelled by three made-up people, and
what MONAI 1.3.2 and SimpleITK say of it: overlap (`LabelOverlapMeasures`),
distances (`compute_hausdorff_distance`, `compute_average_surface_distance`,
`compute_surface_dice`), and combined labels (`MultiLabelSTAPLE`,
`LabelVoting`, `STAPLE`). The tests hold the plugin to them.
