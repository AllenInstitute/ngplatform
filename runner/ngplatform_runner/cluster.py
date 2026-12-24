"""``python -m ngplatform_runner cluster start NAME --dry-run``: the job script that runs the runner on a cluster node.

It writes the script for Grid Engine (``qsub``) and prints it.  **It submits
nothing and contacts nothing**: submitting, and following a job, are not
built yet (plans/compute-deployment.md, section 4.4).

NAME is a settings file of yours, ``~/.config/ngplatform/clusters/NAME.ini``
(``cluster example`` prints one to start from).  What the scheduler wants
differs from cluster to cluster, so its resource lines are given as you would
write them in a job script of your own.

The job starts the runner on a socket (private_socket.py), which only your
account can open, with a folder and a token of its own, and writes
``connection.json`` there: the node, the socket, and when the runner stops.  The token goes when the job ends.
Standard library only.
"""

from __future__ import annotations

import argparse
import configparser
import os
import re
import shlex
import sys
from dataclasses import dataclass, field
from pathlib import Path

from .idle import clock, seconds

SETTINGS = "~/.config/ngplatform/clusters"
SERVICES = {"filters": "ngplatform_filters.server", "render": "ngplatform_render.server"}
#: Seconds between the scheduler's warning (its soft limit) and the end: to stop the runner and clear up.
WARNING = 120
SHORTEST = 600
#: Set here, so not among the resource lines.
OURS = {"-N", "-o", "-e", "-j", "-S", "-wd", "-cwd", "-notify", "-t", "-v", "-V"}

EXAMPLE = """\
# Settings of one cluster, for: python -m ngplatform_runner cluster start NAME --dry-run
# Save as ~/.config/ngplatform/clusters/NAME.ini. Folders are on the cluster, with their full paths.
[cluster]
# How you reach its login node with ssh.
login = me@login.cluster
# Only sge (qsub) so far.
scheduler = sge
# The job ends then, whatever it is doing.
wall_time = 4:00:00
# It ends sooner, and frees the GPU, after this long without use. Empty: only at the wall time.
idle_stop = 0:30:00
# What the job asks for, one option a line, as in a job script of your own.
resources =
    -l gpu=true
    -pe gpu 1
    -l tmem=32G

# A copy of the ngplatform source (its runner/ and vendor/ folders are used).
source = /project/ngplatform
# The Python that has the runner's packages: pip install './runner[filters,render]'
python = /project/env/bin/python
# Optional: a container (.sif) that `python` is inside.
container =
# Where each job keeps its folder: its log, its token, its results.
state = /project/ngplatform-jobs
# The data folders the runner may read and write, one a line. Not your whole home folder.
folders =
    /project/data

# filters, render, or both.
services = filters, render
# Processor cores the job may use: no more than the resources above give it.
cores = 4
# Optional: a folder on the node's own disk for the render cache. Empty: the job's own ($TMPDIR).
scratch =
# Optional: shell lines run first, such as: module load python
setup =
# The port on your own computer the browser will use.
local_port = 7000
"""


class SettingsError(ValueError):
    pass


@dataclass
class Settings:
    name: str
    login: str
    wall_time: int
    resources: list[str]
    source: str
    python: str
    state: str
    folders: list[str]
    services: list[str]
    cores: int = 4
    container: str = ""
    scratch: str = ""
    setup: list[str] = field(default_factory=list)
    local_port: int = 7000
    #: Seconds; 0 is never.
    idle_stop: int = 1800


def _lines(text: str) -> list[str]:
    return [line.strip() for line in text.splitlines() if line.strip()]


def _folder(key: str, text: str) -> str:
    """A full path; no spaces or odd letters, which Grid Engine's own lines cannot quote."""
    if not re.match(r"^/[\w./@+=,-]*$", text) or ".." in text.split("/"):
        raise SettingsError(f"{key} is a full path on the cluster, without spaces, ~ or .. (not {text!r})")
    return text.rstrip("/") or "/"


