"""The kinds of job the runner starts.  Nothing else runs: no shell, no commands.

Each kind checks the arguments a request gives (paths under the roots, the
right file types, numbers in range) and turns them into the module a job
process runs and its arguments, the outputs it will write, and how to read
its progress from its log.
"""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from .paths import PathRefused, Roots, is_store
from .toolbox import MODULE as TOOLS_MODULE
from .toolbox import NAME as TOOL_NAME
from .tasks.serve_file import SECRET

TRACTOGRAMS = (".trk", ".tck", ".trx")
STORES = (".zarr", ".zarrvectors", ".zv")
NIFTI = (".nii", ".nii.gz")
# What tasks/serve_file.py reads (zarr-vectors-tools' virtual stores).
SERVABLE = (".trk", ".tck", ".trx", ".obj", ".stl", ".ply", ".gii", ".swc", ".csv", ".tsv", ".xyz")

PROGRESS = re.compile(r"^\[progress\]\s+([0-9.]+)\s*(.*)$")


class BadRequest(ValueError):
    """Arguments a kind does not accept."""


@dataclass
class Plan:
    """What a job process runs, and what it writes."""

    module: str
    argv: list[str]
    title: str
    outputs: list[dict[str, str]]
    #: Files to write into the job's folder before it starts: name -> text.
    files: dict[str, str] = field(default_factory=dict)
    #: The arguments as the job list shows them (large values left out).
    shown: dict[str, Any] = field(default_factory=dict)


def progress_line(line: str) -> tuple[float, str] | None:
    """A ``[progress] 0.42 message`` line, which the runner's own tasks print."""
    m = PROGRESS.match(line.strip())
    if m is None:
        return None
    try:
        value = float(m.group(1))
    except ValueError:
        return None
    return max(0.0, min(1.0, value)), m.group(2).strip()


# zvtools convert's phases (a .trk ingest), and the share of the work done when each starts.
_CONVERT_PHASES = [
    (re.compile(r"^Phase 0"), 0.01, "Reading the header"),
    (re.compile(r"^Phase 1"), 0.03, "Indexing the streamlines"),
    (re.compile(r"^Phase A"), 0.10, "Binning streamlines into chunks"),
    (re.compile(r"^Creating zarr-vectors store"), 0.45, "Creating the store"),
    (re.compile(r"^Phase B"), 0.50, "Writing level 0"),
    (re.compile(r"^Coordinator"), 0.70, "Writing the object index and links"),
    (re.compile(r"^Phase 6"), 0.80, "Building the coarser levels"),
    (re.compile(r"^Done\."), 0.97, "Finishing"),
    (re.compile(r"^ingested "), 0.99, "Written"),
]


def convert_progress(line: str) -> tuple[float, str] | None:
    found = progress_line(line)
    if found is not None:
        return found
    for pattern, value, message in _CONVERT_PHASES:
        if pattern.match(line.strip()):
            return value, message
    return None


def _bool(args: dict, key: str, default: bool = False) -> bool:
    value = args.get(key, default)
    if not isinstance(value, bool):
        raise BadRequest(f"{key} must be true or false")
    return value


def _int(args: dict, key: str, default: int, lo: int, hi: int) -> int:
    value = args.get(key, default)
    if isinstance(value, bool) or not isinstance(value, int) or not lo <= value <= hi:
        raise BadRequest(f"{key} must be a whole number from {lo} to {hi}")
    return value


def _float(args: dict, key: str, default: float, lo: float, hi: float) -> float:
    value = args.get(key, default)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not lo <= value <= hi:
        raise BadRequest(f"{key} must be a number from {lo} to {hi}")
    return float(value)


def _text(args: dict, key: str) -> str | None:
    value = args.get(key)
    if value is None:
        return None
    if not isinstance(value, str):
        raise BadRequest(f"{key} must be text")
    return value


def _input(roots: Roots, args: dict) -> Path:
    path = _text(args, "input")
    if path is None:
        raise BadRequest("input is missing")
    resolved = roots.existing(path)
    if resolved.is_dir():
        if not is_store(resolved):
            raise BadRequest(f"{path} is a folder but not a Zarr store")
    elif not resolved.name.lower().endswith(TRACTOGRAMS):
        raise BadRequest(f"{path}: the input must be a tractogram ({', '.join(TRACTOGRAMS)}) or a Zarr Vectors store")
    return resolved


