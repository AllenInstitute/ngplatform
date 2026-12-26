# ngplatform runner

A small HTTP server on your own computer that runs long Python jobs for
ngplatform: converting a tractogram to Zarr Vectors, filtering a whole
tractogram by regions into a new `.trk` or store, density maps. The web app
starts the jobs, shows each one's process id, progress and log, cancels
them, and opens their results as layers. It also serves files under its
folders to the viewer, so a tractogram too large for the browser can be
opened through it.

In the app, **Settings › Compute** pairs it and shows what each computer
has (**This computer**, and others reached over SSH); the **Activity** dock
at the bottom lists each computer's jobs, with **Convert a tractogram…** and
**Open a file…**.

The user guide's page is [docs/guide/local-jobs.md](../docs/guide/local-jobs.md).

This folder is also the `ngplatform` Python package: `pip install ./runner`
(or [from the repository](../docs/guide/local-app.md); it is not on PyPI yet)
gives the `ngplatform` command, which starts the runner with the app served
beside it and opens the app in a window of its own, kept level with the
deployed site (`ngplatform_local/`; the guide's page is
[docs/guide/local-app.md](../docs/guide/local-app.md)). Started that way,
the runner serves the app's files at `/app/` (no token: they are the public
site's files) and reports its `runnerApi` in `/status`.

## Starting it

