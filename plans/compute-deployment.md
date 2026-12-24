# Rendering and image filters on another computer: plan

*Written 2026-12-22, against commit `59edca4` on `dev`. Sections 1 to 7 describe the state before anything was built.*

**Built, 2026-12-22:** steps 1 and 2 (section 8), on local `dev`, not committed. Steps 3 to 8 are not started. See
"What was built" at the end of section 8 for the checks and what they leave open.

**Decided by the owner, 2026-12-22:** build steps 1 and 2 (section 8). Cluster jobs and AWS are started only by a typed
command, with a yes each time. SGE (`qsub`) is the first scheduler. The smaller saved copy of a masked image is left out
for now. Still open in section 9: 1, 4, 5, 6, 7, 8 and the default GPU type and wall time in 3.

**The goal.** Choose a computer (a workstation, a cluster, later AWS) and have it do two things for the page:
draw path-traced pictures of an image, and apply filters to an image, with the results appearing in the viewer as
they are made.

**The answer in short.**
- Rendering on a workstation over SSH exists. Image filters on another computer do not: they run only in the
  browser.
- The missing filter server is already in the repository. chunkmirage, the library the browser uses for filters, has
  a Python server that does the same work. ngplatform does not use it yet.
- So: keep one program, today's runner, on every computer. Put the filter server beside the render service on it.
  Workstation, cluster and AWS then differ only in how the runner is started, reached and stopped.

**How sure each statement is.**

| Mark | Meaning |
|---|---|
| [code] | Read in the code or in this repository's documents. Not run. |
| [tested] | Run on this machine for this plan, on the CPU, on 127.0.0.1 only. |
| [docs] | Read in public documentation. |
| [assumed] | Neither. Check it before relying on it. |

No remote computer, cluster or AWS account was contacted, and no GPU was used.

## Words used here

| Word | Meaning |
|---|---|
| Page | ngplatform in a browser tab. |
| Runner | The Python program in `runner/` that runs on the computer doing the work. It exists. It listens on 127.0.0.1 only, and answers only requests that carry its token. |
| Token | A long random password the runner makes. Pairing gives it to the page. |
| Service | A long-running program the runner starts and passes requests to, at `/svc/<name>/`. The render service is one. |
| Runner's folders | The folders given with `--root`. The runner reads and writes nothing outside them. |
| Tunnel | An SSH connection that makes a port on the remote computer appear as `localhost:7000` on yours. |
| Chunk | One small block of a Zarr image, here 64 × 64 × 64 voxels. The viewer asks for chunks one by one. |
| Level | One resolution of an image. Level 0 is the finest. |
| Pipeline | An image's address and a list of filter steps. |
| Login node, compute node | The cluster computer you sign in to, and the ones that run jobs. |
| Scheduler | The program that queues cluster jobs. `qsub` belongs to the SGE type, `sbatch` to Slurm. |
| Wall time | The time after which the scheduler ends a job. |

**"Dynamic Zarr" already has a meaning here, and this plan uses it:** an OME-Zarr whose chunks are computed when they
are read, not stored beforehand. The README's diagram uses it for browser computing; `path-traced-geometry.md` and
`adaptive-multiscale.md` use it for computed images "that any viewer, the render computer and the AWS instance can
read" [code]. Only the browser half of that is built.

**Rendering does not return a Zarr, and should not.** A picture depends on the camera, so there are no chunks to keep.
The render service *reads* Zarr and returns pictures. Filters return dynamic Zarr.

## 1. What happens today

### Rendering on another computer over SSH

1. On the remote computer you start the runner with the render service. On yours you run
   `python -m ngplatform_runner tunnel HOST`. It runs `ssh -N -L 7000:127.0.0.1:8765 HOST`, reads the token with a
   second `ssh`, and prints a pairing link (`runner/ngplatform_runner/tunnel.py:45-57`, `297-342`) [code].