def _sparsity(levels: int) -> list[str]:
    return ["--sparsity", ",".join(["2"] * levels)] if levels > 0 else []


def _filter_document(args: dict) -> str:
    doc = args.get("filter")
    if not isinstance(doc, dict) or doc.get("format") != "zvf-predicate" or not isinstance(doc.get("tree"), dict):
        raise BadRequest('filter must be a zvf-predicate document: {"format": "zvf-predicate", "version": 1, "tree": {...}}')
    return json.dumps(doc)


def _leaves(tree: Any) -> int:
    if not isinstance(tree, dict):
        return 0
    if "args" in tree:
        return sum(_leaves(a) for a in tree["args"])
    if "arg" in tree:
        return _leaves(tree["arg"])
    return 1


def plan_convert(roots: Roots, args: dict) -> Plan:
    source = _input(roots, args)
    if source.is_dir():
        raise BadRequest("convert reads a tractogram file; the input is a store already")
    overwrite = _bool(args, "overwrite")
    output = roots.output(_text(args, "output") or "", suffixes=STORES, overwrite=overwrite)
    levels = _int(args, "levels", 3, 0, 8)
    argv = ["convert", str(source), str(output), *_sparsity(levels)]
    chunk = args.get("chunk_shape")
    if chunk is not None:
        if not (isinstance(chunk, list) and len(chunk) == 3 and all(isinstance(c, (int, float)) and not isinstance(c, bool) and c > 0 for c in chunk)):
            raise BadRequest("chunk_shape must be three positive numbers")
        argv += ["--chunk-shape", ",".join(str(c) for c in chunk)]
    elif not source.name.lower().endswith(".trk"):
        # zvtools needs a chunk shape for every format but .trk.
        argv += ["--chunk-shape", "32,32,32"]
    # A .trk's points in RAS+ mm, as the viewer shows the file itself, unless asked to keep voxel mm.
    ras = _bool(args, "ras", True)
    if ras and source.name.lower().endswith(".trk"):
        argv.append("--apply-affine")
    if overwrite:
        argv.append("--overwrite")
    return Plan(
        module="zarr_vectors_tools",
        argv=argv,
        title=f"Convert {source.name}",
        outputs=[{"path": str(output), "type": "zarr-vectors"}],
        shown={"input": str(source), "output": str(output), "levels": levels, "ras": ras, "overwrite": overwrite},
    )


def plan_filter(roots: Roots, args: dict, *, density_only: bool = False) -> Plan:
    source = _input(roots, args)
    overwrite = _bool(args, "overwrite")
    document = _filter_document(args)
    argv = [str(source), "--filter", "{job}/filter.json"]
    outputs: list[dict[str, str]] = []
    shown: dict[str, Any] = {"input": str(source), "filter": f"{_leaves(json.loads(document)['tree'])} leaves"}
    if density_only:
        out = roots.output(_text(args, "output") or "", suffixes=NIFTI, overwrite=overwrite)
        voxel = _float(args, "voxel", 1.0, 0.01, 100.0)
        argv += ["--density", str(out), "--voxel", str(voxel)]
        outputs.append({"path": str(out), "type": "nifti"})
        shown.update(output=str(out), voxel=voxel)
    else:
        trk = _text(args, "trk")
        store = _text(args, "store")
        density = _text(args, "density")
        if trk is None and store is None and density is None:
            raise BadRequest("give at least one output: trk, store or density")
        if trk is not None:
            out = roots.output(trk, suffixes=(".trk",), overwrite=overwrite)
            argv += ["--trk", str(out)]
            outputs.append({"path": str(out), "type": "trk"})
            shown["trk"] = str(out)
        if store is not None:
            out = roots.output(store, suffixes=STORES, overwrite=overwrite)
            levels = _int(args, "levels", 3, 0, 8)
            argv += ["--store", str(out), "--levels", str(levels)]
            outputs.append({"path": str(out), "type": "zarr-vectors"})
            shown.update(store=str(out), levels=levels)
        if density is not None:
            out = roots.output(density, suffixes=NIFTI, overwrite=overwrite)
            voxel = _float(args, "voxel", 1.0, 0.01, 100.0)
            argv += ["--density", str(out), "--voxel", str(voxel)]
            outputs.append({"path": str(out), "type": "nifti"})
            shown.update(density=str(out), voxel=voxel)
        paths = [o["path"] for o in outputs]
        if len(set(paths)) != len(paths):
            raise BadRequest("the outputs must be different files")
        if str(source) in paths:
            raise BadRequest("an output cannot be the input itself")
    if overwrite:
        argv.append("--overwrite")
    name = _text(args, "name")
    title = f"{'Density map' if density_only else 'Filter'} {source.name}" + (f": {name}" if name else "")
    return Plan(
        module="ngplatform_runner.tasks.filter",
        argv=argv,
        title=title,
        outputs=outputs,
        files={"filter.json": document},
        shown={**shown, "overwrite": overwrite, **({"name": name} if name else {})},
    )