def read_settings(name: str, text: str) -> Settings:
    parser = configparser.ConfigParser(interpolation=None, strict=True)
    try:
        parser.read_string(text)
        given = dict(parser["cluster"])
    except KeyError:
        raise SettingsError("the settings have no [cluster] section") from None
    except configparser.Error as e:
        raise SettingsError(str(e).splitlines()[0]) from e
    known = set(_known())
    unknown = sorted(set(given) - known)
    if unknown:
        raise SettingsError(f"unknown settings: {', '.join(unknown)} (known: {', '.join(sorted(known))})")
    missing = [k for k in ("login", "wall_time", "resources", "source", "python", "state", "folders") if not given.get(k, "").strip()]
    if missing:
        raise SettingsError(f"missing settings: {', '.join(missing)}")
    if not re.match(r"^[A-Za-z0-9][\w.-]{0,40}$", name):
        raise SettingsError(f"the cluster's name is letters, digits, . _ and - (not {name!r})")
    if not re.match(r"^(?:[\w.-]+@)?[A-Za-z0-9][\w.-]*$", given["login"].strip()):
        raise SettingsError(f"login is what you give to ssh, such as me@login.cluster (not {given['login']!r})")
    scheduler = given.get("scheduler", "sge").strip().lower()
    if scheduler != "sge":
        raise SettingsError(f"only the sge scheduler (qsub) is built so far, not {scheduler}")
    given.setdefault("idle_stop", "0:30:00")
    try:
        wall, idle = (seconds(given[k], k) if given[k].strip() else 0 for k in ("wall_time", "idle_stop"))
    except ValueError as e:
        raise SettingsError(str(e)) from e
    if wall < SHORTEST:
        raise SettingsError(f"wall_time is at least {clock(SHORTEST)}")
    if 0 < idle < 60:
        raise SettingsError("idle_stop is at least 0:01:00, or empty for never")
    resources = _lines(given["resources"])
    for line in resources:
        try:
            words = shlex.split(line)
        except ValueError as e:
            raise SettingsError(f"resources: {line!r}: {e}") from e
        if not words[0].startswith("-"):
            raise SettingsError(f"resources: each line is one qsub option, such as -l tmem=32G (not {line!r})")
        if words[0] in OURS or re.search(r"\b[hs]_rt=", line):
            raise SettingsError(f"resources: {line!r} is set from the other settings (the time from wall_time)")
    services = [s.strip() for s in re.split(r"[,\s]+", given.get("services", "filters, render")) if s.strip()]
    if not services or any(s not in SERVICES for s in services) or len(set(services)) != len(services):
        raise SettingsError(f"services is one or both of {', '.join(SERVICES)}")
    try:
        cores, port = int(given.get("cores") or 4), int(given.get("local_port") or 7000)
    except ValueError as e:
        raise SettingsError(f"cores and local_port are whole numbers ({e})") from e
    if not (1 <= cores <= 1024 and 1024 <= port <= 65535):
        raise SettingsError("cores is 1 to 1024, and local_port 1024 to 65535")
    folders = [_folder("folders", f) for f in _lines(given["folders"])]
    if "/" in folders:
        raise SettingsError("folders are your data folders, not the whole computer")
    optional = {k: _folder(k, given[k].strip()) for k in ("container", "scratch") if given.get(k, "").strip()}
    return Settings(
        name=name, login=given["login"].strip(), wall_time=wall, resources=resources, folders=folders, services=services, cores=cores, local_port=port, idle_stop=idle,
        source=_folder("source", given["source"].strip()), python=_folder("python", given["python"].strip()), state=_folder("state", given["state"].strip()),
        setup=_lines(given.get("setup", "")), **optional,
    )  # fmt: skip


def _known() -> list[str]:
    parser = configparser.ConfigParser(interpolation=None)
    parser.read_string(EXAMPLE)
    return list(parser["cluster"])


