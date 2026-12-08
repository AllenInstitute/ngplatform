# Adaptive multiscale images in the browser's path tracers: plan

*Written 2026-11-19.* The Rendering card's **Resolution** chart (`resolution.ts`) shows the problem: in this browser
each image is drawn at **one level throughout**, the finest whose whole volume fits the budget. The FO-20-155 lung
column (6.5 µm, 3870 × 3870 × 21897 at s0) is drawn entirely at s4 (104 µm, 242 × 242 × 1369): its next level, s3,
is 641 M voxels against a 64 M budget. Detail where you look is thrown away to keep the parts you cannot see sharp.

The goal: each part of an image drawn at the level its size on screen calls for. Fine near the camera and the
centre of view, coarse far away and off screen, within the same memory. The views fill in from coarse to fine as
bricks arrive, and the chart shows the real mix of levels.

## What there is now

| | WebGL 2 (`live.ts`: preview, held light, path tracer) | WebGPU (`local/local.ts`, `pathtrace.wgsl`) |
|---|---|---|
| An image | One `R8` 3-D texture of one level (`readLevel`, values windowed to 0…255) | One `texture_3d<f32>` of the same level |
| Budget | `LIVE_VOXELS` 64 M voxels shared by up to `MAX_VOLUMES` (5) images; `MAX_SIDE` 2048 | As WebGL |
| Empty space and majorant | An occupancy texture of 8³ bricks (`brickBounds`, `occupancy`) | A majorant per 4³ brick (`maj`, `bounds`) |
| Sampling | `tex(k, v)` (trilinear), `grad` (central differences, ±1 voxel), `FINEST` steps by the finest voxel at a point | `texval`, the same |

The image reader can already read any box of any level (`VolumeClient.volume(level, …, region)`). Chunks are shared
through the image chunk worker's cache (`shared_chunks.ts`), for OME-Zarr, precomputed and N5. The render computer
does a two-level version (`runner/ngplatform_render/detail.py`: the whole image at one level, plus a finer region
where the view looks). The design below generalises that to any number of levels in any number of places.

## Design

### Bricks, a brick pool and a two-level page table

- **Brick**: 32³ voxels of one level, stored with a one-voxel apron (34³) copied from its neighbours, so trilinear
  sampling and the ±1-voxel gradient never read outside it.
- **Region**: a brick of the **coarsest** level an image is read at, as a 3-D grid over the image. Each region is
  drawn at one level ℓ (the level choice is per region). At level ℓ it holds (2^(c−ℓ))³ bricks, where c is the
  coarsest level.
- **Brick pool**: one `R8` 3-D texture shared by every image, of 34³-voxel slots, sized to the budget. 64 M voxels
  is about 1,950 bricks of 32³. A 60 × 32 × 1-slot layout (2040 × 1088 × 34 texels, 75 M bytes) holds 1,920 of
  them within WebGL's 2048-a-side limit. Slots are filled with `texSubImage3D` as bricks arrive and evicted
  least-recently-used.