2. The link gives the page the address `http://localhost:7000` and the token. The page keeps both in this browser's
   storage (`src/platform/hosts.ts`) [code].
3. The page asks the render service to open the image, sending **the layer's address**, not the data
   (`plugins/anatomical-rendering/plugin.ts:2293`) [code].
4. **The remote computer reads the image itself**, from the internet or from the runner's folders
   (`runner/ngplatform_render/server.py:2301-2313`). `gs://` and `s3://` addresses become plain web addresses with no
   sign-in (`volumes.py:53-64`), so only public data works [code].
5. The page sends the camera and waits for the next picture (`server.py:2463`, `2474`). Pictures come back through the
   tunnel and are drawn over the 3-D view. Stills and movies are jobs whose files are downloaded [code].

### Applying a filter

1. The Filters panel turns the steps into a pipeline and writes it into a layer address,
   `<app>/virtual/ngp/<pipeline>/` (`plugins/filters/plugin.ts:286`, `src/virtual/computed.ts:91-112`) [code].
2. The viewer asks that address for chunks. The page's service worker catches each request and hands it to a tab
   (`src/sw.ts`) [code].
3. The tab downloads the source chunks **to your computer** and computes there, in chunkmirage's browser engine
   (Python compiled for the browser) (`computed.ts:296-315`, `441-470`) [code].

No part of this reaches a runner. **The runner's job called `filter` filters streamlines, not images**
(`runner/ngplatform_runner/kinds.py:278-284`) [code].

## 2. Clusters: nothing submits jobs today

There is no `qsub` or `sbatch` anywhere in the runner [code]. The documented way is by hand: start an interactive job,
start the runner in it, then `tunnel node123 --jump me@login.cluster` (`runner/README.md:511-522`). What stands in the
way of doing better:

| Fact about clusters | What the runner assumes |
|---|---|
| The login node is not the compute node | `--start-remote` starts the runner on the computer `ssh` reaches (`tunnel.py:86-108`). Aimed at the login node, it would run the work there. |
| Jobs wait in a queue | The tunnel gives up 120 s after starting a runner (`tunnel.py:361`). The page knows only "answers" or "does not answer". |
| Jobs are ended at the wall time | The runner is never told when it will end. Render sessions and running jobs are lost without warning. |
| Compute nodes may accept no incoming connections | The tunnel must reach the node by `ssh` from the login node. Whether yours allows that is [assumed]. |
| Compute nodes may have no internet | Images given by a web address cannot be read. One of the two web readers ignores proxy settings (`volumes.py:252-286`). |
| The home folder is shared by all nodes | One state folder holds one token and one job list. A runner on a second node looks for the first one's job PIDs on its own node and marks those jobs failed (`jobs.py:54-81`, `148-162`). |
| Home folders are small | The render caches default to the home folder and may grow to 40 GB (20 GB of levels, 20 GB of chunks). |
| Several people share a node | Port 8765 is fixed, so two runners collide. See the token problem in section 6. |
| Software comes in containers | There is no container recipe in `runner/`. |
| A job is given some GPUs, not all | The runner lists every card `nvidia-smi` shows (`hostinfo.py`). |

## 3. Can filters be computed chunk by chunk on a remote computer now?

**No, but the hard part exists.** I ran chunkmirage's Python server
(`vendor/chunkmirage/src/chunkmirage/server.py`, `create_app`) on this machine with a 256³ image of random values:

