"""``python -m ngplatform_runner --root ~/data``: start the runner and print how to pair the app with it.

``python -m ngplatform_runner tunnel [user@]host``: from the computer the
browser is on, reach a runner on another computer over SSH (tunnel.py).

``python -m ngplatform_runner tools add NAME``: install an outside tool the
app may then offer (toolbox.py).
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
from pathlib import Path

from . import DEFAULT_APP, __version__, atlases
from .idle import clock, seconds
from .jobs import JobManager
from .kinds import kinds_for
from .own_account import private_folder
from .paths import Roots
from .private_socket import check_path
from .server import RunnerServer, public_netlocs
from .services import Services, parse_spec
from .sources import parse_same_as


def _token(state_dir: Path, new: bool) -> str:
    path = state_dir / "token"
    if not new and path.is_file():
        token = path.read_text().strip()
        if len(token) >= 32:
            return token
    token = secrets.token_urlsafe(32)
    # Made readable by its owner alone from the start (not written, then narrowed).
    try:
        path.unlink()
    except FileNotFoundError:
        pass
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(token + "\n")
    return token


def _tools_version(python: str) -> str | None:
    """zarr-vectors-tools' version in the Python jobs run with, or None when it is missing."""
    code = "import importlib.metadata as m, zarr_vectors_tools; print(m.version('zarr-vectors-tools'))"
    try:
        out = subprocess.run([python, "-c", code], capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return out.stdout.strip() if out.returncode == 0 else None


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else list(argv)
    if argv[:1] == ["tunnel"]:
        from .tunnel import main as tunnel_main

        return tunnel_main(argv[1:])
    if argv[:1] == ["cluster"]:
        from .cluster import main as cluster_main

        return cluster_main(argv[1:])
    if argv[:1] == ["tools"]:
        from .toolbox import main as tools_main

        return tools_main(argv[1:], sys.executable)
    p = argparse.ArgumentParser(
        prog="python -m ngplatform_runner",
        description="Runs zarr-vectors-tools jobs on this computer for ngplatform, and serves files under the roots to its viewer.",
    )
    p.add_argument("--root", action="append", default=[], metavar="FOLDER", help="a folder jobs may read and write, and the app may list (repeat for more); required")
    p.add_argument("--port", type=int, default=8765, help="port on 127.0.0.1 (default 8765; 0 picks a free one)")
    p.add_argument("--socket", metavar="PATH", help="listen on this file, which only your account can open, in place of a port: for a computer others use too. Reached with tunnel --remote-socket PATH; needs --public-url")
    p.add_argument("--state-dir", default=os.path.join("~", ".ngplatform-runner"), help="where the job list, logs and token are kept (default ~/.ngplatform-runner)")
    p.add_argument("--python", default=sys.executable, help="the Python jobs run with; it needs zarr-vectors-tools (default: this one)")
    p.add_argument("--max-jobs", type=int, default=2, help="jobs run at once; more wait in a queue (default 2)")
    p.add_argument("--allow-origin", action="append", default=[], metavar="ORIGIN", help="another site the app is served from (https://alleninstitute.github.io and localhost are allowed)")
    p.add_argument("--app", default=DEFAULT_APP, help=f"the app's address, for the pairing link (default {DEFAULT_APP})")
    p.add_argument("--public-url", metavar="URL", help="the address the browser reaches the runner at through a tunnel, such as http://localhost:7000 (ssh -L 7000:127.0.0.1:8765)")
    p.add_argument("--service", action="append", default=[], metavar="NAME=COMMAND", help="a program to run beside the runner, reached by the app at /svc/NAME/ (repeat for more)")
    p.add_argument("--same-as", action="append", default=[], metavar="ADDRESS=FOLDER", help="this computer has its own copy of the store (or stores) at a web, gs:// or s3:// address: services read the folder instead. It must be under a --root (repeat for more)")
    p.add_argument("--idle-stop", metavar="H:MM:SS", help="stop by itself after this long without use: no job, nothing read or sent (default: never). An open page alone is not use")
    p.add_argument("--stop-at", type=float, metavar="TIME", help="stop at this time, in seconds since 1970 (date +%%s), such as shortly before a cluster job ends. The app shows it")
    p.add_argument("--new-token", action="store_true", help="make a new pairing token (apps paired before must pair again)")
    p.add_argument("--test-kinds", action="store_true", help="also offer the 'sleep' job kind, for tests")
    p.add_argument("--version", action="version", version=f"ngplatform-runner {__version__}")
    args = p.parse_args(argv)
    if not args.root:
        p.error("give at least one --root FOLDER: jobs read and write only under the roots")
    try:
        # (The runner's own descriptions of BrainGlobe's atlases can be read too.)
        roots = Roots(args.root, read_only=[Path(os.path.expanduser(args.state_dir)) / atlases.VIEWS])
        public_netlocs(args.public_url)
        specs = [parse_spec(text) for text in args.service]
        idle_stop = seconds(args.idle_stop, "--idle-stop") if args.idle_stop else None
        if args.socket:
            check_path(args.socket)
            if not args.public_url:
                raise ValueError("--socket needs --public-url: a browser reaches a socket only through a tunnel (such as http://localhost:7000)")
        if args.stop_at is not None and args.stop_at <= time.time():
            raise ValueError("--stop-at is a time to come, in seconds since 1970")
        if idle_stop == 0:
            raise ValueError("--idle-stop is more than 0:00:00; leave it out for never")
        same_as = [parse_same_as(text) for text in args.same_as]
        for _, folder in same_as:
            roots.existing(folder)
    except ValueError as e:
        p.error(str(e))
    state_dir = Path(os.path.expanduser(args.state_dir)).resolve()
    if not state_dir.exists():
        private_folder(state_dir)
    token = _token(state_dir, args.new_token)
    tools = _tools_version(args.python)
    manager = JobManager(state_dir, kinds_for(args.test_kinds), python=args.python, max_running=max(1, args.max_jobs))
    try:
        services = Services(specs, roots=[str(r) for r in roots], state_dir=state_dir)
    except ValueError as e:
        manager.stop()
        p.error(str(e))
    try:
        server = RunnerServer(args.port, token, roots, manager, origins=args.allow_origin, python=args.python, tools=tools, public_url=args.public_url, services=services, idle_stop=idle_stop, socket_path=args.socket, stop_at=args.stop_at)
    except OSError as e:
        manager.stop()
        where = args.socket or f"127.0.0.1:{args.port}"
        print(f"error: cannot listen on {where}: {e}", file=sys.stderr)
        return 1
    services.start({
        "NGP_RUNNER_URL": server.for_services,
        "NGP_PUBLIC_URL": server.public_url or "",
        "NGP_SAME_AS": json.dumps(same_as),
    })
    address = server.base
    link = f"{args.app}#runner={urllib.parse.quote(address, safe='')}&token={token}"
    if server.public_url:
        # Reached through a tunnel: another computer, which the app keeps beside This computer.
        link += f"&name={urllib.parse.quote(socket.gethostname(), safe='')}"
    print(f"ngplatform runner {__version__} listening on {server.socket_path or server.local_base} (PID {os.getpid()})")
    if server.public_url:
        print(f"  reached at {server.public_url} (through a tunnel)")
    print(f"  roots:  {', '.join(str(r) for r in roots)}")
    print(f"  jobs:   {args.python}" + (f" (zarr-vectors-tools {tools})" if tools else "  -- zarr-vectors-tools is NOT importable there; converting and filtering tractograms will fail"))
    print(f"  state:  {state_dir}")
    for name, service in services.services.items():
        print(f"  service {name}: {' '.join(service.argv)}  (log: {service.log_path})")
    if not server.socket_path and not server.own_account_only:
        print("  note:   this computer does not say which account a connection comes from: other people who use it are kept out by the token alone (see --socket)")
    if idle_stop:
        print(f"  stops by itself after {clock(idle_stop)} without use")
    if args.stop_at:
        print(f"  stops at {time.strftime('%Y-%m-%d %H:%M', time.gmtime(args.stop_at))} GMT")
    print()
    print("Pair the app with it: open this link (again in each new tab)")
    print(f"  {link}")
    print("or in the app's Settings › Compute, under 'Add a computer (SSH)…', enter" if server.public_url else "or in the app's Settings › Compute, under 'This computer', enter")
    print(f"  address: {address}")
    print(f"  token:   {token}")
    print()
    print("Ctrl-C stops the runner; jobs still running carry on and show again when it starts.", flush=True)

    def stop(*_):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, stop)
    # A dropped ssh session (SIGHUP) stops it too, so its services do not outlive it.
    if hasattr(signal, "SIGHUP"):
        signal.signal(signal.SIGHUP, stop)
    ended = threading.Event()

    def end_in_time() -> None:
        # Looked at again and again: the clock may be set, and the computer may sleep.
        while (left := args.stop_at - time.time()) > 0:
            if ended.wait(min(5.0, left)):
                return
        print("its time is over: stopping", flush=True)
        server.shutdown()

    if args.stop_at:
        threading.Thread(target=end_in_time, name="stop-at", daemon=True).start()
    try:
        if server.idle is not None:
            server.idle.start()
        server.serve_forever(poll_interval=0.25)
        if server.idle is not None and server.idle.reached:
            print(f"not used for {clock(idle_stop)}: stopping", flush=True)
    except KeyboardInterrupt:
        pass
    finally:
        ended.set()
        # Files served by a process stop with the runner; they start again with it.
        for serve in list(server.serves.values()):
            if serve.get("job"):
                manager.cancel(serve["job"])
        services.stop()
        server.server_close()
        manager.stop()
        print("runner stopped", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