#: What a tool's settings may take, written out (the card's own limits are checked by the job).
MOST_SETTINGS = 10_000
CARD = re.compile(r"^(\d{1,2}|GPU-[0-9a-f-]{36})$")
DIRECTION = re.compile(r"^[RLAPSI]{3}$")


def channels_of(store: Path) -> int:
    """How many channels an OME-Zarr image says it has; 1 when it does not say."""
    try:
        for group, array in (("zarr.json", "zarr.json"), (".zattrs", ".zarray")):
            if not (store / group).is_file():
                continue
            about = json.loads((store / group).read_text())
            about = about.get("attributes", about)
            scales = (about.get("ome") or about)["multiscales"][0]
            systems = scales.get("coordinateSystems") or []
            axes = scales.get("axes") or next((s["axes"] for s in systems if s.get("name") == "array"), systems[0]["axes"] if systems else [])
            at = next((i for i, a in enumerate(axes) if isinstance(a, dict) and (a.get("type") == "channel" or a.get("name") == "c")), None)
            if at is None:
                return 1
            return int(json.loads((store / str(scales["datasets"][0]["path"]) / array).read_text())["shape"][at])
    except (OSError, ValueError, KeyError, IndexError, TypeError):
        pass
    return 1


def _tool_name(args: dict, known: set[str]) -> str:
    """The name of the installed tool a job runs, after refusing arguments no such job has."""
    if extra := sorted(set(args) - known - {"_title", "_result", "_takes"}):
        raise BadRequest(f"this takes {', '.join(sorted(known))}, not {', '.join(extra)[:200]}")
    name = _text(args, "tool")
    if name is None or not TOOL_NAME.match(name):
        raise BadRequest("tool is the name of an installed tool")
    return name


def _tool_settings(args: dict) -> tuple[dict, str]:
    settings = args.get("settings") or {}
    if not isinstance(settings, dict) or not all(isinstance(v, (bool, int, float, str)) for v in settings.values()):
        raise BadRequest("settings are names with a number, a text, or true or false")
    text = json.dumps(settings)
    if len(text) > MOST_SETTINGS:
        raise BadRequest("the settings are too long")
    return settings, text


def _tool_cards(args: dict) -> tuple[list[str] | None, list[str]]:
    cards = args.get("cards")
    if cards is None:
        return None, []
    if not isinstance(cards, list) or not cards or not all(isinstance(c, str) and CARD.match(c) for c in cards):
        raise BadRequest("cards is a list of graphics card numbers or identifiers")
    return cards, ["--cards", ",".join(cards)]


def _tool_image(roots: Roots, path: Any) -> Path:
    """An image an outside tool can be given: a NIfTI, or an OME-Zarr with one channel."""
    if not isinstance(path, str) or not path:
        raise BadRequest("an image is missing")
    source = roots.existing(path)
    if not (source.name.lower().endswith(NIFTI) if source.is_file() else is_store(source)):
        raise BadRequest(f"{path}: the input must be a NIfTI image or an OME-Zarr image")
    if source.is_dir() and (n := channels_of(source)) > 1:
        raise BadRequest(f"{path}: this image has {n} channels, and a tool takes one: save that channel as an image of its own first")
    return source