The runner needs only Python's standard library (3.10 or later). Its jobs
need [zarr-vectors-tools](https://github.com/AllenInstitute/zarr-vectors-tools)
and numpy, in the Python they run with: by default the runner's own, so
start it in that environment.

```
cd ngplatform/runner
python -m ngplatform_runner --root ~/data
```

or install it (`pip install ./runner`) and run `ngplatform-runner --root ~/data`.

It prints its address, a pairing token and a link that pairs the app with
it:

```
ngplatform runner 0.1.0 listening on http://127.0.0.1:8765 (PID 41213)
  roots:  /home/me/data
  jobs:   /home/me/.conda/envs/zarr-vectors/bin/python (zarr-vectors-tools 0.2.0)
  ...
Pair the app with it: open this link (again in each new tab)
  https://alleninstitute.github.io/ngplatform/#runner=http%3A%2F%2F127.0.0.1%3A8765&token=…
```

| Option | What |
|---|---|
| `--root FOLDER` | A folder jobs may read and write and the app may list. Required; repeat for more. |
| `--port N` | The port on 127.0.0.1 (default 8765; 0 picks a free one). |
| `--socket PATH` | Listen on this file, which only your account can open, in place of a port. For a computer others use too: see [below](#on-a-computer-others-use-too). Needs `--public-url`. |
| `--state-dir DIR` | Where the job list, logs and token are kept (default `~/.ngplatform-runner`). |
| `--python PATH` | The Python jobs run with (default: the runner's). It needs zarr-vectors-tools. |
| `--max-jobs N` | Jobs run at once (default 2); more wait in a queue. Serving a file does not count. |
| `--allow-origin URL` | Another site the app is served from. ngplatform's site and `localhost` are allowed already. |
| `--app URL` | The app's address, for the pairing link. |
| `--public-url URL` | The address the browser reaches the runner at through an SSH tunnel, such as `http://localhost:7000`. The runner then answers requests addressed to it too, prints it, and hands back addresses (of served files) made from it. See [below](#using-a-gpu-on-another-machine-over-ssh). |
| `--service NAME=COMMAND` | A program to run beside the runner, which the app reaches at `/svc/NAME/`. Repeat for more. See [Services](#services). |
| `--same-as ADDRESS=FOLDER` | This computer has its own copy of the images at a web, `gs://` or `s3://` address: services read them from the folder (under a root) instead. Repeat for more. See [What an image's address means here](#what-an-images-address-means-here). |
| `--idle-stop H:MM:SS` | Stop by itself after this long without use (default: never). See [below](#stopping-when-not-used). |
| `--stop-at TIME` | Stop at this time, in seconds since 1970 (`date +%s`), such as shortly before a cluster job ends. The app shows it, and warns 10 minutes before. |
| `--new-token` | A new pairing token; browsers paired before must pair again. |

Ctrl-C stops the runner. Jobs still running carry on; when the runner
starts again it shows them, still running or finished. Files it served
through a process of their own (see `/serve`) stop with it and are served
again when it starts.

### Stopping when not used

With `--idle-stop 0:30:00` the runner stops after 30 minutes without use,
and its services with it, which frees the GPU. It is for a computer you
share or pay for. A cluster's job script has it already.

An open page alone is not use: it asks how the runner is and waits for new
frames whether or not you are there. These are use:

- a file it serves being read, or a folder listed
- anything you send a service: a moved view, an image to filter
- a job, still, movie or splat, running or waiting
- a download, until it has finished

So a render you only look at stops after that time. In the last five
minutes the computer's line in Settings › Compute says when; moving the view
starts the time again.

## Safety

- It listens on **127.0.0.1 only**: nothing on the network can reach it.
- Every API request needs the **pairing token** (`Authorization: Bearer
  <token>`), which is printed at start and kept in `<state-dir>/token`
  (readable by you only). A request from a web page must also come from an
  **allowed origin** (ngplatform's site, `http://localhost:*`,
  `http://127.0.0.1:*`, and any `--allow-origin`), and the `Host` header must
  name this computer at the runner's port (or the `--public-url`), which
  stops DNS-rebinding pages.
- Jobs are of **known kinds only** (below), with checked arguments. There is
  no way to run a shell command or arbitrary code through it. Services run
  only the commands given with `--service` when the runner was started.
- Every path is resolved (links followed, `..` removed) and must be under a
  **root**: inputs to read, outputs to write, folders to list, files to
  serve. An output that exists is refused unless the request says
  `overwrite`.
- On Linux it answers only programs of the account it runs under, and
  root's ([more](#on-a-computer-others-use-too)).
- Files it serves to the viewer (`/stores/<id>/…`) do not need the token,
  since Neuroglancer cannot send one. Each served path gets a random id of
  128 bits, which only the app that asked for it learns. Stop serving one
  with `DELETE /serve/<id>` (in the app: **Stop**, in the Activity dock).

## Jobs

Each job is a process of its own: `python -m ngplatform_runner.child`, which
runs the kind's module in that same process (so the PID shown is the work's
own). It is started in a new process group, and cancelling it ends the group
(SIGTERM, then SIGKILL after 5 s), including processes it started. A
filter job that is cancelled deletes the `.trk` it was writing. Its
output goes to `<state-dir>/jobs/<id>/log.txt`, from which the runner reads
progress; when it ends it writes `result.json` with its exit code. The job
list is `<state-dir>/state.json`.

| Kind | Arguments | Writes |
|---|---|---|
| `convert` | `input` (.trk, .tck, .trx), `output` (a `.zarr` folder to make), `levels` (coarser levels, each half the streamlines of the one below; default 3), `chunk_shape` (mm; default chosen from a .trk, 32 mm otherwise), `ras` (default true: a .trk's points stored in RAS+ mm, `--apply-affine`, so the store lines up with the file as the viewer shows it), `overwrite` | A Zarr Vectors store (`zvtools convert`) |
| `filter` | `input` (a tractogram or a Zarr Vectors store), `filter` (a zvf-predicate document), and one or more of `trk`, `store` (with `levels`), `density` (with `voxel`, mm); `name`, `overwrite` | The streamlines that pass, as a `.trk`, a store, a density map (NIfTI) |
| `density` | `input`, `filter`, `output` (.nii or .nii.gz), `voxel` | A density map |
| `tool` | `tool` (an installed tool's name), `input` (a NIfTI or OME-Zarr image; for a tool that converts, a file with one of its endings), `output` (`.nii.gz` for a NIfTI, `.ome.zarr` for a store), `settings`, `orientation` (what z, y and x point to, such as `SPR`, when the image does not say), `cards` | What the tool makes: an image, labels or a mask (see [Outside tools](#outside-tools)) |
| `fit` | `tool` (an installed tool that bends), `moving` and `fixed` (NIfTI or OME-Zarr images), `output` (`.nii.gz`), `start` (where it begins: 16 numbers, row after row, from places of the fixed image to places of the moving one, RAS mm; default: as their files lie), `settings`, `cards` | A warp: a displacement field as ANTs writes them |
| `template` | `tool`, `images` (2 to 200 paths), `output` (`.nii.gz`), `starts` (one placement for each image, as `start`), `settings`, `cards` | The average image, and a warp for each image in `NAME_warps/` beside it |
| `bring` | `warp` (`.nii.gz`, as a fit writes it), `image` (the one that moved, or labels in its place), `like` (whose voxels are used), `output` (`.nii.gz` when `like` is a NIfTI, else `.ome.zarr`), `labels` (true for numbers of regions: never a mean of two), `voxel_um` (use the level of `like` with voxels nearest this size) | What the warp shows, as an image of its own |

A `filter` document is zarr-vectors-tools' filter tree
(`zarr_vectors_tools.filtering.predicates`): regions (sphere, box, slab,
disk, mask) tested by path, either end or both ends, attribute comparisons,
and `and`, `or`, `not`. It is evaluated with zarr-vectors-tools' reference
engine (`filtering.oracle`), a batch of streamlines at a time. Coordinates
are those the viewer shows the input in: RAS+ millimetres for a tractogram
file (computed as zarr-vectors-tools' virtual stores and the browser's own
reader compute them), the stored positions for a store.

- A `.trk` input is memory-mapped and read 50 000 streamlines at a time, so
  its size is limited by disk, not memory. The streamlines that pass are
  copied to the new `.trk` unchanged (header, scalars and properties kept).
- A `.tck` or `.trx` input is read by zarr-vectors-tools' readers; the
  `.trk` written is in RAS+ mm.
- A store input is read whole (level 0) into memory, then written with
  zarr-vectors-tools' `export_trk`.
- A `store` output is the passing streamlines converted with `zvtools
  convert`, in the input's coordinates (RAS+ mm for a file, with
  `--apply-affine`; a store's own space for a store), so it lines up with
  the input in the viewer. A `density` output counts each passing streamline once in every
  voxel it passes through, on a grid around them.

Progress comes from lines `[progress] <0..1> <message>` that the runner's
own tasks print, and from `zvtools convert`'s phases.


## Outside tools

The `tool` job kind runs a program somebody else made, such as SynthSeg. A tool is described by a **card**, one JSON file
(its command, its settings with their limits, its licence and terms), read by the block runner, which must be in the Python that jobs
run with. The computer's owner installs tools at a terminal. The app can only name one that is installed:

```
python -m ngplatform_runner tools list
python -m ngplatform_runner tools add synthseg      # shows the terms and asks
python -m ngplatform_runner tools remove synthseg   # off the list; the program stays
```

With jobs run by another Python (`--python`), name it here too: `tools --python PATH list`. `GET /tools` answers
`{tools, offered, why}`: the installed tools without their commands or paths, the cards that could be added, and why there can be none.
A request that names a tool that is not installed, a path outside the roots, or anything but the arguments above is refused. The
job checks each setting against the card before anything starts, and cancelling it ends the program.

## Brain atlases

`GET /atlases` lists the atlases BrainGlobe keeps on this computer (`brainglobe install -a allen_mouse_25um` fetches one), each with the path of its image and
of its regions, and `GET /atlases/<id>/names` gives its table of region names. BrainGlobe fetches
only the voxel sizes asked for, but describes all of them, and one that is missing would be read as empty. So the runner keeps a description of its own of each atlas (in
`~/.ngplatform-runner/atlases`), with only the levels that are there, each a link to BrainGlobe's files. BrainGlobe's folder (`~/.brainglobe`, or the one its settings
name) is only read, and is not listed among the folders. Atlases fetched before BrainGlobe moved to OME-Zarr hold TIFF
files, which are not offered: they are named under `old`.

## API

JSON over HTTP on `http://127.0.0.1:<port>`; every request but preflights
and `/stores/` needs the token.

| Request | Answer |
|---|---|
| `GET /status`, `GET /info` | Version, PID, `address` (the one this request reached), `publicUrl`, roots, the jobs' Python and its zarr-vectors-tools version, the job kinds; the computer's `hostname` and `platform`; `gpus` (`[{index, name, memoryTotal, memoryUsed, memoryFree, busId, ok, problem?}]`, memory in MiB, from `nvidia-smi`, at most 10 s old; empty without it; a card that "requires reset" or does not answer has `ok: false`); `services` (`{name: {ready, error, pid}}`); `idleStop` (`{after, left}`, in seconds, with `--idle-stop`; else null); `stopAt` (seconds since 1970, with `--stop-at`; else null) |
| `GET /proof?nonce=` | Proof that this runner knows its token, without giving it: an HMAC-SHA256 with the token over the port and the nonce. It says where the runner listens (`at`, its port or socket) and names its run (`run`): the key for requests is the HMAC-SHA256 with the token over `ngplatform-run`, a newline and `run`. No token needed |
| `GET /jobs` | `{jobs: [...]}`, newest first: `id, kind, title, args, pid, state` (queued, running, done, failed, cancelled), `created, started, finished` (seconds since 1970), `progress` (0–1 or null), `message, outputs` (`[{path, type}]`), `returncode` |
| `POST /jobs` `{kind, args}` | The job, started or queued (201). An `input` that is a URL this runner serves is read as its file. |
| `GET /jobs/<id>` | One job |
| `GET /jobs/<id>/log?tail=N` | The last N bytes of its log |
| `POST /jobs/<id>/cancel` | Ends it (and what it started) |
| `DELETE /jobs/<id>` | Takes a finished job off the list (its files stay) |
| `GET /files?path=` | A folder's entries under a root (`type` file, dir or store); no path: the roots |
| `GET /find?name=` | Files of that name under the roots (a bounded search) |
| `POST /serve` `{path}` | Serves a Zarr store, a NIfTI image, or a file `zvtools virtual serve` reads (tractograms, meshes, SWC, point tables) by a process of its own: `{id, url, source, ready}`. `source` is the layer source. |
| `GET /serve`, `DELETE /serve/<id>` | What is served; stop serving one |
| `GET /resolve?url=` | The path behind a URL this runner serves |
| `GET /stores/<id>/…` | The served files, with byte ranges and folder listings (no token) |
| `GET, POST, PUT, DELETE /svc/<name>/<rest>` | Passed to the service (below) as `/<rest>?<query>`; its answer streamed back |
| `GET, POST, PUT, DELETE /links/<key>/<name>/<rest>` | The same without the token, for a service that asks for it (below) |

Preflights (`OPTIONS`) answer CORS for the allowed origins and
`Access-Control-Allow-Private-Network: true` when Chrome asks (Private
Network Access: an https page calling http://127.0.0.1).

## Services

`--service NAME=COMMAND` runs a program of its own beside the runner, for
work that needs a long-lived process (a renderer on the GPU, say), and
passes the app's requests to it. COMMAND is split as a shell would split it
but run without one, in the runner's working folder, with this package
importable. It gets:

| Variable | What |
|---|---|
| `NGP_SERVICE_PORT` | A free port on 127.0.0.1 to listen on |
| `NGP_SERVICE_TOKEN` | A random token. Every request the runner passes on carries it as `X-NGP-Service-Token`; refuse requests without it (other programs on the computer can reach the port) |
| `NGP_ROOTS` | The runner's roots, a JSON list of paths |
| `NGP_STATE_DIR` | A folder of its own, `<state-dir>/services/<name>/` |
| `NGP_SERVICE_NAME` | The name it was given |
| `NGP_RUNNER_URL`, `NGP_PUBLIC_URL` | The runner's address on this computer, and the one the browser uses (`--public-url`; empty without it) |
| `NGP_SAME_AS` | The `--same-as` pairs, a JSON list |

It prints a line containing `ready http://127.0.0.1:<port>` once it
answers there; until then requests to it get 503 with `Retry-After`. Its
output goes to `<state-dir>/services/<name>.log`. If it ends, it is started
again (after 1 s, 2 s, 4 s … up to 30 s); after 5 ends in a row each within
30 s of starting, the runner stops trying and `/info` shows the error with
the log's last lines. It is stopped (SIGTERM, then SIGKILL after 5 s) when
the runner stops.

A service that works on after answering, such as on a queue of movies,
should have `"busy": true` in its `GET /info` meanwhile: `--idle-stop`
would else stop it.

`/svc/<name>/<rest>?<query>` needs the pairing token and an allowed origin,
like the rest of the API, and goes to `http://127.0.0.1:<port>/<rest>?<query>`
with the same method (GET, HEAD, POST, PUT, DELETE; preflights are answered
by the runner), a body of up to 64 MB, `X-*` headers and the usual request
headers (`Content-Type`, `Accept`, `Range`, …), but not the runner's own
`Authorization`. The answer is streamed back as it comes (chunked when the
service gives no length), with its status, `Content-Type` and the like, and
its `X-*` headers, which pages may read. A service may take up to 300 s
between parts of an answer, so long polls work.

Neuroglancer reads a layer's data without the token. A service that has such
data ends its ready line with ` links` (`ready http://127.0.0.1:<port>
links`), and can then also be reached at `/links/<key>/<name>/<rest>`, where
the key stands in for the token, as a served store's id does. With every
request the runner tells it that address (`X-Forwarded-Proto`,
`X-Forwarded-Host`, `X-Forwarded-Prefix`), to hand to the app. The key is
made from the token and the service's name, so layers saved in a link work
again after a restart; whoever has it can do what the service allows, from a
page the runner lets in.

`python -m ngplatform_runner.echo_service` is a small one for trying it:

```
python -m ngplatform_runner --root ~/data --service echo="python -m ngplatform_runner.echo_service"
curl -H "Authorization: Bearer $(cat ~/.ngplatform-runner/token)" "http://127.0.0.1:8765/svc/echo/stream?n=3"
```

When the browser hangs up before the answer has ended, the runner hangs up
on the service, which can stop the work.

### What an image's address means here

The app sends a service the address of an image, not its data, and some
addresses mean something only on the computer the browser is on. Services
ask `ngplatform_runner.sources` what this computer reads for one
(`Sources.from_env().resolve(address)`):

| The address | What is read |
|---|---|
| Served by this runner (`…/stores/<id>/…`), at the runner's own port or a tunnel's | The folder it serves |
| Under a `--same-as` address | The folder given for it |
| A folder or file on this computer | It, when it is under a root |
| `https://`, `http://`, `gs://`, `s3://` | The public address, with no sign-in |
| `localhost` at another port, through a tunnel | Refused: it is on the browser's computer |
| Opened in the browser from its own disk, computed in the page, or read with a sign-in (`gs+google://`, `s3+aws://`) | Refused, saying so: only that browser can read it |
| Where a cloud machine hands out its own keys (`169.254.…`, `metadata.google.internal`) | Refused |

An image that a server refuses to give (401, 403) is an error that names
the refusal, not an empty picture. Files missing from a store are still
read as empty, as Zarr means them to be.

### The filter service

`ngplatform_filters` (beside the runner here) computes the Filters plugin's
filtered images on this computer, piece by piece as they are viewed. The
app offers it in Filters as **Compute on**. It runs on the CPU, with
[chunkmirage](https://github.com/JaneliaSciComp/chunkmirage), which comes
with this repository (`vendor/chunkmirage`), so it runs from a checkout:

```
cd ngplatform
pip install './runner[filters]'
cd runner
python -m ngplatform_runner --root ~/data \
  --service filters="python -m ngplatform_filters.server"
```

Give both services to have both: `--service render=… --service filters=…`.

| Option (after `ngplatform_filters.server`) | What |
|---|---|
| `--threads N` | Pieces computed at once (default: the cores, at most 32) |
| `--processes N` | Processes for the median and Frangi filters, which threads do not speed up (default: the cores but one, at most 16) |
| `--memory GB` | Computed pieces kept (default 1), so going back to a place computes nothing. They are lost when it stops |
| `--source-memory GB` | Of the images read, kept (default 2) |
| `--allow-source ADDRESS` | Read remote images only from under this address (repeat for more) |
| `--allow-code` | Also run Python written in a layer. It can do whatever your account can on this computer |

Its pieces are named and described as the browser's engine does it
(`runner/tests/filter_layout.json` holds both to that), so a layer can
take some from each and its link does not change. Its API:

| Request | What |
|---|---|
| `GET /info` | Its limits, the Python filters it knows, and counts of pieces computed |
| `POST /chunks` `{"pipeline": {"source", "ops", "chunk", "select"}, "keys": ["zarr.json", "0/c/0/1/2"], "batch": "b1"}` | The pieces, each as soon as it is computed: four bytes (the header's length, little-endian), the header as JSON (`key`, `status`, `type`, `length`, `error`, `packed`), the piece. `packed: n` means its bytes are grouped by their place in each n-byte value, then deflated |
| `POST /cancel` `{"batch": "b1", "keys": […]}` | These are no longer waited for (without `keys`, none of the batch). Hanging up does the same |

A filtered layer can come from a link somebody sent, so it does only what
the panel makes: the panel's steps within its limits, images as in the
table above, and of Python only the platform's own median and Frangi
(`own_python.json`, by their exact text) unless started with
`--allow-code`.

### The DICOMweb service

The DICOM plugin searches archives of scans over DICOMweb. Most archives do
not let a web page read them; this service stands between, on a computer
that can reach the archive:

```
python -m ngplatform_runner --root ~/data \
  --service dicomweb="python -m ngplatform_runner.dicomweb_service --to http://localhost:8042/dicom-web --login ~/.archive-login"
```

| Option | What |
|---|---|
| `--to URL` | The archive's DICOMweb address |
| `--login FILE` | Its sign-in, `name:password` or `bearer TOKEN`, in a file only you can read. Without it, the one given in the page is passed on |
| `--send` | Also pass on files to keep (`POST /studies`), up to 64 MB each; else it only reads |

It passes on searches and reads of studies, series and images, and nothing
else the archive offers. It does not follow the archive to another address.

### The render service

`ngplatform_render` (beside the runner here) is a service that path-traces
OME-Zarr images on an NVIDIA GPU for the Anatomical rendering plugin. It
needs `pip install ./runner[render]` (numpy, zarr 3, fsspec, aiohttp,
pillow, CuPy) in the Python it runs with:

```
python -m ngplatform_runner --root ~/data \
  --service render="/path/to/env/bin/python -m ngplatform_render.server"
```

It uses the first GPU CUDA sees (set `CUDA_VISIBLE_DEVICES` to choose),
keeps levels it makes or reads from a server in `<its state
dir>/render-cache` and stills, movies and splats in `<its state
dir>/renders` (or a folder under the roots the app names), each in a new
folder of its own. Movies need `ffmpeg` on the `PATH`; `/info` says whether
it was found. To read remote stores only from certain places, add
`--allow-source <url>` (more than once for several, or `NGP_RENDER_SOURCES`,
space-separated) to the service's command: a store must then be under one of
them. Its API is in
[plugins/anatomical-rendering/README.md](../plugins/anatomical-rendering/README.md).

**Images with something wrong.** Each image is checked as it is opened, by
the same rules as in the app: what its files show plainly is put right, a
damaged file is read as empty and told of, and an image that cannot be read
is refused in words. A session's `problems`, a movie's log and
`movie check` say what was found. To check an image by itself, its
description and up to 60 files of each level (exit status 1 when it cannot
be read or a file is damaged):

```bash
python -m ngplatform_render.examine https://example.org/brain.ome.zarr [--files 200]
```

**GPU memory.** Every session and job draws on one budget: by default 0.8
of the GPU memory free when the service starts, or `--gpu-budget` (`24G`,
`12000M`, or a part of the free memory such as `0.6`; also
`NGP_RENDER_GPU_BUDGET`). A new session is let in only when what it will
hold fits beside the others (its volume, labels, finer detail and its
frame), else `POST /sessions` answers 503 with `Retry-After` and says why;
a view larger than the session's frame so far asks for more the same way
(`PUT /sessions/<id>/view`, 503). Sessions and jobs on the same image, level,
channel and time point share one upload of it (and one read), counted once,
which goes when the last of them closes. `/info` lists the budget
(`budget`: `total_mb`, `used_mb`, `free_mb`, what holds it, the uploads and
how many use each).

**Streamed detail.** `POST /sessions {volume: {url, budget, streaming:
{gpu_bytes, host_bytes, finest_level}}}` (or `streaming: true` for the
defaults) reads the levels finer than the one loaded in pages of 16³
voxels, beside it, in place of the box of detail (`detail_budget` is then
not used). `gpu_bytes` left out (or `"auto"`): 0.6 of the budget free beside
the session's other needs, from 256 MB to 32 GB, decided when the session
opens (`volume.streaming.pool_bytes`); `host_bytes` 8 GB; `finest_level` 0.
Each sample reads the finest level whose voxel is at least 0.7 of the
pixel's footprint there. Each camera path draws that threshold between 0.7
and 1.4, so a switch of level is spread over a band of distances. Shadow
rays and scattered paths read their collision's level until they are
`Streamed.hold` (2) voxels of the next coarser level from their start. A
page not on the GPU is read from the nearest coarser level that is
(`plans/streamed-volumes.md`; `ngplatform_render/streaming/`). A surface's
colour is read `surface_inset` voxels of the loaded level beneath it at
every level (the box of detail too).

- **Stills and movie frames** (`renderer.still`) find their pages first:
  passes of 2 samples a pixel ask for pages, which are loaded, until a round
  asks for fewer than 0.2 % new pages or 24 rounds; frames of 1 Mpx or more
  take their first rounds over a quarter of the pixels each. The pages a
  find asks for are not evicted while it runs. The pages are then frozen
  while the samples are taken; samples that read a few pages the find did
  not are taken again with them (up to 3 times). A view whose pages do not
  all fit, or whose find used all its rounds still asking for new pages
  (`settled` false) while the pool has fewer free slots than 0.1 of the
  pages it asked for (`TAIL_ROOM`: the rare paths' pages may not fit with
  the rest), is drawn in tiles (`P_RECT`), each found (at most
  `TILE_ROUNDS`, 8, rounds: a tile's rounds rarely settle), frozen and
  sampled in turn, split in four again where one does not fit (its pages
  overflow the pool, or its find did not settle and its own pages leave
  less than 0.1 of them free: the earlier tiles' pages count as room, as
  they may be let go); a pixel's rays and
  random numbers are the frame's in any tile. The whole frame's find gives
  up, before loading, at a round that asks for more new pages than the pool
  holds (it cannot fit). Before a tile samples, the next tile's first find
  round is taken (`ahead`); its pages are built into RAM while this tile
  samples (`PagePool.prefetch`: nothing goes on the GPU, requests come
  first), so the next find takes them from there (env
  `NGP_STREAM_PREFETCH=0`: neither). A still's answer has
  `pages`: `rounds`, `asked`, `missing` (asked for, not on the GPU),
  `overflow`, `tiles`, `misses` (pages still wanted while it rendered),
  `passes_s`, `loading_s`, `seconds`, `ahead` (pages asked for ahead),
  `ahead_s` and the pool's state. A still that is
  cancelled (or fails) while it samples saves what it has as
  `<name>_partial.png`: the finished tiles, the tile it was sampling (its
  samples so far, scaled to the still's count) and nothing where tiles were
  not reached; its answer has `partial`: `tiles`, `tiles_done`, `samples`. A movie keeps
  the pool between frames; its answer has `frame_pages` (per frame: pages
  asked for and loaded, tiles, misses, seconds), and
  `python -m ngplatform_render.movie render plan.json --streaming [GB]`
  streams a plan's frames and prints a line a frame (when it was done, in
  GMT, its seconds, its find's seconds, pages asked and loaded, tiles,
  misses) and the pages loaded per frame at the end. A frame asks for no
  pages where the loaded level is already the finest its pixels justify
  (voxel at least 0.7 of a pixel's footprint). `--from-frame N` (PNG frames)
  goes on with a movie stopped part way, its frames keeping their numbers;
  `--into FOLDER` does so by itself (Movie plans, below).
- **A live view** asks for the pages its passes' samples read (a page is
  asked for where a sample reads it, not wherever a ray crosses it) and
  starts its mean again when pages it lacked have come and more than a small
  share of its samples were drawn without them; each time it does, the share
  needed grows, so every view comes to rest. While a still or movie is made,
  a view at rest waits at 32 samples. Once the pool overflows in a
  view it stops asking until the view changes. The session's
  `detail.streaming` says how many pages are held, asked for, empty and
  evicted.
- **Splats** draw on the loaded level only.
- **Memory.** One pool per image, level, channel, time point and these
  settings, shared by its sessions and jobs and counted once as
  `gpu_bytes` (listed in `/info` as an upload of kind `pages`). Each
  renderer drawing on it also counts its own part:
  `renderer.streamed_renderer_bytes`, 272 bytes a slot, the table of
  pages asked for (64 MB, whatever the image's size) and 4 bytes a coarse
  brick. The pool's page tables take 4 bytes for every 512 pages of the
  paged levels: 1.3 GB for the MICrONS EM (5·10¹⁴ voxels at 8 nm). Stored chunks are kept on disk
  (`~/.cache/ngplatform/chunks`, 20 GB; `NGP_STREAM_DISK_CACHE`,
  `NGP_STREAM_DISK_CACHE_GB`), and pages in RAM up to `host_bytes`.
  Decoded chunks are kept, 8 GB a level (`NGP_STREAM_MEMO_GB`): a find's
  rounds each ask for a few pages of many chunks. glibc's malloc is held to
  4 arenas (`NGP_MALLOC_ARENAS`; 0: its own, 8 a core), set when the
  package is imported: with its own, the loading threads' arenas kept
  freed arrays (42 GB of RAM against 33 GB for the same still).
- **Building pages** (`PageSource.build`). Pages wholly outside the
  cylinder are not read (their brick is all 0); pages all the fill value
  give only their least and greatest value to the pool (no brick kept).
  The pages are grouped by chunk; each group's region is copied in the
  chunks' memory order (across it took 70 ms a chunk) and its bricks taken
  from it on `NGP_STREAM_BUILD_THREADS` (16) threads; the transform, the
  cylinder's cut (only bricks crossing its wall) and each brick's least and
  greatest value are done on all of a build's bricks at once, as a group's
  own numpy calls, few pages to a chunk in a find's rounds, held the GIL
  longer than its copies took.
- **Limits.** Levels must be sharded zarr v3, zarr v2 or N5 (a chunk an
  object, one request each: the Human Organ Atlas's stores), or
  Neuroglancer precomputed (sharded or not; one channel), with chunks of
  whole pages (multiples of 16), else the box is used and
  `detail.streaming_error` says why; a movie asked to stream stops there
  and says so. `volume.cylinder` is cut in every
  page as it is built (a page wholly outside it is empty).
  Moving frames use exact tracking (no fast mode), and samples cost 4–5
  times the loaded level's alone.

**Jobs.** Stills, movies and splats run one at a time, in the order asked
for. While one waits its answer has `status: "queued"`, `queue_position`
(1: next to start) and `jobs_ahead` (those before it, the one running
included); a 429 with `Retry-After` refuses one when 8 wait already. A job
that could never fit the budget is a 400. At its turn a job waits (up to
ten minutes) for the GPU memory its frame needs, saying so in `message`.
`/info` has the queue (`queue`: `running`, `waiting`, `max_waiting`).

**Movies between keyframes.** `POST /sessions/<id>/movies {keyframes: [{time,
view, blend?}], fps, width, height, samples, easing, blend, format}`. Everything
moves along smooth curves that pass through each keyframe at its time
without stopping there (`ngplatform_render/motion.py`): the camera about its
target, by the shorter turn; clip planes; crop boxes; the numbers of the
preset's overrides, light and environment; aperture and focus. `easing`:
`smooth` starts and ends the movie from rest, `linear` does not. A clip
plane or crop that a keyframe does not have waits just outside the volume,
so it drifts in or out. `view.clip_ids` (a name for each of `clips`) and a
box's `id` say which is which from one keyframe to the next; without them
the nearest in direction is taken. Two keyframes at one time are a jump.

What cannot be in between changes as `blend` says (the movie's, or the
earlier keyframe's own for the way to the next):

| `blend` | Between the keyframes |
|---|---|
| `smooth` (default) | dissolves, eased in and out |
| `linear` | dissolves evenly |
| `midpoint` | switches halfway |
| `cut` | switches at the next keyframe |

`{"mode": "linear", "start": 0.5, "end": 1}` makes the change in that part
of the way only (fractions, 0 to 1). A dissolve is two pictures of the
frame, one as each keyframe has it, mixed: those frames take twice as long.
It is made for the image shown or not (`view.volume.show`), a region of the
labels `hidden` or `keep`, the objects shown or not, the image within them
(`view.objects.image`), another `preset`, and another light map. The labels'
tint (`mix`), the objects' `surface` and `mix`, colours and the image's
`opacity` (it scales the density) change by the same blend in one picture. At
each keyframe the view is that keyframe's own.

**Movie plans** hold a movie and the scene it needs, so any computer with
the render package and a GPU can make it, with no service or browser: the
Movie card's **Save plan…** writes one.

```json
{"format": "ngplatform-movie", "version": 1,
 "scene": {"volume": {"url": "gs://…/heart.ome.zarr", "budget": 400000000}, "labels": {"url": "…"}, "objects": {…}},
 "movie": {"fps": 25, "width": 1920, "height": 1080, "samples": 256, "easing": "smooth", "blend": "smooth", "name": "heart"},
 "keyframes": [{"time": 0, "view": {…}}, {"time": 4, "view": {…}, "blend": "cut"}]}
```

`scene` is what `POST /sessions` takes; `movie` and `keyframes` what
`POST …/movies` takes.

```bash
python -m ngplatform_render.movie check heart.movie.json      # frames, stores, what each step switches, and what is wrong with the images
python -m ngplatform_render.movie render heart.movie.json --out heart.mp4 \
    [--voxels 2e9] [--samples 512] [--blend linear] [--format png] [--device 0] [--gpu-budget 40G]
```

`--voxels` reads more of the image (finer, more GPU memory) than the
computer that made the plan could. The stores must be readable there:
http(s), `gs://` and `s3://` as given, a path on disk at the same path.
`check` marks those it cannot find.

A long movie, or one shared between GPUs, keeps its frames as they are drawn:

```bash
python -m ngplatform_render.movie render heart.movie.json --into frames/heart --part 2/8 --streaming
python -m ngplatform_render.movie join frames/heart --out heart.mp4      # ffmpeg, no GPU
```

`--into` writes each PNG once it is whole, and draws only those not there
yet: the same command goes on with a movie that was stopped. `--part K/N`
draws the Kth of N runs of frames. A frame's grain is its own, whichever part
draws it. The folder is for one movie with one set of settings: another is refused.
`join` says which frames are missing, if any. For a cluster,
`python -m ngplatform_runner cluster movie` writes the job (below).

**Disk.** A job is refused (507, with the space free and needed) when it
would leave less than 1 GB free where it writes. A movie's frames are
deleted once its MP4 is made. Levels the service makes, and stored levels
read from a server, are cached by the store, the level, the channel and
time point and a stamp of the level's metadata (its file's time, or the
server's ETag or Last-Modified), so a store written again is read again;
the cache keeps within `NGP_RENDER_CACHE_GB` (20 by default), least
recently used out first. A second session on the same image downloads
nothing. A sharded level on a server is read a whole shard at a time, a
large shard as 4 MB ranges at once (one connection to GCS carries about 20
MB/s; many, several times that). Downloads (`/stills/<id>/file`,
`/movies/<id>/file`, `/splats/<id>/file/<name>`) are streamed and take a
`Range`.

**Channels and time points.** An image with channel or time axes is shown
at channel 0 and time point 0 unless the session asks for others:
`POST /sessions {volume: {url, channel, time}}` (whole numbers from 0, else
a 400; out of the image's range, the session fails saying how many it
has). A loaded session's `volume` says which it shows and how many there
are: `channel`, `time`, `channels`, `times`, `axes`. Images need x, y and z
axes; 2-D images are not rendered.

**The jar left out.** `POST /sessions {volume: {url, cylinder}}` clears
what lies outside a cylinder along the volume's z (a HiP-CT organ's jar,
whose wall is as dense as tissue), in the loaded level and the box of
detail (or the streamed pages): `cylinder` is a fraction of the volume's half widths about its axis
(the plugin's Hide the jar sends 0.95), or `{"centre": [x, y], "radius": r
or [rx, ry]}` as fractions of the volume's extent along x and y, for a jar
off the middle of a volume cropped from its scan. Anything else is a 400.

**Splats.** Fitting needs a Python of its own with torch (with CUDA) and
gsplat 1.4.0 (`pip install "./runner[splat]"`), given with `--splat-python`;
`/info` says whether it is ready and warns of another gsplat. The fit runs on
the service's GPU (`--device`), keeps the views on the CPU (reading them from
their files as needed) and ends with the service.

A venv beside a Python that already has torch keeps torch and numpy as they
are (gsplat 1.4.0 works with torch 2.12 and CUDA 12.6):

```sh
/path/to/torch-env/bin/python -m venv --system-site-packages /path/to/splat-venv
/path/to/splat-venv/bin/pip install gsplat==1.4.0
```

gsplat builds its CUDA kernels the first time it fits (about 4 minutes on 32
cores; they are kept in `~/.cache/torch_extensions` after that). The build
needs nvcc of the CUDA torch was built for and ninja: the service puts the
splat Python's own folder (where pip put ninja) first on the fit's PATH, and
nvcc is found from `CUDA_HOME` or the PATH, so start the service with, for
example, `CUDA_HOME=/usr/local/cuda-12.6 PATH=/usr/local/cuda-12.6/bin:$PATH`.
A splat of the 100 um SRB template (64 views of 384 px at 64 samples, 3000
steps, about 100 000 Gaussians) takes 1.5 minutes for the views and a
minute for the fit on an RTX A6000, with 1.6 GB of GPU memory for the fit
(`gpu_peak_mb` in its `fit.json`).

## Using a GPU on another machine over SSH

The browser on one computer (a laptop) can use a runner on another (a
workstation with a GPU, a node of a cluster) through an SSH tunnel. The
runner still listens on 127.0.0.1 only, on its own computer; the tunnel
carries the browser's requests to it.

On the computer the browser is on, with this package (`pip install
./runner`, or from `runner/`):

```
python -m ngplatform_runner tunnel me@workstation --start-remote '/path/to/env/bin/python -m ngplatform_runner --root /data'
```

It

1. opens `ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -L
   7000:127.0.0.1:8765 me@workstation`, and opens it again when it drops;
2. checks whether a runner answers through it, and if not, with
   `--start-remote`, starts one there in the background (`nohup … >
   ~/.ngplatform-runner/remote.log 2>&1 &`, adding `--public-url
   http://localhost:7000`, `--port` and `--state-dir` when the command does
   not give them), then waits for it;
3. reads the runner's token there (`ssh me@workstation cat
   ~/.ngplatform-runner/token`), and has what answers at the tunnel's end
   prove that it knows this token before it is sent any (`GET
   /proof?nonce=…`). On a computer several people use, another person's
   program can have taken the port; the command then stops and says so;
4. asks the runner for `/info` through the tunnel and prints the computer,
   its GPUs and services;
5. prints a link that pairs the app with it as a computer of its own name
   (`…#runner=http%3A%2F%2Flocalhost%3A7000&token=…&name=workstation`),
   and the same steps as commands to run by hand.

It keeps the tunnel open until Ctrl-C; the runner on the other computer
keeps running.

| Option | What |
|---|---|
| `[user@]HOST` | The computer the runner is on, as you would give it to ssh (a name from `~/.ssh/config` works) |
| `--jump J`, `-J J` | Reach HOST through J (`ssh -J`), such as a cluster's login node |
| `--remote-port N` | The runner's port on HOST (default 8765) |
| `--remote-socket PATH` | The runner's `--socket` on HOST, in place of a port |
| `--local-port N` | The port on this computer the browser uses (default 7000) |
| `--start-remote 'COMMAND'` | Start the runner on HOST with this command when nothing answers. Give the full path of the Python that has the runner (a login shell may not have your environment); `cd ~/ngplatform/runner && python -m ngplatform_runner …` works too |
| `--state-dir DIR` | The runner's `--state-dir` on HOST, where its token is (default `~/.ngplatform-runner`) |
| `--name NAME` | The name the app shows (default HOST) |
| `--app URL` | The app's address, for the link |
| `--ssh PROGRAM`, `-o OPTION` | The ssh program, and `-o` options for it |

Each step is an ssh login of its own (the tunnel, starting the runner,
reading the token), so a login that asks for a password or a second factor
asks up to three times.

### On a computer others use too

Every user of a computer can reach a port of its 127.0.0.1. What keeps them
out:

- On Linux the runner looks up which account each connection comes from
  (`/proc/net/tcp`) and answers only yours and root's: not the API, and not
  the files it serves either. A connection through `ssh` counts as the
  account you signed in with. macOS and Windows do not say, so there the
  token, and the random part of a served file's address, are what keep
  others out, and the runner says so when it starts.
- If the runner ends, another user's program could take its port at once. So
  the page never sends the token. The runner first proves that it has it and
  names its run (`/proof`); requests then carry a key made from the token and
  that run, which no later run accepts. The page asks for the proof again
  every 15 seconds and after any request that fails, so a program in the
  runner's place is found out. `tunnel` asks for the proof too.
- A process that serves one file (a `.trk`, a table) answers only addresses
  that start with a key the runner gave it in a private file.
- The folders of jobs and services, and the list of files served, can be
  read by your account only.
- `ngplatform` starts its browser with an address that opens the app once,
  not with the token: other users can list the command lines of your
  programs.

A socket in place of a port keeps other users from connecting at all, on
macOS too, and is the better choice on a cluster. It is a file, and it must
be in a folder of yours that nobody else may write to:

```
mkdir -m 700 -p ~/run
python -m ngplatform_runner --root /data --public-url http://localhost:7000 --socket ~/run/runner
```

and on the browser's computer, with the full path:

```
python -m ngplatform_runner tunnel me@workstation --remote-socket /home/me/run/runner
```

The other computer's ssh must allow forwarding to a socket
(`AllowStreamLocalForwarding`, on unless switched off). The path has at most
103 letters. The folder should be on the computer's own disk, as network
disks may not hold sockets.

### By hand

On the other computer:

```
python -m ngplatform_runner --root /data --public-url http://localhost:7000 --service render="/path/to/env/bin/python -m ngplatform_render.server"
```

It prints a link with `&name=<its hostname>`. On the browser's computer:

```
ssh -N -L 7000:127.0.0.1:8765 me@workstation
```

then open the link (or the app's Settings › Compute, **Add a computer (SSH)…**, with the
address `http://localhost:7000` and the token).

### On a cluster

Start an interactive job, and in it start the runner as above (on the node,
127.0.0.1 is the node's own). Then from the browser's computer, through the
login node:

```
ssh -N -J me@login.cluster -L 7000:127.0.0.1:8765 node123
```

or `python -m ngplatform_runner tunnel node123 --jump me@login.cluster`. The
node must accept ssh from the login node, as most clusters allow while you
have a job on it.

#### A job script for Grid Engine

`cluster start` writes the job script for you, from a settings file you
keep on your own computer, and prints it. It submits nothing and does not
contact the cluster; submitting is not built yet.

```
mkdir -p ~/.config/ngplatform/clusters
python -m ngplatform_runner cluster example > ~/.config/ngplatform/clusters/mycluster.ini
python -m ngplatform_runner cluster start mycluster --dry-run
```

The settings name the login node, the job's resource lines (as in a job
script of your own), the wall time, and the folders and Python on the
cluster. The script is printed on standard output, and what it expects of
the cluster beside it, so `> job.sh` keeps the script alone. Only `qsub`
(Grid Engine) is written for so far.

Each job has a folder of its own that only your account can open, with a
token of its own, which is deleted when the job ends. The runner listens on
a [socket](#on-a-computer-others-use-too) on the node's own disk, so other
users of the node cannot reach it, and `connection.json` in the job's folder
names the node and the socket for the `tunnel` command. The runner stops 2
minutes before the wall time; Settings › Compute shows when, and the app
warns 10 minutes before.

It also stops, and frees the GPU, after 30 minutes without use
(`idle_stop` in the settings; empty for never). Those minutes run from the
start of the job, so one that starts while you are away ends too. See
[Stopping when not used](#stopping-when-not-used).

#### A movie on a cluster

A movie needs no browser and no runner: `cluster movie` writes a job that
renders a movie plan (Save plan… in the Movie card) in parts, a GPU each.

```bash
python -m ngplatform_runner cluster movie ucl heart.movie.json --parts 8 --dry-run > heart.sh
```

The script holds the plan, so it is the one file to copy. It is an array
job: try one part first (`qsub -t 1 heart.sh`), whose log gives the seconds
each frame took, then submit the others. Frames go into
`STATE/movies/NAME` as they are drawn. A part that its wall time stops keeps
them; the same script submitted again draws what is missing. Then join them
(Movie plans, above), on any computer with ffmpeg.

What is read of the image is kept on the node's own disk (`scratch` in the
settings, else `$TMPDIR`; at most `--disk-cache` GB, 50 by default) and goes
with the job. An image on the internet needs GPU nodes that can reach it.
`--at-once M` limits the parts running at a time.

### What the browser sees

The runner is at `http://localhost:7000`, an address of the browser's own
computer, so the app treats it as it treats This computer: the same
pairing, the same Private Network Access checks in Chrome. Files it serves
have addresses at `http://localhost:7000/stores/…`, which the viewer reads
through the tunnel; they stop loading when the tunnel closes. Several
computers can be paired at once, each on its own local port
(`--local-port 7001` for the second).

## Tests

```
cd runner/tests
python -m unittest -v      # or, from the repository: python -m pytest runner/tests -q
```

They start runners on free ports with temporary folders. The tests of the
tunnel use a fake ssh (`tests/fake_ssh.py`) whose forward is a TCP
forwarder on this computer (`tests/forwarder.py`), since they cannot log in
anywhere. The tests of real jobs (filtering, converting, serving a `.trk`)
run when zarr-vectors-tools can be imported, and use the tractograms in
`plugins/zarr-vectors/testdata/tractograms`.

The filter service's tests (`test_filters_service.py`) run in a Python with
the `filters` extra, and are skipped without it. They check its values
against filtering the whole image at once with SciPy, piece edges included.

The render service's tests that render need CuPy and a CUDA GPU, and are
skipped without them; the movie's encoding needs `ffmpeg`. The splat fit's
tests run when `NGP_TEST_TORCH_PYTHON` names a Python with torch (gsplat is
stood in for), for example
`NGP_TEST_TORCH_PYTHON=/path/to/torch-env/bin/python python -m pytest runner/tests -q`;
the real fit's test runs when `NGP_TEST_SPLAT_PYTHON` names a splat Python
(torch with CUDA and gsplat, as above) and a GPU is there.
