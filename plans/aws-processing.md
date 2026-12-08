# AWS as a processing backend: plan

*Written 2026-12-04. Plan only: nothing here is built or created in AWS yet.*

The three jobs to run on AWS for a pilot:

1. **Filtering analysis**: a whole tractogram filtered by a group's regions and attributes, into a `.trk`, a
   Zarr Vectors store or a density map (the runner's `filter` and `density` jobs today).
2. **Movies from keyframes**: Anatomical rendering's path-traced movies (the render service's
   `POST /sessions/<id>/movies` today), and stills.
3. **Saved groups from regions**: a Filtering group written out as a store of its own, opened as a layer and
   kept for others (a `filter` job with a `store` output today, written on the computer it ran on).

## What exists, and what AWS changes

All three already run off the browser, on the **runner** (`runner/`): a small server on a computer of
yours, paired with the app in Settings › Compute, that runs known kinds of jobs (`filter`, `density`,
`convert`) and services beside it (`render`: the GPU path tracer, its sessions, stills, movies and
splats). A workstation is reached over an SSH tunnel (`python -m ngplatform_runner tunnel`). The app
speaks one API to every computer.

So AWS does not need a new backend: it needs **a computer of the same kind, in AWS**, plus the three
things a workstation has and a cloud machine lacks: the data next to it, a way for the browser to reach
it, and someone switching it off.

## Recommendation: one GPU instance running the runner, started when needed

| | |
|---|---|
| Machine | `g6.2xlarge` in eu-north-1: 8 vCPU, 32 GiB, one NVIDIA L4 (24 GB), **$1.04/h** on demand. `g6.xlarge` (4 vCPU, 16 GiB) is $0.85/h; `g6e.xlarge` (L40S, 48 GB, as much GPU memory as the RTX A6000) is $1.97/h, for volumes that do not fit 24 GB. |
| Software | The runner, the render service and zarr-vectors-tools, as on the workstation, on an AWS Deep Learning AMI (NVIDIA driver and CUDA included), with `ffmpeg`; set up by a script and saved as our own AMI. |
| Data in | S3, in the same region (no transfer cost): the bucket mounted read-only with Mountpoint for Amazon S3, so the runner's roots and the render service see the stores as folders; the render service also reads `s3://` directly with the instance's role. |
| Data out | Written to the instance's disk, then copied to S3 (`derived/` beside the input, see below), and opened in the app as `s3+aws://…`. |
| Reaching it | **Pilot: an SSM tunnel**, exactly like the SSH tunnel today: `aws ssm start-session` port forwarding from your computer to the runner's 127.0.0.1 port, with your AWS sign-in. The instance has no open ports and no SSH keys. |
| Switching off | The instance stops itself after 30 minutes with no job, session or request (the runner knows); Settings › Compute gets **Start** and **Stop**; an AWS Budgets alarm by email. Stopped, it costs only its disk. |
| Permissions | The instance role may read the bucket's `private/` (and `public/`) and write `…/derived/` only; nothing else. |

At the pilot's scale this is a few dollars a week: 20 hours of `g6.2xlarge` is $21, its 200 GB disk about
$16 a month, and S3 to the instance in the same region is free.

### Not chosen for the pilot

- **AWS Batch** (each job its own container on an instance started for it): no idle cost and many jobs at
  once, but no interactive render sessions (the live view, previews, keyframing), and a new job API and
  log plumbing in the app. The right next step once several people run jobs; the same container image
  serves both.
- **Lambda**: 15 minutes and no GPU; too short for whole-tractogram filters and useless for rendering.
- **SageMaker**: built for training and model endpoints, not for a long-lived service with its own API.
- **An open HTTPS address for the instance** for the pilot: needs a domain, a certificate and sign-in checked
  by the runner (phase 2 below). The tunnel needs none of that while only the owner uses it.

## The three jobs on it

### 1. Filtering analysis

- The input store is read from the Mountpoint folder (`/mnt/s3/private/A/…`); the job is the runner's
  `filter` or `density`, unchanged.
- New for AWS: the job's outputs are copied to S3 when it ends (`derived/<job-id>/` beside the input's
  folder) and its result lists the `s3+aws://` address, which the app opens as a layer.
- CPU-bound: the instance's 8 vCPUs, or, for the largest stores (S-21-46, about 420 M vertices), a CPU
  instance of its own (`c7i.8xlarge`, 32 vCPU, $1.53/h) started for the job. Measured in step 2.

### 2. Movies from keyframes

- The Anatomical rendering panel's Remote card connects to the AWS computer's render service as it does to
  the workstation's; keyframes, previews and movies are the same API.
- New for AWS: the render service reads private stores as `s3://` with the instance's role (it reads remote
  stores through fsspec: `s3fs` added), with `--allow-source s3://zarr-vectors-test-aws/`; the finished MP4
  is also copied to S3 and the app offers a share link (a signed link, a week at most).
- The data must be in S3: today's examples are read from Google Cloud Storage, and reading them from AWS
  costs Google's egress (about $0.12/GB) on every first read. Copy the pilot's volumes to S3 first.