def plan_tool(roots: Roots, args: dict) -> Plan:
    """An installed outside tool (toolbox.py) on an image: its name and settings, never a command."""
    name = _tool_name(args, {"tool", "input", "output", "settings", "orientation", "cards"})
    path = _text(args, "input")
    if path is None:
        raise BadRequest("input is missing")
    # A converter reads a file nothing else here does; the card says which endings.
    takes = [t for t in args.get("_takes") or [] if isinstance(t, str)]
    source = roots.existing(path) if takes else _tool_image(roots, path)
    if takes and (not source.is_file() or not source.name.lower().endswith(tuple(takes))):
        raise BadRequest(f"{path}: this tool reads files ending in {', '.join(takes)}")
    nifti = source.is_file() and not takes
    # A NIfTI scan gives a NIfTI, which keeps its position and direction; a store gives a store.
    output = roots.output(_text(args, "output") or "", suffixes=(".nii.gz",) if nifti else (".ome.zarr",))
    settings, text = _tool_settings(args)
    argv = ["tools", "run", name, str(source), str(output), "--settings", "{job}/settings.json", "--work", "{job}/work", "--progress"]
    orientation = _text(args, "orientation")
    if orientation is not None:
        if not DIRECTION.match(orientation):
            raise BadRequest("orientation is three letters, one of each pair: R or L, A or P, S or I")
        argv += ["--orientation", orientation]
    cards, more = _tool_cards(args)
    argv += more
    # Both from the installed card (server.py puts them here, over whatever a request says).
    title = str(args.get("_title") or name)[:120]
    result = args.get("_result") if isinstance(args.get("_result"), dict) else {}
    look = {k: str(result[k]) for k in ("show", "names") if result.get(k)}
    return Plan(
        module=TOOLS_MODULE,
        argv=argv,
        title=f"{title}: {source.name}",
        outputs=[{"path": str(output), "type": "nifti" if nifti else "ome-zarr", **look}],
        files={"settings.json": text},
        shown={"tool": name, "input": str(source), "output": str(output), "settings": settings, **({"orientation": orientation} if orientation else {}), **({"cards": cards} if cards else {})},
    )


#: The most images a template is made from at once.
MOST_IMAGES = 200


def _placement(value: Any) -> list[float]:
    """Where a fit begins: a 4 x 4 matrix row after row, from places of the image that stays to the one that moves, RAS mm."""
    if not isinstance(value, list) or len(value) != 16 or not all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in value):
        raise BadRequest("where it begins is 16 numbers, a 4 x 4 matrix row after row")
    return [float(v) for v in value]


def plan_fit(roots: Roots, args: dict) -> Plan:
    """An installed tool that bends one image onto another; it writes the warp."""
    name = _tool_name(args, {"tool", "moving", "fixed", "output", "start", "settings", "cards"})
    moving, fixed = (_tool_image(roots, args.get(k)) for k in ("moving", "fixed"))
    if moving == fixed:
        raise BadRequest("the image that moves and the one that stays are the same file")
    output = roots.output(_text(args, "output") or "", suffixes=(".nii.gz",))
    settings, text = _tool_settings(args)
    cards, more = _tool_cards(args)
    files = {"settings.json": text}
    argv = ["tools", "fit", name, str(moving), str(fixed), str(output), "--settings", "{job}/settings.json", "--progress", *more]
    if args.get("start") is not None:
        files["start.json"] = json.dumps(_placement(args["start"]))
        argv += ["--start", "{job}/start.json"]
    return Plan(
        module=TOOLS_MODULE,
        argv=argv,
        title=f"{str(args.get('_title') or name)[:120]}: {moving.name} onto {fixed.name}",
        outputs=[{"path": str(output), "type": "warp"}],
        files=files,
        shown={"tool": name, "moving": str(moving), "fixed": str(fixed), "output": str(output), "settings": settings, **({"cards": cards} if cards else {})},
    )


