# Object table

A row for each object of a layer, or of a table opened from this computer, linked to the views.

| File | What it does |
|---|---|
| `manifest.ts`, `guide.ts` | What the Plugins panel shows |
| `model.ts` | Which table, the rows found and their order; gives the views the visible set and the colours. No drawing |
| `sources.ts` | A layer's segment properties as a table; a row's place in the global space |
| `measure.ts`, `measure_worker.ts`, `measuring.ts` | Measuring every object: the rules (the block runner's `describe_objects` has the same, and `tests/object_measures.test.ts` holds the two together), the worker, the main thread's side |
| `colours.ts` | A column as colours |
| `classes.ts` | Classes by example: which columns are learnt from, the forest (Segmentation's `forest.ts`), and the classes as columns |
| `plots.ts` | The spread, the names, two columns, boxes |
| `panel.ts`, `style.ts` | The panel: only the rows in sight are drawn |

The table itself is the SDK's (`src/sdk/table.ts`): typed columns, the query language, sorting, summaries, CSV. Files are read by
`src/sdk/table_files.ts`. The annotation table uses the same query language.

What the link carries is `Look` in `model.ts`: names of columns and what was asked, never rows or colours. The colours go through
`ViewerApi.setTemporarySegmentColours`, which keeps them out of Neuroglancer's state.

Tests: `npx vitest run plugins/object-table tests/object_table.test.ts tests/object_measures.test.ts tests/segment_colours.test.ts`.
