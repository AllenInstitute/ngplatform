"""``python -m ngplatform_runner cluster movie NAME PLAN --parts N --dry-run``: the job script that renders a movie.

One array job (``qsub -t 1-N``): each task renders its part of the movie's frames on a GPU of its own, and keeps each
frame in one shared folder as it is drawn. A task that its wall time stops loses only the frame it was drawing; the
same script submitted again draws what is missing. ``python -m ngplatform_render.movie join FOLDER`` then makes the
MP4.

As ``cluster start``, it writes the script and prints it. **It submits nothing and contacts nothing.** NAME is the
same settings file. PLAN is a movie plan (Save plan in the app's Movie card): the script holds it, so there is one
file to copy.
"""

from __future__ import annotations

import json
import re
import shlex
from typing import Any

from .cluster import WARNING, Settings, SettingsError, _folder
from .idle import clock

#: Grid Engine's own limit on the tasks of an array is usually 75,000; more than this is a mistake.
MOST_PARTS = 1000


def read(path: str) -> tuple[dict[str, Any], dict[str, Any]]:
    """The plan, and what it makes (frames, width, height, samples...), checked as the render computer will."""
    try:
        from ngplatform_render import movie, server
    except ImportError as e:
        raise SettingsError(f"checking a movie plan needs the render packages here too ({e.name} is missing): pip install './runner[render]'") from e
    try:
        plan = movie.read_plan(path)
        plan = {**plan, "movie": {**(plan.get("movie") or {}), "format": "png"}}
        made = server.movie_plan(movie.plan_request(plan), None)
        server.session_spec(json.loads(json.dumps(plan["scene"])))
    except (ValueError, server.BadRequest) as e:
        raise SettingsError(str(e)) from e
    for url in stores(plan):
        if "?" in url or re.search(r"//[^/]*@", url):
            raise SettingsError("an address in the plan has a sign-in or a query in it, which the job script would keep for others to read: use a plain address")
    return plan, {**made, "name": movie.file_name(plan)}


def stores(plan: dict[str, Any]) -> list[str]:
    return [str(plan["scene"][k]["url"]) for k in ("volume", "labels", "objects") if (plan["scene"].get(k) or {}).get("url")]


def frames_at(s: Settings, name: str) -> str:
    return f"{s.state}/movies/{name}"