| Needed | State |
|---|---|
| Pipeline named in the address, as the page does it | Works [tested] |
| Chunk edges | Correct. Gaussian σ 2 gave exactly the values of filtering the whole image at once: largest difference 0, at chunk edges too [tested] |
| Levels | Every source level is served, and the filter runs on each level separately [tested]. Rule: sizes are in voxels of the level shown, so a coarse level previews a **wider** filter in µm than level 0. The browser does the same. |
| Cancelling | Works inside the server: 64 chunks asked for and abandoned after 0.3 s used 2.3 CPU s, against 14.0 when waited for (4 at a time) [tested]. Nothing carries a cancel from the page to a remote computer yet. |
| Keeping results | **Not by default.** A repeated chunk took as long as the first. With `"cache": true` on the last step it took 12 ms instead of 125 [tested]. That cache is in memory only and is lost on exit. A disk cache is on chunkmirage's own list, not built [code]. |
| Token | Covers its control pages only. Image chunks are open to anyone who reaches the port, and any website may read them (`server.py:653-664`, `721-739`) [code]. |
| Limiting what it reads | Missing. It tried to open `/etc` when asked [tested]. |
| Refusing Python code | **Missing for pipelines named in the address.** A `python` step ran although code was not allowed [tested]. The refusal covers only its control pages (`server.py:437-441`). |
| Private stores | Missing. The page's sign-in lives in the browser. |
| Noticing a changed source | Missing. Results are kept by address and steps, not by the source's version [code]. |