def job_script(s: Settings, app: str | None = None) -> str:
    """The whole job script."""
    q = shlex.quote
    services = []
    for name in s.services:
        # In a job, the machine's cores are not all the job's: both numbers are given.
        limits = f" --threads {s.cores} --processes {s.cores}" if name == "filters" else ""
        services.append(f"{name}={s.python} -m {SERVICES[name]}{limits}")
    runner = ["-m", "ngplatform_runner", *(x for f in s.folders for x in ("--root", f)), "--public-url", f"http://localhost:{s.local_port}",
              *(["--idle-stop", clock(s.idle_stop)] if s.idle_stop else []), *(["--app", app] if app else []), *(x for v in services for x in ("--service", v))]  # fmt: skip
    if s.container:
        binds = dict.fromkeys([*s.folders, s.source, s.state])
        bound = " ".join("-B " + q(b + ":" + b) for b in binds)
        start = f'"$CONTAINER" exec --nv {bound} -B "$SCRATCH:$SCRATCH" {q(s.container)} {q(s.python)}'
        find = """CONTAINER=$(command -v apptainer || command -v singularity) || fail "neither apptainer nor singularity is on this node"
"""
    else:
        start, find = q(s.python), ""
    disk = q(s.scratch) if s.scratch else '"${TMPDIR:-/tmp}"'
    needed = " ".join(q(p) for p in [f"{s.source}/runner/ngplatform_runner", *([s.container] if s.container else [s.python]), *s.folders])
    lines = [f"#$ {r}" for r in s.resources]
    setup = "\n".join(["", "# Yours, from the settings.", *s.setup]) + "\n" if s.setup else ""
    command = " \\\n    ".join([f'exec {start} -m ngplatform_runner --state-dir "$RUN" --socket "$SOCKET" --stop-at "$ENDS"', *_pairs(runner[2:])])
    return f"""#!/bin/bash
# The ngplatform runner ({", ".join(s.services)}) on a node of {s.name}.
# Written by: python -m ngplatform_runner cluster start {s.name} --dry-run
#
# What it asks the scheduler for: from the settings' resources and wall_time.
#$ -N ngplatform
#$ -S /bin/bash
#$ -j y
#$ -o {s.state}/$JOB_NAME.$JOB_ID.log
#$ -wd {s.state}
{chr(10).join(lines)}
# A warning (SIGUSR1) {WARNING // 60} minutes before the end; SIGUSR2 before a qdel.
#$ -l h_rt={clock(s.wall_time)},s_rt={clock(s.wall_time - WARNING)}
#$ -notify

set -uo pipefail
fail() {{ echo "error: $*" >&2; exit 1; }}
# The runner stops then, {WARNING // 60} minutes before the job must end, whether or not the scheduler warns.
ENDS=$(( $(date +%s) + {s.wall_time - WARNING} ))
{setup}
for path in {needed}; do
  [ -e "$path" ] || fail "$path is not there on $(hostname)"
done
{find}
# This job's own folder, for your account only: its token, its log, its results.
RUN={q(s.state)}/job-$JOB_ID
(umask 077; mkdir "$RUN") || fail "could not make $RUN"
# The render cache and the runner's socket, on the node's own disk, for your account only.
SCRATCH=$(mktemp -d {disk}/ngplatform.XXXXXXXX) || fail "could not make a folder on the node's disk"
SOCKET="$SCRATCH/runner"

PID=
clear_up() {{
  rm -f "$RUN/connection.json" "$RUN/token"   # the token ends with the job
  rm -rf "$SCRATCH"
}}
trap clear_up EXIT
stop() {{ echo "stopping: $1, $(date -u +%H:%M:%S) GMT"; [ -n "$PID" ] && kill -TERM "$PID" 2>/dev/null; }}
trap 'stop "the wall time is near"' USR1
trap 'stop "asked to by the scheduler"' USR2 TERM

export NGP_RENDER_CACHE="$SCRATCH/render-cache" PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
export OMP_NUM_THREADS={s.cores} OPENBLAS_NUM_THREADS={s.cores}
cd {q(s.source + "/runner")} || fail "no runner folder"

# The scheduler's warnings go to the whole job: the runner leaves them to this script, which stops it.
(
  trap '' USR1 USR2
  {command}
) > "$RUN/runner.log" 2>&1 < /dev/null &
PID=$!

# Once it listens, say where, and until when.
UP=
for _ in $(seq 180); do
  grep -q ' listening on ' "$RUN/runner.log" && UP=1 && break
  kill -0 "$PID" 2>/dev/null || break
  sleep 1
done
if [ -n "$UP" ]; then
  printf '{{"job": "%s", "host": "%s", "socket": "%s", "stateDir": "%s", "ends": %s}}\\n' \\
    "$JOB_ID" "$(hostname -f)" "$SOCKET" "$RUN" "$ENDS" > "$RUN/connection.part"
  mv "$RUN/connection.part" "$RUN/connection.json"
  echo "the runner is on $(hostname -f) until $(date -u -d "@$ENDS" '+%Y-%m-%d %H:%M') GMT"
else
  echo "error: the runner did not start; its log ($RUN/runner.log) ends:" >&2
  tail -n 20 "$RUN/runner.log" | sed 's/token[=:].*/token .../' >&2
  kill -TERM "$PID" 2>/dev/null
fi

# A signal ends "wait" early: wait again until the runner has gone.
wait "$PID"; CODE=$?
while kill -0 "$PID" 2>/dev/null; do wait "$PID"; CODE=$?; done
echo "the runner ended (exit code $CODE), $(date -u +%H:%M:%S) GMT"
[ -n "$UP" ] || exit 1
exit "$CODE"
"""