def plan_template(roots: Roots, args: dict) -> Plan:
    """An installed tool that makes the average of several images, each bent onto it."""
    name = _tool_name(args, {"tool", "images", "output", "starts", "settings", "cards"})
    paths = args.get("images")
    if not isinstance(paths, list) or not 2 <= len(paths) <= MOST_IMAGES:
        raise BadRequest(f"a template is made from 2 to {MOST_IMAGES} images")
    images = [_tool_image(roots, p) for p in paths]
    if len(set(images)) < len(images):
        raise BadRequest("the same image is given twice")
    output = roots.output(_text(args, "output") or "", suffixes=(".nii.gz",))
    settings, text = _tool_settings(args)
    cards, more = _tool_cards(args)
    files = {"settings.json": text}
    argv = ["tools", "template", name, str(output), *map(str, images), "--settings", "{job}/settings.json", "--progress", *more]
    starts = args.get("starts")
    if starts is not None:
        if not isinstance(starts, list) or len(starts) != len(images):
            raise BadRequest("starts has one placement for each image")
        files["starts.json"] = json.dumps([_placement(s) for s in starts])
        argv += ["--starts", "{job}/starts.json"]
    return Plan(
        module=TOOLS_MODULE,
        argv=argv,
        title=f"{str(args.get('_title') or name)[:120]} of {len(images)} images",
        outputs=[{"path": str(output), "type": "nifti", "show": "image"}],
        files=files,
        shown={"tool": name, "images": [str(i) for i in images], "output": str(output), "settings": settings, **({"cards": cards} if cards else {})},
    )


def plan_bring(roots: Roots, args: dict) -> Plan:
    """What a warp shows, as an image of its own: an atlas's regions, say, on the voxels of the brain it was fitted to."""
    if extra := sorted(set(args) - {"warp", "image", "like", "output", "labels", "voxel_um"}):
        raise BadRequest(f"this takes warp, image, like, output, labels and voxel_um, not {', '.join(extra)[:200]}")
    warp = roots.existing(_text(args, "warp") or "")
    if not warp.is_file() or not warp.name.lower().endswith(".nii.gz"):
        raise BadRequest("the warp is a .nii.gz file, as a fit writes it")
    image, like = (_tool_image(roots, args.get(k)) for k in ("image", "like"))
    nifti = like.is_file()
    output = roots.output(_text(args, "output") or "", suffixes=(".nii.gz",) if nifti else (".ome.zarr",))
    labels = _bool(args, "labels")
    argv = ["tools", "bring", str(warp), str(image), str(like), str(output), "--progress", *(["--labels"] if labels else [])]
    voxel = None
    if args.get("voxel_um") is not None:
        voxel = _float(args, "voxel_um", 1.0, 0.001, 1e5)
        argv += ["--voxel", f"{voxel:g}"]
    return Plan(
        module=TOOLS_MODULE,
        argv=argv,
        title=f"{image.name} on the voxels of {like.name}",
        outputs=[{"path": str(output), "type": "nifti" if nifti else "ome-zarr", "show": "labels" if labels else "image"}],
        shown={"warp": str(warp), "image": str(image), "like": str(like), "output": str(output), "labels": labels, **({"voxel_um": voxel} if voxel else {})},
    )


def plan_sleep(roots: Roots, args: dict) -> Plan:
    seconds = _float(args, "seconds", 1.0, 0.0, 3600.0)
    steps = _int(args, "steps", 4, 1, 1000)
    argv = ["--seconds", str(seconds), "--steps", str(steps)]
    if _bool(args, "fail"):
        argv.append("--fail")
    if _bool(args, "child"):
        argv.append("--child")
    outputs = []
    output = _text(args, "output")
    if output is not None:
        out = roots.output(output, suffixes=(".txt",), overwrite=True)
        argv += ["--output", str(out)]
        outputs.append({"path": str(out), "type": "file"})
    return Plan("ngplatform_runner.tasks.sleep", argv, f"Sleep {seconds:g} s", outputs, shown={"seconds": seconds, "steps": steps})


def plan_serve(path: Path, port: int, key: str) -> Plan:
    """Serves a file at ``http://127.0.0.1:<port>/<key>/<its name>/``: the key goes in a file of the job's folder."""
    return Plan(
        module="ngplatform_runner.tasks.serve_file",
        argv=[str(path), "--port", str(port)],
        title=f"Serve {path.name}",
        outputs=[],
        files={SECRET: key},
        shown={"path": str(path)},
    )