**Speed for one 64³ chunk** (this machine's CPU, source on local disk) [tested]:

| Step | Time |
|---|---|
| Gaussian σ 2 | 11 ms |
| Gaussian σ 10 (the largest allowed) | about 120 ms |
| Difference of Gaussians σ 6 (the largest allowed) | about 210 ms |
| Frangi σ 1 to 3 (the plugin's own code) | about 4 s |

Two limits follow, and both must be designed for:

- **Frangi does not get faster with threads.** 16 blocks took 44 s with 16 threads and 4.8 s with 16 processes
  [tested]. chunkmirage computes in threads, so the filter service must run several processes.
- **A browser opens at most 6 connections to one address** (`vendor/chunkmirage/docs/faq.md:44`) [code]. A 1024 × 1024
  slice is 256 chunks. For Frangi at 4 s each, that is about 170 s at 6 at a time and about 16 s on 64 cores
  (arithmetic, not measured).

## 4. The design: one runner everywhere

### What is the same on all three

1. **One program.** The runner, with two services: `render` (exists) and `filters` (new).
2. **One address for the page.** `http://localhost:<port>`, through a tunnel. The page never needs to know which kind
   of computer it is.
3. **The computer reads the image itself.** Image data does not pass through the browser on its way in.
4. **One place decides what an address means on that computer** (new, section 4.2).
5. **Results are kept on that computer's disk** (new, section 4.3).

### What each needs of its own

| | Workstation | Cluster | AWS |
|---|---|---|---|
| Starting | By hand, or over `ssh` (exists) | Submit a job, wait for it, learn its node (new) | Start the instance (new) |
| Reaching | SSH tunnel (exists) | SSH tunnel through the login node, to a private socket (new) | AWS's own tunnel, Session Manager (new) |
| Reading images | Its disks, public web | Shared storage first; web only where nodes have it | S3 with the instance's own permission (new) |
| Keeping results | The state folder | The job's scratch disk, or project storage | The instance's disk |
| Stopping | By hand | At the wall time, when idle, or on request (new) | When idle, or on request (new) |
| Whole-volume filters | A job on the runner (new) | Many jobs, one per box (new) | AWS Batch, one job per box (later) |

### 4.1 The filter service (new)

A small program beside the render service, wrapping chunkmirage's `create_app`. **It does not use `chunkmirage serve`,
which listens on every network interface by default** (`cli.py:168`) [code]. Its rules:

1. Listen on 127.0.0.1 only. The runner passes requests to it.
2. Before opening a source, apply the render service's test: a local path must be under the runner's folders; a web
   address must be on the allowed list when there is one.
3. Before running a pipeline, look at every `python` step. If its text is exactly the platform's own median or Frangi
   code (only its `#halo` number may differ), run it. Otherwise refuse, unless the runner was started with `--allow-code`.
4. Compute in several processes, not only threads.
5. If the request is dropped, drop the work.

**On the page**, Filters gets one new choice, **Compute on: this browser / \<computer\>**. The layer's address does not
change, so links and saved workspaces keep working for people without that computer. Only
`ComputedImages.reply` (`computed.ts:441`) changes: it either computes, as now, or passes the request on and passes a
cancel on too.

**How a chunk request is allowed.** The page opens a pipeline once with the token and gets a random 128-bit address,
as `/stores/<id>/` works today. Chunks are then read at that address without a token. This avoids an extra permission
request by the browser before every chunk [assumed from how browsers treat requests carrying a token].

**The 6-connection limit.** Start with plain requests. If Frangi is as slow as the arithmetic says, the page sends one
request listing all the chunks it wants and reads them from one answer as they finish.

### 4.2 What an address means on the remote computer (new)

Today the layer's address is passed on unchanged, and several kinds cannot be read there. Rules, applied in order:

| The layer's address | What the remote computer reads |
|---|---|
| Served by that same runner (`http://localhost:7000/stores/…`) | The file's own path. Today it fails unless both ends use the same port number: port 7000 exists only on your computer. |
| Listed as "this address is that folder" (new option, `--same-as ADDRESS=FOLDER`) | The folder. The scene keeps its public address, and the cluster reads its own copy. |
| A filtered image (`<app>/virtual/ngp/…`) | The filter service beside it. So a filtered image can be rendered. |
| Public `https`, `gs://`, `s3://` | The same address, as now. |
| Private (`gs+google://`, `s3+aws://`) | The computer's own permission if it has one, else a refusal that says why. |
| Made only in this tab (masks, composites, local files) | Refused with the reason, as masked images are now. |

A refused read must be reported. Today a 403 is treated like a missing chunk (`volumes.py:280`), so a private image can
look **empty instead of refused** [code].

### 4.3 Keeping results (new)

1. A computed chunk is written once, as the exact bytes sent.
2. Its folder is named from the pipeline, the source address, the source's version (its metadata's date or tag) and
   the filter code's version. If any of them changes, the folder changes.
3. The service looks there before computing.
4. The cache has a size limit. The least recently used folders go first.
5. On a cluster it defaults to the job's scratch disk, because one file per chunk uses up file-count quotas.

**Whole-volume filters** use chunkmirage's `materialize`, which writes what the server would have served and can write
one box of a larger store (`materialize.py:112`) [code]. So a volume can be split into boxes, one per job. Two pieces
are missing: skipping boxes already done, and packing many chunks into one file (Zarr shards). Without packing,
10,240³ voxels would be about 4 million files. With Frangi it would also be about 4,600 core-hours at the speed above.

### 4.4 The cluster (new)

`python -m ngplatform_runner cluster start NAME`, run on your own computer. NAME is a settings file of yours: login
node, scheduler type, resource lines, container, folders, scratch, wall time.

1. **It writes the job script and shows it. It submits only after you type yes.** `--dry-run` only prints it.
2. It submits through the login node, then reports the queue state every 30 s with no time limit.
3. The job starts the runner in the container, with **its own state folder and a new token**, on a **socket**: a file
   only you can open, in place of a port. OpenSSH can forward a local port to one [docs]; the cluster must allow it
   [assumed].
4. The runner writes a private file in your shared folder: which node, which socket, when it ends.
5. The command reads that file, opens the tunnel through the login node, checks the runner, and prints the pairing
   link.
6. The page shows *queued*, *running on this computer until 17:40*, or *ended*. It warns 10 minutes before the end.
7. The runner is told its end time at the start. It does not depend on warning signals, which differ between
   schedulers.
8. With no job or request of yours for the idle time, it stops and frees the GPU.

If nodes refuse `ssh`, the job can open the connection outwards to the login node instead. Build that only if needed.

## 5. AWS

`plans/aws-processing.md` already settles the shape, and it fits this design: AWS is one more computer with a runner.
One GPU instance (`g6.2xlarge`), no open ports, reached by Session Manager, stopping itself after 30 idle minutes.
It leaves image filters out. What this plan adds:

| Work | Service | Why |
|---|---|---|
| Interactive rendering | The EC2 GPU instance | A session keeps the image in GPU memory between pictures, so it needs a machine that stays up. |
| Filters while looking | The same instance's CPUs | Same data, same tunnel, no second machine. 8 vCPUs suit Gaussian. Frangi will be slow. |
| Filters over a whole volume | AWS Batch, on CPU machines, later | One array job runs 2 to 10,000 copies, each given its number [docs]: one box each. |

**Corrections to that plan:**
- It lists reading private `s3://` data as adding `s3fs`. That is not enough: `http_url` turns every `s3://` address
  into a public web address before any reader is chosen (`volumes.py:60-63`) [code].
- **Quotas.** AWS's published default for G instances is 0 vCPUs [docs]. On 4 December the account had 0 for G and 32
  for CPU instances (`aws-processing.md`, step 0). I did not look at the current values. 32 is enough to try Batch,
  not for large volumes.
- Session Manager closes idle sessions after 20 minutes by default, 60 at most [docs]. Whether tunnel traffic counts as
  activity is unclear, and users report tunnels dying after hours. The connect command must reconnect by itself.
- On AWS the services must run with an allowed-source list, and the instance must require version 2 of its metadata
  service. Otherwise a page could ask the runner to fetch the instance's own keys [assumed; standard AWS advice].

## 6. Security

**What listens where.** The runner and its services listen on 127.0.0.1 [code]. That keeps out other computers. **It
does not keep out other people on the same computer**, which matters on login and compute nodes.

**A fault to fix first: the tunnel can hand your token to someone else's program.** It accepts any web answer on the
port as "a runner", then sends the token to it (`tunnel.py:253-258`, `327-331`). I put a different program on the
port. It received the token, and only then did the tunnel report that it was not a runner [tested]. On a shared node,
anyone who takes port 8765 first gets it.
- Fix on shared computers: the private socket in section 4.4.
- Fix everywhere: the runner first proves it knows the token, by answering a random question with it, and only then is
  the token sent.

**What a page may ask a runner to do today** [code]:
- run the known kinds of job (never a command of its own),
- read, serve and write files under the runner's folders,
- open render sessions, and through them fetch any web address the computer can reach, unless `--allow-source` is set.

**Who can ask:** anything holding the token. It is in the browser's storage, and `docs/dev/security.md:77-91` says any
script on the app's address can read it, including plugins added from a URL. All GitHub Pages sites of one organisation
share one address [assumed from how Pages works], so another of its sites could read it too.

**Rules for the new parts:**
1. Python written by a user runs on a remote computer only with `--allow-code`, given when the runner is started. The
   page cannot turn it on. It would otherwise make a stolen token enough to run anything as you.
2. Every cluster job and AWS start gets a new token, which dies with it.
3. The runner's folders are the data folders, never the whole home folder.
4. Cloud keys are never put in a pipeline or an address.
5. The page cannot submit a cluster job or start an instance until you decide it may.

## 7. What you would hit first

Ranked by how much each blocks the goal.

| | Problem | Status |
|---|---|---|
| 1 | Image filters cannot run on any other computer. | Missing [code] |
| 2 | An image on the workstation's own disk cannot be viewed and rendered through the tunnel: the address sent works only on your computer. The tests cannot show this, since both ends of their stand-in SSH are one machine. | Broken [code] |
| 3 | The runner labels every Zarr it serves as `zarr-vectors`, an OME-Zarr image too (`runner/ngplatform_runner/server.py:208`). | Broken [tested]; what the viewer then shows is untested |
| 4 | A filtered image cannot be rendered on another computer: it exists only in the tab. | Missing [code] |
| 5 | Private images cannot be rendered elsewhere, and a refused read can look like an empty image. | Missing [code] |
| 6 | On a cluster everything is by hand, and the shared home folder, fixed port and home caches get in the way. | Fragile [code] |
| 7 | The token can go to the wrong program. | Broken [tested] |
| 8 | Real SSH, a jump through a login node, and a real cluster are in no test. The runner's remote, tunnel and server tests pass here (43 passed, 2 skipped), with SSH imitated. | Untested |
| 9 | Chrome asks before a public site may reach `localhost` (from version 142 [docs]). If refused, nothing connects. | Untested here |

## 8. Build order

Each step is useful alone. Each ends with a check.

| | Step | What you can do after it | Check |
|---|---|---|---|
| 1 | **Repair the workstation path.** Turn an address into what the remote computer can read (rows 1, 2 and 6 of the table in 4.2); label OME-Zarr images correctly; report refused reads; prove the runner before sending the token. | View and render an image on the workstation's own disk. | A test with *different* ports at each end and the remote side unable to reach the local one. The program that caught the token gets nothing. A 403 gives a message. Then one real run on your workstation. |
| 2 | **Filter service, and Compute on in Filters.** Memory cache, several processes, source and code rules, cancel. | Filter on the workstation and see it as you browse. | Same values as the browser engine for each step, including chunk edges. `/etc` and foreign Python refused. Scrolling away stops the work. Time to fill one slice, browser against workstation, for Gaussian and Frangi. |
| 3 | **Render filtered images** through the filter service beside the renderer. | Filter, then path-trace the result. | The render of a filtered image matches the render of the same result saved first. |
| 4 | **Disk cache, and whole-volume filters as a runner job**, in boxes, packed, able to continue. | Keep results; filter a whole image once. | Restart the runner: no recomputing. Stop a job half way and continue: same bytes as one run. |
| 5 | **Cluster start.** Script writing with `--dry-run` first, then the container, then submission with your yes. | One command to a running cluster GPU. | Script text checked for both scheduler types against a stand-in scheduler. Then, with your approval each time: one short real job for render and filter, a wall-time end, an idle stop. |
| 6 | **Whole-volume filters as many cluster jobs.** | Filter volumes too large for one machine. | A small volume in 8 boxes equals the same volume in one. |
| 7 | **Private images** on remote computers. | Render and filter private data. | A private store opens with permission and gives a clear refusal without it. |
| 8 | **AWS**, following `aws-processing.md`, with `filters` added; Batch after that. | The same, on AWS. | That plan's checks, plus steps 1 to 3 repeated against the instance. |

Do step 1 first even though filters are the larger gap: filters need the same address rules.

### What was built (steps 1 and 2)

| Part | Where |
|---|---|
| What an address means on the remote computer, `--same-as` | `runner/ngplatform_runner/sources.py` |
| The runner proves itself before the token is sent | `GET /proof` in `server.py`, `proves_itself` in `tunnel.py` |
| Refused reads reported; OME-Zarr labelled as such | `runner/ngplatform_render/volumes.py`, `server.py`; `runner/ngplatform_runner/paths.py` |
| The filter service | `runner/ngplatform_filters/` |
| Compute on | `src/virtual/compute_host.ts`, `computed.ts`, `plugins/filters/plugin.ts` |
| Layers open again when their computer returns | `src/engine/kept.ts`, `src/ui/shell.ts` |

Checked on this machine only, with a second runner on another port standing in for a workstation:

- Values against the browser engine: Gaussian, difference of Gaussians, threshold with opening, and median identical
  in every byte; Frangi differs by at most 1e-7.
- Frangi on 25 pieces, nothing kept: 12.3 s through the service (12 processes), about 36 s in the browser, both on this
  machine while it was busy.
- `/etc`, other Python, and addresses of the browser's computer are refused. Scrolling away stops the work.
- The computer stopped and started again: the error is shown, and the layer comes back.

- Over real SSH, 22 December, with this machine logging in to itself: `tunnel --start-remote` starts the runner, proves
  it and pairs; a public Human Organ Atlas scan (I74, 20 µm) is filtered through it; with the connection broken, the
  tunnel and the filtered layer come back by themselves. This found that `--start-remote` hung under bash, and that its
  log showed the token to other users. Both are fixed.

**Step 5, its first part, is built (22 December):** `cluster start NAME --dry-run` (`runner/ngplatform_runner/cluster.py`)
prints the `qsub` job script, with a folder, a token and a private socket for each job. The script has run here under bash, with the scheduler's signals sent by hand; no scheduler has seen it.
Submitting, following the queue, and the page's *queued* are not built.

**The private socket and the end time are built (22 December):** `--socket PATH` on the runner, `--remote-socket PATH` on
the tunnel, and `--stop-at TIME`, which the page shows and warns of 10 minutes before. Checked with real OpenSSH on this
machine; whether the cluster's nodes allow forwarding to a socket is not known.

**Stopping when idle is built (22 December):** `--idle-stop 0:30:00` on any runner, and `idle_stop` in a cluster's
settings (30 minutes unless changed). An open view that nobody moves does not count as use, or a tab left open overnight
would hold the GPU; section 4.4 had said an open session would. A job, still, movie or splat does. The page says so in
the last five minutes.

**Not checked:** a second computer, a slow connection, a GPU render of an image opened this way, and a cluster.

**A risk that remains.** On a shared computer, if your runner stops while the page is paired, another user's program
could take its port, and the page would send it the token. The proof covers only the `tunnel` command. The private
socket closes this; the cluster script uses it, a workstation runner only when started with `--socket`.

## 9. Decisions only you can make

| | Decision | My recommendation |
|---|---|---|
| 1 | May Python you write in Filters run on the workstation, the cluster, AWS? | Workstation yes, with `--allow-code`. Cluster and AWS no, to begin with. |
| 2 | May the page itself submit cluster jobs or start AWS, or only a command you type? | Only a command, with a yes each time. |
| 3 | Which scheduler first, and which GPU type and wall time by default? | The one you use now; 4 hours. |
| 4 | Where may the cluster keep results, and how much? | Scratch for the cache; project storage only for whole-volume results. |
| 5 | How long idle before a cluster job or instance stops? | 30 minutes, as in the AWS plan. |
| 6 | How do private images reach a remote computer: its own permission, or short-lived keys sent by the page? | Its own permission. Keys from the page only if that is not possible. |
| 7 | Should the app move to a web address no other site shares? | Yes, before others use runners with private data. |
| 8 | AWS: the paid plan (cannot be undone), the GPU quota request (8 vCPUs), who may use it, where outputs go. | As in `aws-processing.md`. Ask for the quota early: it needs AWS's approval. |

**Questions for the cluster's administrators:** may you `ssh` to a node while your job runs on it; is forwarding to a
socket allowed; do compute nodes reach the internet, directly or by proxy; which containers are allowed; how large and
how long-lived is scratch?

## What was not checked

- Anything on a real remote computer, cluster or AWS account, including current quota and prices.
- GPU rendering, and anything in a browser.
- chunkmirage's server with real images, over a slow connection, or with its worker processes. My tests used random
  values, so compressed sizes (0.5 to 0.75 MB a chunk) are not typical.
- Its median, morphology and threshold steps against the browser engine.

Public documentation used:
[ssh(1)](https://man.openbsd.org/ssh.1),
[Chrome local network access](https://developer.chrome.com/blog/local-network-access),
[EC2 quotas](https://docs.aws.amazon.com/ec2/latest/instancetypes/ec2-instance-quotas.html),
[Session Manager](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager.html) and its
[idle timeout](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-preferences-timeout.html),
[Batch array jobs](https://docs.aws.amazon.com/batch/latest/userguide/array_jobs.html),
[a report of tunnels ending](https://repost.aws/questions/QUCtP6EpYARgCPY86nT0YMxw/ssm-port-forwarding-tunnel-silently-dies-after-hours-plugin-fails-to-reconnect-after-periodic-websocket-recycling).