def _pairs(words: list[str]) -> list[str]:
    """Options with their values, a line each."""
    return [f"{a} {shlex.quote(b)}" for a, b in zip(words[::2], words[1::2])]


def notes(s: Settings) -> str:
    """What the script expects, and what to do with it, for the person."""
    q = shlex.quote
    run = f"{s.state}/job-JOB"
    idle = f", or after {clock(s.idle_stop)} without use (also when nobody has connected yet)" if s.idle_stop else ". It does not stop when nobody uses it: idle_stop is empty"
    return f"""
Nothing was submitted, and {s.login} was not contacted.

Before it can run, on the cluster:
  {s.state} exists (Grid Engine opens the log there before the script starts)
  {s.source} holds a copy of the ngplatform source, with vendor/chunkmirage
  {s.container or s.python} has the packages: pip install './runner[{",".join(s.services)}]'
  the resource lines give at least {s.cores} core{"s" if s.cores > 1 else ""}

Once a job of it runs, {run}/connection.json names its NODE and SOCKET. Then, on your own computer:
  python -m ngplatform_runner tunnel NODE --jump {q(s.login)} --remote-socket SOCKET --local-port {s.local_port} --state-dir {run}
This needs the cluster to let you ssh to a node your job is on, and to forward to a socket there.

The runner stops {WARNING // 60} minutes before the job's {clock(s.wall_time)} are over, or with qdel{idle}."""


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="python -m ngplatform_runner cluster", description="The job script that runs the ngplatform runner on a cluster node.")
    sub = p.add_subparsers(dest="what", required=True)
    start = sub.add_parser("start", help="write the job script for a cluster")
    start.add_argument("name", metavar="NAME", help=f"the cluster's settings: {SETTINGS}/NAME.ini, or the path of a file")
    start.add_argument("--dry-run", action="store_true", help="print the script; submit nothing (submitting is not built yet)")
    start.add_argument("--app", help="the app's address, when it is not the public site")
    film = sub.add_parser("movie", help="write the job script that renders a movie plan, in parts on several GPUs")
    film.add_argument("name", metavar="NAME", help="the cluster's settings, as for start")
    film.add_argument("plan", metavar="PLAN", help="the movie plan (Save plan in the app's Movie card), on this computer")
    film.add_argument("--parts", type=int, default=1, metavar="N", help="the GPUs to share the frames between (default 1)")
    film.add_argument("--at-once", type=int, default=0, metavar="M", help="at most this many parts running at a time (default: as many as the cluster gives)")
    film.add_argument("--streaming", type=float, default=0.0, metavar="GB", help="GPU memory for the finer levels (default: a share of what is free)")
    film.add_argument("--disk-cache", type=int, default=50, metavar="GB", help="room on the node's own disk for what is read (default 50)")
    film.add_argument("--dry-run", action="store_true", help="print the script; submit nothing (submitting is not built yet)")
    sub.add_parser("example", help="print a settings file to start from")
    args = p.parse_args(argv)
    if args.what == "example":
        print(EXAMPLE, end="")
        return 0
    path = Path(args.name).expanduser() if args.name.endswith(".ini") else Path(SETTINGS).expanduser() / f"{args.name}.ini"
    if not args.dry_run:
        print("error: submitting is not built yet. Add --dry-run to see the job script; nothing was submitted", file=sys.stderr)
        return 2
    try:
        settings = read_settings(path.stem, path.read_text())
        if args.what == "movie":
            from . import movie_job

            script, said = movie_job.main(settings, args)
        else:
            script, said = job_script(settings, args.app), notes(settings)
    except OSError as e:
        print(f"error: cannot read {path}: {os.strerror(e.errno or 0)}. Start one with: python -m ngplatform_runner cluster example > {path}", file=sys.stderr)
        return 1
    except SettingsError as e:
        print(f"error: {path}: {e}", file=sys.stderr)
        return 1
    # The script alone on standard output, so that it can be kept in a file.
    print(script, end="")
    print(said, file=sys.stderr)
    return 0