@dataclass
class Kind:
    name: str
    title: str
    description: str
    plan: Callable[[Roots, dict], Plan]
    progress: Callable[[str], tuple[float, str] | None] = progress_line
    test_only: bool = False


KINDS: dict[str, Kind] = {
    "convert": Kind(
        "convert", "Convert a tractogram",
        "A .trk, .tck or .trx file to a Zarr Vectors store with coarser levels (zvtools convert). "
        "Arguments: input, output (a .zarr folder to make), levels (coarser levels, each half the "
        "streamlines of the one below; default 3), chunk_shape (mm; default for .trk: chosen from the file), ras (a .trk's "
        "points stored in RAS+ mm, as the viewer shows the file; default true), overwrite.",
        plan_convert, convert_progress,
    ),
    "filter": Kind(
        "filter", "Filter streamlines",
        "The streamlines of a tractogram or store that pass a filter (a zvf-predicate document: regions "
        "with path or endpoint modes, combined with and, or, not; attribute comparisons), written as a "
        ".trk (trk), a Zarr Vectors store with levels (store, levels) and/or a density map (density, voxel).",
        plan_filter,
    ),
    "density": Kind(
        "density", "Density map",
        "How many of the streamlines that pass a filter go through each voxel, as a NIfTI image "
        "(output, voxel in mm; default 1).",
        lambda roots, args: plan_filter(roots, args, density_only=True),
    ),
    "tool": Kind(
        "tool", "Run an installed tool",
        "An outside tool the owner of this computer installed at a terminal (python -m ngplatform_runner tools add NAME) "
        "on an image. Arguments: tool (its name), input (a NIfTI or OME-Zarr image), output (.nii.gz for a NIfTI, "
        ".ome.zarr for a store), settings (checked against the tool's card), orientation (what z, y and x point to, when "
        "the image does not say and the tool must know), cards (graphics cards it may use). A tool that converts takes a "
        "file of its own endings and gives an .ome.zarr.",
        plan_tool,
    ),
    "fit": Kind(
        "fit", "Bend one image onto another",
        "An installed tool that bends (its card says how: fit) on two images. Arguments: tool, moving and fixed (NIfTI or "
        "OME-Zarr images), output (the warp, .nii.gz), start (where it begins: 16 numbers, a place of the fixed image to the "
        "moving one, RAS mm; default: as their files lie), settings, cards.",
        plan_fit,
    ),
    "template": Kind(
        "template", "Make a template",
        "An installed tool that makes the average of several images, each bent onto it (how: template). Arguments: tool, "
        "images (a list of paths), output (the template, .nii.gz; the warps go into a folder beside it), starts (one "
        "placement for each image, as for fit), settings, cards.",
        plan_template,
    ),
    "bring": Kind(
        "bring", "Write what a warp shows",
        "The image that a warp moves, or labels in its place, written on the voxels of the image that stayed. Arguments: warp "
        "(.nii.gz, as a fit writes it), image, like (whose voxels are used), output (.nii.gz when like is a NIfTI, else "
        ".ome.zarr), labels (numbers of regions: never a mean of two), voxel_um (use the level of like nearest this size).",
        plan_bring,
    ),
    "sleep": Kind("sleep", "Sleep (test)", "Waits, reporting progress; for tests.", plan_sleep, test_only=True),
}


def kinds_for(test_kinds: bool) -> dict[str, Kind]:
    return {k: v for k, v in KINDS.items() if test_kinds or not v.test_only}


def check_servable(path: Path) -> str:
    """How /serve serves a path: "store" (a folder), "file" (a NIfTI, as it is) or "virtual"."""
    name = path.name.lower()
    if path.is_dir():
        if not is_store(path):
            raise PathRefused(f"{path} is a folder but not a Zarr store")
        return "store"
    if name.endswith(NIFTI):
        return "file"
    if name.endswith(SERVABLE):
        return "virtual"
    raise PathRefused(f"{path.name}: the runner serves Zarr stores, NIfTI images and {', '.join(SERVABLE)} files")