- **Page table A** (per image, an `RGBA16UI` 3-D texture at the region grid, small): the region's level ℓ, the index
  of its first entry in table B, and its greatest windowed value (the region's majorant, and empty-space skipping).
- **Page table B** (shared, an `R32UI` 2-D texture used as an array): for each brick of a region at its level, the
  pool slot holding it, or a coarser brick standing in while it is read (so nothing is ever a hole), and the
  brick's greatest value.

A sample at image voxel `v` (finest-level coordinates):

1. The region at `floor(v / regionVoxels)`: fetch table A, giving the level ℓ, the table-B base and the majorant.
2. The brick within the region at level ℓ: fetch table B, giving the slot.
3. Sample the pool at the slot origin, plus 1, plus the point's position within the brick at level ℓ (trilinear).

That is two dependent integer fetches before the sample. `grad` takes its six samples inside one brick (the apron),
so it does the lookup once, not six times.

### Choosing the levels (pure: `adaptive/select.ts`)

- **Target voxel per region**: the region's nearest point to the camera, its distance d, and the pixel's size there
  (`2 · d · tan(fov / 2) / viewport height`), times a quality factor (1 at Quality's default). The level wanted is
  the coarsest whose voxel is no larger than that.
- **Budget**: start from the coarsest level everywhere (today's picture, always resident). Then refine the region
  with the largest error per added voxel (its voxel size over its target, weighted by being on screen and in front of
  the cuts) while the budget allows. This is a priority queue, the same greedy that `allocateLevels` and `lodChunks`
  use for meshes.
- **Off screen and cut away**: regions outside the view frustum, or fully removed by the crops and cuts, stay at the
  coarsest level (the path tracer's bounces still need them for light).
- **Empty**: regions whose coarse brick is all below the transfer function's threshold (occupancy) are never refined.
- **Hysteresis**: a region refines when its target is 1.5× finer than its level and coarsens at 2× coarser, so a
  still camera's choice settles and a small move does not churn bricks.
- **Several images**: one queue over all of them, so the budget goes where the error is largest whichever image it
  is in.

### Reading bricks (`volume-view`: `brick_source.ts`, in the image reader's worker)

- `readBrick(level, b)`: the 34³ box at level `level` (with its apron, clamped at the image's edge), windowed to
  0…255 with the image's window, from the shared chunk cache (so a chunk read once serves every brick it touches).
  It returns the bytes and the brick's minimum and greatest values.
- A **priority queue** of the bricks wanted, nearest and coarsest first. Bricks no longer wanted are cancelled (the
  same abort the reader's reads take).
- Concurrency as the reader's (`concurrencyFor`); N5, OME-Zarr and precomputed alike.

### Drawing (WebGL first)

- `tex(k, v)` and `grad(k, v)` become the virtual lookup above. `FINEST` and `NEXT_IN` step by the voxel of the
  **level drawn there** (from table A), so coarse regions are marched with long steps and fine ones short.
- Delta tracking's majorant and empty-space skipping come from table A (per region) and table B (per brick), in place
  of the occupancy texture. The light held (`bakeSome`) is unchanged: its grid is in world space.
- **Seams**: neighbouring regions at different levels can show a slight step where they meet. Use at most one level
  of difference between neighbours (the selector enforces it). A later refinement, if seams show, samples both
  levels across the last voxel and blends.
- **Restarts**: bricks arriving change the picture. As with the meshes' stages (`settling`), the light and the path
  tracer start once the selection for a resting camera has been read. The preview shows each brick as it comes.
- **Fallback**: a setting, **Adaptive levels** (on by default once proven), with off drawing one level as today, for
  comparison and for GPUs that refuse the pool's size.

### WebGPU

The same tables as storage buffers (`array<u32>`), the pool as a `texture_3d<f32>`, the same lookup in WGSL
(`texval`, `maj` per brick from table B). This comes after WebGL; `local.ts` shares `adaptive/select.ts` and the
brick source.

### The chart

`resolutionUse` takes, per level, the share of the image's regions drawn at it (weighted by their volume), so the
Resolution bars show the real mix ("s0 over 3 %, s1 over 12 %, s2 over 25 %, s4 over the rest").

## Progress

- 2026-11-19: phases 1 to 4 begun for WebGL, behind **Multiscale** (beside Render). `adaptive.ts` (finer levels over the base, regions' bricks, the greedy choice, shares; tested); `live.ts` (the pool, the table, `tex`, `grad`, `occupied` and `FINEST` through it; planning at rest; bricks read by the image's own reader, coarse to fine; a region switched once its bricks are held). Regions are 8³ base voxels (16³ waited too long for a level 16 times finer: 512 bricks a region). The WebGPU picture is not used while Multiscale is on.
- 2026-11-19: phase 5 begun. The bricks moved out of `live.ts` into `adaptive_bricks.ts` (one `Multiscale` for the page, with a reader of its own per image), so WebGL and WebGPU share the reads. `local.ts` and `pathtrace.wgsl`: the table at binding 7 (the depth moved into the picture's buffer), the pool at binding 11, `texval` and the gradient through them, and the majorants widened from the finer bricks' least and greatest values. With Multiscale on, one image goes to WebGPU again when there is one. When the path-traced picture at rest is on, WebGPU chooses the levels for its view; otherwise the object (WebGL) does. Either way both draw the same regions. Checked on SwiftShader on the lung column: WebGPU reads about 15 bricks a second (WebGL, tracing on the CPU too, about 1) and refines to s2, s1 and s0 near the camera. Tests: `tests/adaptive_bricks.test.ts`.

- 2026-11-20: hardening. Pinned tables (no mixed samples between restarts), the one-level neighbour rule and hysteresis in `chooseLevels`, eviction of bricks no region draws or waits for (a full pool stalled the lung column's refinement), one pool on the GPU when WebGPU draws, and `tableSample` (the shaders' lookup on the CPU) tested against each level's values. Still to do: phase-0 benchmarks on a real GPU, a pixel golden of the shaders (SwiftShader e2e for now), docs.

## Phases

| | Work | Checks | Effort |
|---|---|---|---|
| 0 | **Benchmarks**: four scenes (FO-20-155 lung column N5, SRB 2026a 100 µm, a HiP-CT 2.2 µm VOI, MICrONS EM precomputed). Time to first picture, to settled, to 128 samples; GPU memory; preview frame time; a sharpness measure against the finest level over a crop. Run here on SwiftShader for correctness, on a GPU by the user for speed (never the display GPU here) | The numbers for today's single level, kept in this file | 1 day |
| 1 | **Brick source** in the image reader's worker: `readBrick` with apron and window, the priority queue, cancellation | Unit tests: apron at edges and between chunks, window, N5 and OME-Zarr fixtures, cancellation | 2 days |
| 2 | **Selector** (`adaptive/select.ts`, pure): targets, budget greedy, frustum and cuts, empty regions, hysteresis, one-level neighbours, several images | Unit tests on synthetic pyramids and cameras: budget never exceeded, a nearer region never coarser than a farther one, a still camera's choice stable | 2 days |
| 3 | **WebGL pool and page tables**: allocation, `texSubImage3D` uploads, LRU eviction, coarse stand-ins; the lookup in `tex`, `grad`, `FINEST`, the majorants | A golden test against today's single-level picture when every region is at one level (the same pixels); a two-level synthetic volume whose levels differ by colour, so the chosen levels can be seen | 4 days |
| 4 | **Progressive refinement**: coarse first then finer, `settling` for the light and the path tracer, the chart's shares, the Adaptive levels setting | SwiftShader e2e on the lung column: finer levels near the camera, the picture complete at every moment, no restart after settling | 2 days |
| 5 | **WebGPU parity** | The WGSL golden as in 3 | 2 days |
| 6 | **Docs and tuning**: the plugin README and user guide, the quality factor, the budget's default | The benchmarks of phase 0 again | 1 day |

About **two and a half weeks** in all. Each phase lands behind the setting, so the single-level picture stays as it
is until phase 4 passes.

## Risks

- **Per-sample cost**: two dependent fetches per sample. The path tracer samples a lot. Expect the preview and each
  pass to be 1.3 to 2 times slower per sample, paid back by not having to draw a coarse level everywhere. Measured
  in phase 0 and phase 4.
- **GPU memory and texture limits**: the pool is sized to the budget, with a smaller pool on a GPU that refuses it,
  and Adaptive levels off as the last fallback.
- **Seams** between levels: limited by the one-level rule; blending if they show.
- **Reading cost**: more, smaller reads than one whole level. The shared chunk cache and the coarse-first queue keep
  the picture complete while it refines. For far-away regions it reads less than today.
- **Not in scope**: label volumes for Regions (one level as now); the render computer (it keeps its two-level
  detail; it could share the selector later).

## Next: levels from a surface map, served as dynamic Zarr

*Added 2026-12-07.* Today a region's level comes from its size on screen alone (`chooseLevels`): only regions off
screen, cut away or clear are left at the base. A region behind an opaque surface is refined as much as the surface
in front of it, so much of the pool and of the reading goes to voxels no ray reaches. On top of that, bricks
arriving restart the path tracer every `MS_FOLD_MS` (15 s) once it has `MS_FOLD_SAMPLES`: many short pictures in
place of one finished one.

The idea: decide **where detail is needed from the tissue's surface**, not from chunks or the camera alone, and make
both the decision and the image drawn from it **computed images** (dynamic Zarr) that any viewer, the render
computer and the AWS instance can read.

### The surface map

- **What**: one value per region (REGION³ base voxels): the optical depth of the region's near face below the
  surface, and the level it wants. Small: about 154 k regions for the lung column's base.
- **Optical depth, not millimetres**: each region's extinction is the mean over its voxels of `density × opacity`
  (the transfer function's alpha, as the shaders' `sigma`). The depth of a region is the least, over paths from
  outside the image, of the extinction × length crossed before it (Dijkstra over the 26 neighbours, steps measured
  in the world, so anisotropic voxels are right). Dense tissue gives a thin shell; see-through tissue a deep one.
  Cavities reached only through tissue take the depth of their walls.
- **Cuts and crops are surfaces**: voxels the crop or a cut removes have no extinction, so the outside reaches the
  cut face at depth 0.
- **Level from depth**: the finest level within the first `SHELL` of optical depth (1: 37 % of the light left),
  then a level coarser each time the depth doubles; regions clear at the base stay at the base. The camera rule
  stays as a cap (step 2): a region's level is the coarser of the map's and its size on screen's.
- **Thin structures**: the surface is found where light first meets extinction, so a vessel in clear space is at
  depth 0 whatever its region's mean; only what lies behind it pays for its thickness.
- **Independent of the camera**: made once per transfer function, crop and cuts, so it serves every angle, a whole
  orbit of keyframes, and a shared link.
- **What it costs is known before reading**: the distinct bricks each level needs under the map, in bytes, against
  the finest level whole. That number is what an effort setting (step 4) sets.
- **Shown as a layer**: the map (level per region) and the depth, as an image beside the rendered one, served as a
  virtual OME-Zarr (a NIfTI made in the page and opened as derived data), so it can be checked in slices and in
  Neuroglancer's own volume rendering.

### The composited image

A computed OME-Zarr with the source's levels: a chunk of level ℓ is the source's own where the map allows ℓ there,
else the coarser level scaled up (no read); a second array says which level each chunk truly holds. Any viewer sees
an ordinary OME-Zarr with real detail only near the surface. Saved (`materialize`), it is written sparse and sharded:
only the chunks the map chooses, a missing chunk meaning "the coarser level" (said in the attributes). A shell
round a surface grows about 4 times a level finer, not 8, so its size follows the surface's area.

### Effort and one pass

- **Effort** sets the shell (`SHELL`) and the finest level, so the bytes the map reads; the panel says them before
  reading ("this view reads 2.3 GB").
- **Complete** mode: the preview while the map's bricks are read, with progress, then the table fixed and the path
  tracer run once to the end: no folds. Interactive mode keeps today's progressive picture.
- **Restarts by pixel**: in interactive mode, only pixels whose primary ray met a region whose level changed start
  again (a region id per pixel), not the whole picture.

### Steps

| | Work | Checks |
|---|---|---|
| 1 | **The map** (`surface_map.ts`, pure): region extinction from the base with the crop and cuts, optical depth, levels, the cost; **Surface map** in the Rendering card opens it as two layers (level, depth) | Unit tests: a slab's depth grows with its thickness and is 0 at its faces, a cavity takes its wall's depth, a cut exposes the inside, anisotropic voxels, a thin plate in clear space at depth 0, levels per doubling, unique bricks counted once; in the browser the map lies on the tissue's surface |
| 2 | **The planner takes the map** (`chooseLevels` with the map's level as a cap per region, camera as now; only the bricks the fine map needs read, the rest of a region left to the base) | Bytes read and the picture against today's planner on the lung column and SRB 2026a |
| 3 | **The composited image** as a virtual store served by the page (built 2026-12-07), and the level array | Neuroglancer shows it; a chunk where the map allows its level equals the source's (checked on SRB: identical) |
| 4 | **Effort and Complete mode**: pool and download budgets, the cost shown, then one path-traced pass (built 2026-12-07); `materialize` to OPFS / a folder / S3 (with step 3) | No restarts in Complete mode; the saved store's size against the cost shown |
| 5 | **Python side** (chunkmirage's package) for the render service and the AWS instance | The same map and composite from Python as from the page |

### Progress

- 2026-12-07: step 1 built. `surface_map.ts` (region extinction with crop and cuts, optical depth by Dijkstra over
  26 neighbours in world lengths, levels per doubling, distinct bricks and bytes, the region grid's placement, a
  NIfTI writer) with `tests/surface_map.test.ts` (11 tests); `LiveVolume.mapInput` (the base level and the look as
  last drawn); **Surface map** and **Hide** under Resolution in the Rendering card, opening two derived layers
  (levels, blue the base to red the finest; depth, hidden) under the image, which stays selected. Checked in
  Chromium (SwiftShader) on SRB 2026a with the HiP-CT brain preset (density 40/mm), base level 3 (800 µm): the map
  lies on the brain's surface in all three planes. Level 0 on 9.1 % of the regions (30,036 of
  its 271,560 bricks), level 1 0.2 %, level 2 0.3 %, the rest at level 3: **1.4 GB read against 8.7 GB for
  level 0 whole**.
- What it showed: with an opaque preset the shell is one region thick, and a region of the base is 8 × 800 µm =
  6.4 mm, while the light stops within about 25 µm of tissue. **The map's own resolution limits it**: most of
  the 1.4 GB is still behind the surface. Next refinement: within surface regions, a second map at the finest
  level's brick size (made from the bricks as they come, or from per-brick statistics), so only bricks the shell
  passes through are read. 1.4 GB is also 15 times the pool, so step 2 still needs the camera's cap.

- 2026-12-07: **the fine map** (`fineMap` in `surface_map.ts`). The band is the occupied regions shallower than
  twice the depth at which the base takes over. Its voxels' depths are found by Dijkstra over the 26 neighbours at
  the base's own voxels, seeded from the outside and from the regions round the band at their depth. Each voxel with
  extinction that is shallow enough marks every finer level's bricks reaching its neighbours' centres as needed, and
  its regions (within a voxel) with its level. A band over 16 M voxels (`FINE_VOXELS`) keeps the regions' map and
  reads every brick of a region. The **Surface map** layer now shows the level at each voxel of the base.
- 2026-12-07: **step 2 built**. `Multiscale.plan` takes the base and the look (`MapInput`) from both renderers and
  makes the map in the background (keyed by the material, crop, cuts and voxel lengths; `busy` while it is made, so
  the light and the path tracer wait for it). `chooseLevels` takes the map's level per region as a cap (a neighbour
  at its cap is not raised for the one-level rule). A region's cost is only the bricks the map needs, and only those
  are read. The table holds `MS_NONE` (0xffffffff) for a brick left to the base, and `msSample` in both shaders then
  returns −1, so `tex` / `texval` sample the base (WebGPU's majorants already take the base's bounds with the
  bricks'). A new map re-requests a region at its own level only where its bricks differ, and a region goes straight
  to its chosen level when those bricks are all held. Resolution's shares count a region's left-out bricks at the
  base. **Levels from the surface** (on by default, under Multiscale) switches back to the camera alone, for
  comparison. Tests: `surface_map` 16, `adaptive` 11, `adaptive_bricks` 10 (map first, only skin bricks read,
  `MS_NONE` sampled as the base, a new cut's map).

- 2026-12-07: **step 2 measured** on SRB 2026a's real base (level 3, 800 µm; levels 2, 1, 0 finer), the HiP-CT brain
  look approximated (clear below 40, opaque from about 110, density 40/mm), the planner run with and without the map
  for a camera in front of the brain at 400, 200, 120 and 80 mm (45°, 900 px high), the same pool (1,864 bricks,
  about 87 MB). The map took 6.3 s (Node; a band of 1.7 M voxels) and needs 993 MB over the whole surface at its
  levels (the regions' map alone: 1.4 GB; level 0 whole: 8.7 GB).

  | Camera | Bricks on the visible surface: camera alone / map | Surface regions at the level the camera wants: camera alone / map | Level 0 bricks: camera alone / map | Chunks touched (192³, uncompressed): camera alone / map |
  |---|---|---|---|---|
  | 400 mm | 62 % / 100 % | 909 / 1,694 of 4,339 | 0 / 0 | 340 / 481 MB |
  | 200 mm | 56 % / 100 % | 5 / 190 of 4,197 | 0 / 180 | 396 / 1,600 MB |
  | 120 mm | 14 % / 100 % | 0 / 211 of 2,215 | 0 / 425 | 347 / 1,826 MB |
  | 80 mm | 12 % / 100 % | 7 / 268 of 1,360 | 192 / 762 | 418 / 1,472 MB |

  The pool now holds only what is seen, and far more of the surface reaches its level. **But more is downloaded**:
  SRB's levels are in 192³ chunks (19 to 77 mm a side), and a pool spread over the whole visible surface touches
  far more of them than the camera's cluster near the eye. Next: read in the store's chunks (prefer bricks whose
  chunk is already read, and count a new chunk as the cost), and the effort setting (step 4) for a larger pool.

- 2026-12-07: **chunk-aware reading, levels from what the camera sees, and step 4 built** (the owner's direction: it
  must follow crop planes, from rays cast from the camera rather than a precomputed map).
  - **The camera's rays** (`visibility.ts`, `castSight`): at a quarter of the view's resolution (at most 384 across),
    each ray marches voxel by voxel (Amanatides & Woo) through the base, kept within the image, the crop and the
    cuts (each cut a range along the ray). Each step's optical depth is its extinction times its world length. A voxel
    with extinction met while the depth is shallow enough for a finer level is marked (`Needs`, shared with the fine
    map): its regions get that level and every finer level's bricks within a voxel of it are needed. A ray stops once
    past the depth at which the base takes over. `Multiscale.plan` casts in the background whenever the look, crop or
    cuts change or the image's corners move more than 0.1 across the view (`RECAST`), and plans under what the rays
    saw. Regions no ray reached (behind, cut away, off screen) stay at the base. The precomputed map stays for the
    **Surface map** layer only.
  - **Chunk-aware reading**: the reader's chunk shape per level (`LevelInfo.chunk`, by axis name); a brick's chunks
    include its apron. `chooseLevels` takes a second budget (`net`: `fits`, `take`): the bytes of the store's chunks a
    plan reads, a chunk counted once however many bricks share it, chunks read lately (the last 256 MiB, as the shared
    chunk cache keeps 384 MiB) free, bricks already held free. The queue is read a chunk at a time (all wanted bricks
    of a chunk together, chunks by their nearest region), so each chunk is downloaded once while the cache holds it.
  - **Effort** (Rendering card, under Multiscale): Draft (1 pool layer, 256 MB read), Normal (1, 1 GB), High (3,
    4 GB), Max (6, 16 GB). A pool layer is 56 × 37 bricks, 97 MB. `setPoolLayers` lets every brick go; both renderers
    make their pool again at the new size (WebGL falls back to one layer if the GPU refuses).
  - **Complete, then render once**: each region straight to its level (no stepping through coarser ones, so no
    intermediate reads); WebGL's light and path tracer wait for every brick chosen (the preview shows them as they
    come), then trace once with no folds; WebGPU previews 8 samples while bricks come, then traces to the end.
  - The panel says what the view sees needs at full detail and what the plan holds and reads within Effort; the
    readout counts MB read against what was planned.
  - Not done: saving the composited image (`materialize`), which needs step 3; restarts by pixel in interactive mode.

  Measured on SRB 2026a's base (level 3), the camera 45° and 1400 × 900, the same 192³ chunks (uncompressed); "at
  their level": regions the rays see that reach the level the camera wants there. Casts took 0.1 to 0.3 s (Node).

  | View | Camera alone (before) | Rays, Draft | Rays, Normal | Rays, High |
  |---|---|---|---|---|
  | 400 mm in front | 801 / 1,345, 340 MB | 673, 255 MB | 1,345, 545 MB | 1,345, 545 MB |
  | 200 mm | 10 / 1,027, 396 MB | 17, 255 MB | 280, 941 MB | 1,027, 1,366 MB |
  | 120 mm | 2 / 182, 375 MB | 71, 212 MB | 182, 340 MB | 182, 340 MB |
  | 80 mm | 9 / 13, 403 MB (3 % of its bricks seen) | 13, 57 MB | 13, 57 MB | 13, 57 MB |
  | Sagittal cut, 150 mm from its face | 13 / 890, 333 MB | | 213, 948 MB | 890, 1,203 MB |

- 2026-12-07: **step 3 built: the composited image** (`composite.ts`, `CompositeStore`), served by the tab that made
  it (`servePageStore`, `src/sdk/page_store.ts`, at `<app>/virtual/page/<page>-<n>/`). An OME-Zarr (0.5 when the
  levels lie along the axes, else 0.6, by `omeZarrMetadata`, so placed as the app's other images) of the image's
  levels from the finest down to the base, values 0…255 through the image's window, 32³ chunks (a brick). A chunk of
  a finer level is the store's own (`Multiscale.readBox`, the image's reader) where the camera's rays marked that
  brick, else the next coarser level of the composite scaled up (trilinear, through base voxels), down to the base
  in memory: nothing is read for it. The marks are copied when it is made (`Multiscale.sight`), so it does not change
  under the viewer's cache. `held/`: one voxel per brick of the finest level, the path whose own data is there.
  Chunks are made once and kept (256 MiB LRU). **Composite** in the Rendering card opens both as layers; **Close**
  stops serving. Tests: `composite` 7, `page_store` 4.
- Checked in Chromium on SRB 2026a (base level 3; rays from the default view): of the finest level's 271,560 bricks,
  4,265 hold level 0's own data, 5,295 level 1's and 12,648 level 2's, the rest level 3 scaled up. Bricks from the
  middle of the brain, fetched through the app's address and compared with SRB read in Python from Cloud Storage:

  | Brick held at | Its own level | Level 0 (the composite's finest) |
  |---|---|---|
  | level 0 | identical (all 32,768 voxels) | identical |
  | level 1 | identical to level 1 | scaled up: correlation 0.978, mean difference 4.1 of 255 |
  | level 2 | identical to level 2 | scaled up: correlation 0.982, mean difference 5.8 |
  | level 3 only | | scaled up: correlation 0.893, mean difference 4.8 |

  Neuroglancer shows the composite in place over the image.
- Not done: saving it. A sparse copy (only the marked chunks) needs readers to take a missing chunk as the coarser
  level, which Zarr does not say; a dense one is the finest level whole. Either a reader of our own for the sparse
  copy, or a dense copy within a box; the owner's choice.
- 2026-12-08: **the WebGPU path checked in Chromium** (SwiftShader's adapter: `--enable-unsafe-webgpu
  --enable-unsafe-swiftshader --use-webgpu-adapter=swiftshader`; headless Chrome here reaches no hardware adapter).
  SRB 2026a with Multiscale and the picture at rest: the WebGPU path tracer draws the multiscale table (0.9 to 1.5 s
  a pass at 237 × 296, 185 samples in 4 min), the planner reads the same as with WebGL (1,530 bricks, 127 MB at
  Normal; High and Complete then read nothing more), Composite opens from the WebGPU planner's rays, no console or
  shader errors. Speed on a real GPU is still to be measured.
- 2026-12-08: **Effort replaced by Max GPU usage (GB)** (owner's request): a number with decimals, 0.1 (one layer, the
  default) to 5.5 GB (`MAX_POOL_LAYERS` = 56 layers, 5.41 GB, a 3-D texture's 2048-voxel side), the pool the whole layers
  within it (`poolLayersFor`); reads 10 × the pool. A pool the GPU refuses halves (`poolRefused`, WebGL by any error
  from texStorage3D (ANGLE answers INVALID_OPERATION past its total size), WebGPU by validation and out-of-memory error
  scopes; before, WebGL fell to one layer and WebGPU had no fallback),
  and reads with it. Saved Efforts carry over as GB (Draft and Normal 0.1, High 0.3, Max 0.6).
- 2026-12-08: **memory and speed** (owner's request, after measuring on SwiftShader: GPU +919 MB, renderer +170–230 MB
  at 0.6 GB). The brick border is 1 voxel (`APRON`; 34³ slots, 60 × 40 a layer, 94 MB; at most 60 layers, 5.7 GB):
  the gradient finds each of its samples' bricks again, so the border serves trilinear filtering only. The pool is a
  ceiling: renderers make `layersWanted` layers (the slots handed out, or what the plans chose when more) and grow
  by copying (WebGL `copyTexSubImage3D` a slice at a time, WebGPU `copyTextureToTexture`); a refusal keeps the
  layers made (`poolRefused(had)`). Free slots come from a min-heap on the last plan that used them (`Spare`), so
  bricks of earlier plans go first (regions that stepped through a level count as older), not from an O(N) scan.
  A slot's bytes are let go once every open pool has taken them (`openPool`/`taken`/`closePool`); a new pool with
  bytes missing lets every brick go and reads again (`epoch`). The chunk worker crops a chunk to the box asked
  (`ChunkPart`) and transfers it; `storeRead` gives up after 30 s with no bytes (`STALL_MS`), and a brick read is
  abandoned after 120 s and retried twice (2 s, then 8 s). WebGL: no `getParameter` while drawing (limits read at
  reset, the colour mask left alone); the path tracer's buffers are two RGBA32F sums, an RG32F first hit written
  once per view, and per-row sample counts on the CPU (40 B a pixel, was 64).

### Caveats

- A transfer function, crop or cut change makes a new map (cheap at region size). A saved composite fits the
  settings it was made with, unless its shell is made generous.
- Neuroglancer's own volume rendering still chooses a level per chunk by view; inside, it is served scaled-up
  fills (cheap, but GPU memory).
- Scattering deep inside uses the coarse interior.
- Ops for step 3 onward probably belong in chunkmirage (a submodule from JaneliaSciComp), so its Python side gets
  them too; step 1 lives in the plugin.
