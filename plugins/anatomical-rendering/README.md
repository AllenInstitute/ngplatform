# Anatomical rendering

![S-21-46 (HiP-CT, 100 µm) path-traced on a workstation's GPU](../../docs/images/plugins/anatomical-rendering.png)

Path-traced views of an OME-Zarr image in Neuroglancer's 3-D view. The
rendering runs in the runner's render service (`runner/ngplatform_render`,
CUDA through CuPy) on this computer or on one reached over SSH, or in the
page with WebGPU (`local/`). The user page is
[docs/plugins/anatomical-rendering.md](../../docs/plugins/anatomical-rendering.md).

| File | What |
|---|---|
| `manifest.ts` | The Anatomical tool's panel, the toggle command and the state slice |
| `plugin.ts` | The panel (the Render switch, Take a picture, what is rendered, a status line for progress and errors; Look, Cut, Light, Picture, Regions, Objects, Detail and Where it renders cards, drawn once and updated in place); the image's axes checked before it is opened; the session with the service for the chosen image (and segmentation); views sent from Neuroglancer's frames (none while the camera moves, unless it goes far from the picture's: then half size; the full size 200 ms after it stops); the frame loop; keyframes (go to, replace, reorder), movie previews, and stills, movies and splats as jobs |
| `looks.ts`, `tiles.ts`, `light_ball.ts`, `shot.ts` | The looks in their groups, each with its colourmap as a bar; cuts and lights chosen by small pictures; the light moved on a ball; a picture's sizes, qualities and the time left |
| `quick/` | The small pictures: `pictures.ts` keeps a small copy of the image (at most 2 million voxels) and asks `worker.ts` for the pictures wanted, one at a time; `picture.ts` draws one on the processor, as the live object is drawn (the same table, shading and tone curve), its light from a coarse grid swept along 15 directions |
| `jobs.ts` | The stills, movies and splats asked for, kept in this browser so a reload lists them, follows those running and fetches what finished |
| `movie_motion.ts` | How a movie moves: a number, a direction, the camera, the cuts and the crop boxes along smooth curves through the keyframes. The same rules as `runner/ngplatform_render/motion.py`, checked against the cases in `runner/tests/movie_motion.json`; change both together |
| `movie_camera.ts`, `movie_scene.ts` | The frames of a movie made in this browser: the view of each, and the cuts, crops and density of each layer at that time |
| `client.ts` | The service's HTTP API: through a paired host (`ctx.hosts`, `/svc/render/…`) or at an address; frames parsed (JPEG, alpha plane, distances) |
| `limits.ts` | What one request may ask of the service (sides, samples, fps, boxes, a still's size), and the frame loop's waits after errors |
| `view.ts` | Pure functions of a frame: physical mm to display coordinates, cut planes, the light's direction, a layer's OME-Zarr source; the view buttons from the image's anatomical orientation (else by axis); what the image's axes allow; links from the host checked |
| `draw.ts` | The frame in the 3-D view (`draw3d`): colour, and depth where each ray first meets tissue, so other layers are hidden behind it; the live image in its place for any other camera or look |
| `live.ts` | The image as an object in the 3-D view: one level ray-marched in the view's own pass with each frame's camera, lit from a 3-D texture of light path-traced into it a few layers a frame; where WebGL has no graphics card behind it, unlit by that texture and not refined at rest (only a picture asked for is path-traced) |
| `rows.ts` | Which rows of a picture the path tracer takes next: those with the fewest samples, so that none is left blank or noisier than the rest |
| `editor.ts` | The colourmap editor: stops over the image's histogram, shift, compression and the histogram's warp; in this browser the histogram and the preset at the image's values come from the level held (`levelHistogram`, `levelResolved` in `local/local.ts`) |
| `splatview.ts` | Gaussian splats (`.splat`, `.ply`) read and drawn with WebGL 2 in one of the platform's sheets |
| `local/pathtrace.wgsl` | The path tracer in WGSL: the same method and parameters as the CUDA kernels |
| `local/local.ts` | WebGPU in the page: one level of the image (through the volume view's reader), brick bounds (worked out a slab at a time, so the page goes on answering), presets, the progressive loop |

The parameter block both renderers read is laid out once, in
`runner/ngplatform_render/params.json`; the presets are
`runner/ngplatform_render/presets/*.json`, read by both.

## The service

`python -m ngplatform_render.server` (started by the runner with
`--service render=…`), 127.0.0.1 only, the service token from the runner:

| Request | What |
|---|---|
| `GET /info` | Its GPU, presets, light maps, whether it can fit splats (`splats.pinned`: the gsplat version the fit is written for; `splats.warning` when another is installed), and whether it has `ffmpeg` (movies need it); `budget` (the GPU memory every session and job draws on: `total_mb`, `used_mb`, `free_mb`, what holds it, the uploads), `queue` (`running`, `waiting`, `max_waiting`), `disk` (`free_mb` where jobs write) and `cache`. The Remote card shows the budget in use and the queue, read again every 15 s while the panel is open |
| `GET /presets` | The presets in full |
| `POST /sessions` `{volume: {url, budget?, level?, channel?, time?}, labels?: {url}}` | Loads the image (and labels) at a channel and time point (whole numbers from 0, default 0; out of the image's range, the session fails saying how many it has) and puts it on the GPU; `GET /sessions/<id>` says how far it is, then the level and its placement, and in `volume` the `channel` and `time` shown, how many there are (`channels`, `times`) and the `axes`. Another channel or time point is another session. Over the GPU budget: 503 with `Retry-After: 30` and `{error, reason: "gpu-budget", need_mb, free_mb, budget_mb}` |
| `PUT /sessions/<id>/view` | A view: `inv_view_projection` (column-major), `width`, `height`, `scale`, `world_from_physical`, `unit_mm`, `preset`, `overrides`, `light`, `clips`, `labels`, `background`, `max_samples`, `aperture`, `focus`, `orbit_center`. Sides are kept to 8–8192 pixels and `max_samples` to 1–4096. A view larger than the session's frame so far may get the same 503 as `POST /sessions` |
| `GET /sessions/<id>/frame?after=N&have=V` | The next frame after N (long poll): a JPEG and its alpha plane (deflated, from `X-Alpha-Offset`) when the view asks for `frame_format: "jpeg"`, as the page does, else WebP with alpha; `X-Frame`, `X-Samples`, `X-Version`, `X-Width`, `X-Height`, `X-Detail`; the first frame of a view the page has no distances for (`have`) carries them after the picture (`X-Distance-*`). 410 with the error once the session has failed (out of GPU memory: its memory is let go) |
| `GET /sessions/<id>/depth` | The view's depth (GL 0..1, float16, zlib); `?channel=distance` the distance along each ray to the tissue (float32, zlib) |
| `POST /sessions/<id>/resolve` `{preset, overrides}` | The preset at this image's values (its window and histogram matching resolved): what the colourmap editor shows |
| `POST /sessions/<id>/stills` `{view, width, height, samples, background?, name?}` | A still as a job: `GET /stills/<id>` for progress, `DELETE` to cancel, `/stills/<id>/file` for the PNG. At most 8192 × 8192 pixels, 4096 samples, and width × height × samples within 8192² × 256 |
| `POST /sessions/<id>/movies` `{keyframes, fps, width, height, samples, crf?}` | A movie (a preview is one at about 384 px, 8 samples, 12 fps); `GET /movies/<id>` for progress, `DELETE` to cancel (ffmpeg too), `/movies/<id>/file` for the MP4. Checked before it starts: fps 1–120, sides made even for H.264, frames and pixels within limits, ffmpeg found. Its passes go to the GPU one at a time (`Renderer.step_beside`), so the live view's wait behind it is one pass, not the frame's |
| `POST /sessions/<id>/splats` `{view, views, size, samples, cover, steps}` | Splats of the view: the views path-traced from all round, then fitted (0 steps: the views only); `GET /splats/<id>` for progress and its files, `DELETE` to cancel, `/splats/<id>/file/<name>` for `scene.splat`, `splat.ply`, `cameras.json` |

Stills, movies and splats run one at a time, in the order asked for. A job
starts as `status: "queued"`, with `queue_position` (1: next), `jobs_ahead`
(the one running included) and a `message` ("waiting for 2 jobs ahead"); at
its turn it may wait for GPU memory ("waiting for GPU memory (…)"). The
panel lists it as "Still: waiting, 2 jobs ahead". A job is refused with
**429** `{reason: "queue-full", waiting}` when 8 wait already, **507**
`{reason: "disk", need_mb, free_mb}` when it would leave less than 1 GB free
where it writes, and **400** when it could never fit the GPU budget.
Downloads (`/stills/<id>/file`, `/movies/<id>/file`, `/splats/<id>/file/<name>`)
take a `Range`.

The panel says each refusal in plain words (`refusal()` in `client.ts`): the
GPU busy (with what it needs and has free), too many jobs waiting, the disk
nearly full. A refused session or view is in the status line with **Retry**
(a view is sent again; the session is kept); a refused still, movie or
splat is there too, and **Retry** asks for it again. A job that could never
fit is a toast, with no Retry. Nothing is retried by itself.

## Tests

`npm test` runs the files in `tests/`: the panel (`panel.test.ts`, against a stand-in context and render service), the session's life and the frames as sent (`session.test.ts`), views and orientation (`view.test.ts`), the jobs kept (`jobs.test.ts`), limits, the editor, the splat readers, the drawer's and the browser renderer's resources, and the parameter block. The service's are
`runner/tests/test_render.py` (levels, made levels, presets, keyframes, and,
with a CUDA GPU, the renderer and the service).

## The object in the 3-D view

The image is an object in the 3-D view (`live.ts`): one level of it, at
most **Object** voxels (Quality; 64 M by default; on a computer's session,
read in this browser too; in this browser, the path tracer's own), is a 3-D texture ray-marched in
Neuroglancer's pass with each frame's own camera, so it turns, pans and
zooms with the view and is hidden behind, or hides, the other layers by
its depth. Its colours and opacities are the preset's at the image's data
values as the host resolved them, so the two agree.

Its light is held in it: a coarser 3-D texture (at most 96 cells a side)
of how much of the light reaches each cell and of the light arriving there
from all round, path-traced as the path tracer does (a path from each cell
scattering up to three times, the light at each scattering, the
surroundings where it leaves), eight layers a frame over 48 passes. A
light fixed in the scene stays so as the camera goes round; one from the
camera (front or back) is held again once the camera rests, short rays
standing in while it moves. Changing the light, the preset or a cut
path-traces it again.

Several images are one volume: each its own level, table, material, crop
(a box in its own voxels) and cuts. Where they overlap their extinctions
add; a sample's colour, gradient and surface are each image's in its
share of the extinction, lit once with the material of the one with the
most. A ray steps a voxel of the finest image it is in. Until the first two
passes are done, short rays toward the light and along the normal stand
in. The Quality card says how far it has got ("light 12 of 47 passes").

Once the camera has been still for 150 ms, the object is path-traced
where it is, in the same pass and with the same camera, as the path
tracer does (`TRACE_FS`: the same light, surface and volume scattering,
up to four bounces, roulette), a sample a pixel each pass into float
textures, every second row (up to every eighth while frames are slow) a
frame; the samples take the object's pixels from 4 samples on and all of
them by 32, and go on to the view's samples per pixel (at most 1024). It
starts again when the camera, the light or the look changes. The
readout says how far ("path-traced, 24 samples").

The view shows the object alone, and the host renders only stills,
movies and splats, lit as the object is (the light fixed in the world).
With **Path-traced picture when still** (Quality), the host's picture of
the view (at the image's full detail) comes in over the object, pixel by
pixel over 250 ms, once the camera has rested 200 ms; it is shown only at
the camera and look it was rendered with. `drawer.stats.live` counts
frames drawn as the object.

Where there is no object (the level not read yet, or larger than the
GPU's 3-D textures) the picture is placed in space as before. A frame comes with the camera it was rendered from and each pixel's
distance to the tissue, so it is drawn as a surface in space
(`draw.ts`, a vertex a pixel) with the camera now: while the view turns,
pans or zooms, the picture stays where the tissue is and moves with it,
and nothing new is rendered. When the camera has been still for 200 ms
the full-size view is rendered again. A camera that goes far from the
picture's (`farFrom`: turned past 20°, twice as near or far, or the
position near the picture's edge) gets quick half-size pictures while it
moves, each placed in space too. "Moving" is Neuroglancer's drag or wheel,
or the camera changing frame after frame (the 3-D view's momentum, keys
held). A frame is never drawn flat (stuck to the screen) in place of one
placed in space: one that comes before the answer to its view waits for
it, and one without its distances fetches them; only a host that gives no
distances is drawn flat. Triangles spanning a jump in distance of more
than 8 % are left out while the camera is away from the picture's (a
brief gap at a fold's edge rather than a stretched skin), and kept at the
picture's own camera. With `localStorage["ngplatform.debug"]` set,
`window.anatomicalRendering.drawer.stats` counts draws placed in space,
flat, and flat while moving.