def job_script(s: Settings, plan: dict[str, Any], made: dict[str, Any], parts: int, at_once: int = 0, streaming: float = 0.0, disk_cache: int = 50) -> str:
    """The whole job script."""
    q = shlex.quote
    name = made["name"]
    if not 1 <= parts <= min(MOST_PARTS, made["frames"]):
        raise SettingsError(f"a movie of {made['frames']} frames is 1 to {min(MOST_PARTS, made['frames'])} parts, not {parts}")
    if at_once < 0 or disk_cache < 1 or streaming < 0:
        raise SettingsError("--at-once, --streaming and --disk-cache are not below 0")
    frames = _folder("the frames' folder", frames_at(s, name))
    # What the job reads from the cluster's own disks must be bound into a container.
    local = [_folder("a store of the plan", u.removeprefix("file://")) for u in stores(plan) if "://" not in u or u.startswith("file://")]
    if s.container:
        binds = dict.fromkeys([*s.folders, s.source, s.state, *local])
        bound = " ".join("-B " + q(b + ":" + b) for b in binds)
        start = f'"$CONTAINER" exec --nv {bound} -B "$SCRATCH:$SCRATCH" {q(s.container)} {q(s.python)}'
        find = 'CONTAINER=$(command -v apptainer || command -v singularity) || fail "neither apptainer nor singularity is on this node"\n'
    else:
        start, find = q(s.python), ""
    disk = q(s.scratch) if s.scratch else '"${TMPDIR:-/tmp}"'
    needed = " ".join(q(p) for p in [f"{s.source}/runner/ngplatform_render", *([s.container] if s.container else [s.python]), *local])
    lines = [f"#$ {r}" for r in s.resources] + ([f"#$ -tc {at_once}"] if at_once else [])
    setup = "\n".join(["", "# Yours, from the settings.", *s.setup]) + "\n" if s.setup else ""
    return f"""#!/bin/bash
# The movie {name}: {made["frames"]} frames of {made["width"]} x {made["height"]}, {made["samples"]} samples a pixel, in {parts} part{"s" if parts > 1 else ""} on {s.name}.
# Written by: python -m ngplatform_runner cluster movie {s.name} PLAN --parts {parts} --dry-run
#
# Each task draws its part on a GPU of its own. Submitted again, it draws only the frames that are missing.
#$ -N ngp-movie
#$ -S /bin/bash
#$ -j y
#$ -o {s.state}/$JOB_NAME.$JOB_ID.$TASK_ID.log
#$ -wd {s.state}
#$ -t 1-{parts}
{chr(10).join(lines)}
# A warning (SIGUSR1) {WARNING // 60} minutes before the end; SIGUSR2 before a qdel.
#$ -l h_rt={clock(s.wall_time)},s_rt={clock(s.wall_time - WARNING)}
#$ -notify

set -uo pipefail
fail() {{ echo "error: $*" >&2; exit 1; }}
PART=${{SGE_TASK_ID:-1}}
{setup}
for path in {needed}; do
  [ -e "$path" ] || fail "$path is not there on $(hostname)"
done
{find}
# What is read of the image is kept on the node's own disk, and goes with the job.
SCRATCH=$(mktemp -d {disk}/ngplatform.XXXXXXXX) || fail "could not make a folder on the node's disk"
trap 'rm -rf "$SCRATCH"' EXIT
export NGP_RENDER_CACHE="$SCRATCH/render-cache" NGP_STREAM_DISK_CACHE="$SCRATCH/chunks" NGP_STREAM_DISK_CACHE_GB={disk_cache}
export TMPDIR="$SCRATCH" PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 OMP_NUM_THREADS={s.cores} OPENBLAS_NUM_THREADS={s.cores}

cat > "$SCRATCH/plan.json" <<'NGPLATFORM_PLAN' || fail "could not write the plan"
{json.dumps(plan, indent=1)}
NGPLATFORM_PLAN

PID=
stop() {{ echo "stopping: $1, $(date -u +%H:%M:%S) GMT"; [ -n "$PID" ] && kill -TERM "$PID" 2>/dev/null; }}
trap 'stop "the wall time is near"' USR1
trap 'stop "asked to by the scheduler"' USR2 TERM

echo "part $PART of {parts} on $(hostname), $(date -u '+%Y-%m-%d %H:%M:%S') GMT"
cd {q(s.source + "/runner")} || fail "no runner folder"

# The scheduler's warnings go to the whole job: the render leaves them to this script, which stops it.
(
  trap '' USR1 USR2
  exec {start} -m ngplatform_render.movie render "$SCRATCH/plan.json" \\
    --into {q(frames)} --part "$PART/{parts}" --streaming {streaming:g}
) < /dev/null &
PID=$!

# A signal ends "wait" early: wait again until the render has gone.
wait "$PID"; CODE=$?
while kill -0 "$PID" 2>/dev/null; do wait "$PID"; CODE=$?; done
echo "part $PART ended (exit code $CODE), $(date -u +%H:%M:%S) GMT"
exit "$CODE"
"""


def notes(s: Settings, plan: dict[str, Any], made: dict[str, Any], parts: int) -> str:
    """What the script expects, and what to do with it, for the person."""
    each = -(-made["frames"] // parts)
    reads = "\n".join(f"  {u}" for u in stores(plan))
    away = [u for u in stores(plan) if "://" in u and not u.startswith("file://")]
    net = "\nSome are on the internet: check first that a GPU node can reach them, for on some clusters it cannot." if away else ""
    one = "Try one part first: qsub -t 1 SCRIPT. Its log has a line a frame, with the seconds it took." if parts > 1 else "Submit it with: qsub SCRIPT. Its log has a line a frame, with the seconds it took."
    rest = f"\nThen the others: qsub -t {"2" if parts == 2 else f"2-{parts}"} SCRIPT" if parts > 1 else ""
    return f"""
Nothing was submitted, and {s.login} was not contacted.

{made["frames"]} frames in {parts} part{"s" if parts > 1 else ""}: at most {each} frames a GPU, within {clock(s.wall_time)} each. How long a frame takes there is not known yet.
{one}{rest}

Before it can run, on the cluster:
  {s.state} exists (Grid Engine opens the logs there before the script starts)
  {s.source} holds a copy of the ngplatform source, with vendor/chunkmirage
  {s.container or s.python} has the packages: pip install './runner[render]'
It reads:
{reads}{net}

The frames go into {frames_at(s, made["name"])}. A part that runs out of time keeps them: submit it again to go on.
When all are drawn, on a computer with ffmpeg (no GPU is needed):
  python -m ngplatform_render.movie join {shlex.quote(frames_at(s, made["name"]))}"""


def main(settings: Settings, args: Any) -> tuple[str, str]:
    """The script and the notes."""
    plan, made = read(args.plan)
    return job_script(settings, plan, made, args.parts, args.at_once, args.streaming, args.disk_cache), notes(settings, plan, made, args.parts)