### 3. Saved groups

- Filtering's group → the runner's `filter` job with a `store` output (and coarser `levels`), as on the
  workstation, then copied to S3 and opened as a layer: the group as a dataset of its own, kept and
  shareable by link, not only in this browser.
- Where it goes: `private/<folder>/derived/groups/<name>.zarrvectors/` for the pilot. Letting invited people
  save groups themselves is the "saving edits" step of `plans/aws-sign-in.md` (invitations that may write
  a folder's `derived/`), and the key service then also gives keys that may write there.

## Changes

| Where | What |
|---|---|
| `runner/ngplatform_runner` | An `upload` step after a job (`--output-to s3://bucket/prefix/`: copy, then put the `s3+aws://` address in the job's `outputs`); idle shutdown (`--stop-when-idle 30m`: no job, session or request); `tunnel --aws <instance>` (SSM port forwarding in place of `ssh -L`; starts the instance if it is stopped and waits for it). |
| `runner/ngplatform_render` | `s3://` sources through fsspec with the instance's credentials; MP4s and stills also copied to S3. |
| `tools/aws/` | `compute.yaml` (CloudFormation): the instance's role and profile, a security group with no inbound rules, the launch template, the Budgets alarm; `compute-image.sh` (the AMI: environment, runner, render service, Mountpoint, `ffmpeg`); `compute.sh start/stop/status`. |
| `src/ui` (Settings › Compute) | An AWS computer: state (stopped, starting, running, stops in N min), **Start**, **Stop**, its cost per hour; paired through the tunnel as a workstation is. |
| `plugins/track-filtering` | **Save group to AWS**: the group's job sent to the AWS computer with an S3 output, and the layer opened when it ends. |
| `plugins/anatomical-rendering` | Movies and stills: **Copy share link** when the result is in S3. |
| Docs | `docs/guide/local-jobs.md` (an AWS computer), `tools/aws/README.md`, `docs/dev/security.md` (the instance's role, the tunnel). |

## Steps

Each ends with checks. Nothing is created in AWS before step 0's decisions.

### Step 0: the account

1. **GPU quota.** The account's quota for GPU instances (*Running On-Demand G and VT instances*) is **0**
   (CPU instances: 32 vCPUs). Ask AWS for 8 vCPUs (one `g6.2xlarge`); approval can take a day or more.
2. **The account's plan.** Promotional credits (the $10k) apply only on the paid plan, and moving to it
   cannot be undone (noted 2026-12-03). A free-plan account may also be refused GPU instances. Your call.
3. Copy the pilot's data to S3: the S-21-46 and HCP-1065 stores and the SRB 2026a template (sizes and the
   one-off Google egress to be listed before copying).

**Checks**: the quota shows 8; a `g6.2xlarge` starts and stops in eu-north-1.

### Step 1: the image and the tunnel

**Checks**: from your laptop, `tunnel --aws` starts the instance, pairs the app, and Settings › Compute shows
its L4; a render session of SRB 2026a draws in the live view; frame times written here beside the A6000's.

### Step 2: filtering

**Checks**: a group on the private I80 copy filters to a store, which appears in `derived/` and opens as a
layer that matches the browser's own filtering of the same group; S-21-46 filtered whole, with its time
and cost written here (and whether a `c7i` is worth starting for it).

### Step 3: movies

**Checks**: a 10-second movie from four keyframes on SRB 2026a read from S3; its time and cost written here;
the share link plays in another browser; a preview while a movie renders stays responsive.

### Step 4: saved groups

**Checks**: **Save group to AWS** from Filtering ends as a layer; the link opens it on another computer
signed in as an invited reader of that folder.

### Step 5: switching off

**Checks**: idle 30 minutes → the instance stops by itself; **Start** from the app brings it back within
about two minutes; the Budgets alarm emails at a test threshold.

### Later: phase 2, for invited people

- An HTTPS address for the computer, with the Cognito ID token checked by the runner (the sign-in of
  `plans/aws-sign-in.md`), so invited people use it from the browser with no AWS sign-in of their own.
- Outputs per person (`derived/<email>/`), and invitations that may write (the "saving edits" plan).
- AWS Batch for queued filter and movie jobs (the same container), so several people's jobs run at once
  without one instance's queue.

## Open questions

1. **Paid plan and GPU quota** (step 0): needed before anything runs.
2. **Who uses it in the pilot**: you alone (the tunnel, as planned), or invited people from the start
   (phase 2 first: more work before the first job).
3. **GPU size**: L4 24 GB (`g6`) or L40S 48 GB (`g6e`, about twice the price). The render service's budget on
   the A6000 is about 38 GB; which volumes need more than 24 GB decides it.
4. **Spot instances** for movies and filters (roughly a third of the price, but AWS may take the machine
   back mid-job): not for the live view.
5. **Where outputs go**: `derived/` beside each input (as planned), or one `outputs/` folder per person.
6. **Idle time** before it stops itself: 30 minutes, or less.
