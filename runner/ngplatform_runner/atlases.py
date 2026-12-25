"""The brain atlases BrainGlobe keeps on this computer (`brainglobe install -a allen_mouse_25um`, or brainreg's own download).

The page is told their names and where the image and the regions of each lie.  BrainGlobe's folder is only read, though it is not one of those the runner
was started with: what is served, and given to tools, is a description of each atlas in the runner's own folder, with links to the levels.  Only BrainGlobe's present layout is known (OME-Zarr images that several atlases share): atlases downloaded before it
hold TIFF files, and are named as such.
"""

from __future__ import annotations

import configparser
import hashlib
import json
import os
import re
import threading
from pathlib import Path
from typing import Any

#: The folder in the runner's own where the atlases are described.
VIEWS = "atlases"

#: A name table is a few hundred kilobytes; anything larger is not one.
MOST_NAMES = 8 << 20


def folder() -> Path | None:
    """Where BrainGlobe keeps its atlases, if it has any here."""
    base = Path(os.path.expanduser(os.environ.get("BRAINGLOBE_CONFIG_DIR") or "~/.config/brainglobe")) / "bg_config.conf"
    places = []
    try:
        config = configparser.ConfigParser()
        config.read(base)
        if place := config.get("default_dirs", "brainglobe_dir", fallback=None):
            places.append(Path(os.path.expanduser(place)))
    except (OSError, configparser.Error):
        pass
    places.append(Path.home() / ".brainglobe")
    for place in places:
        for own in (place / "brainglobe-atlasapi", place):
            if (own / "atlases").is_dir():
                return own.resolve()
    return None


def _under(root: Path, location: Any) -> Path | None:
    """A place a manifest names ("/templates/x/3_1"), if it is under the atlas folder."""
    if not isinstance(location, str):
        return None
    path = (root / location.lstrip("/")).resolve()
    return path if root in path.parents else None


def _levels(store: Path) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """An OME-Zarr's description, and those of its levels whose voxels are on this disk.

    BrainGlobe fetches the voxel sizes asked for, and the description of all: a level that was not fetched would be read as empty, with no error."""
    about = json.loads((store / "zarr.json").read_text())
    levels = about["attributes"]["ome"]["multiscales"][0]["datasets"]
    return about, [d for d in levels if re.fullmatch(r"[\w.-]+", d["path"]) and d["path"].strip(".") and (store / d["path"] / "c").is_dir()]


def _view(store: Path, view: Path) -> tuple[str, list[float]] | None:
    """A store at ``view`` that has only the levels on this disk, each a link to BrainGlobe's own, and its finest voxel (um); None when there are none."""
    about, levels = _levels(store)
    if not levels:
        return None
    about["attributes"]["ome"]["multiscales"][0]["datasets"] = levels
    text = json.dumps(about)
    view.mkdir(parents=True, exist_ok=True)
    for level in levels:
        link, target = view / level["path"], store / level["path"]
        if not (link.is_symlink() and os.readlink(link) == str(target)):
            link.unlink(missing_ok=True)
            link.symlink_to(target)
    if not (view / "zarr.json").is_file() or (view / "zarr.json").read_text() != text:
        new = view / f".zarr.json.{os.getpid()}.{threading.get_ident()}"
        new.write_text(text)
        os.replace(new, view / "zarr.json")
    scale = next(t["scale"] for t in levels[0]["coordinateTransformations"] if t["type"] == "scale")
    # (BrainGlobe states millimetres; its axes are z, y, x.)
    return str(view), [round(1000 * float(v), 6) for v in scale[-3:]]


def atlases(views: Path) -> dict[str, Any]:
    """``{"atlases": [{id, title, species, voxel_um, image, regions, names, cite}], "old": [names of those in the former layout]}``.

    ``views``: the runner's own folder, where each atlas is described by the levels that are here (`_view`); ``image`` and ``regions`` are paths there."""
    root = folder()
    found: dict[tuple, dict[str, Any]] = {}
    if root is None:
        return {"atlases": [], "old": []}
    old = sorted(p.name for p in root.glob("*") if (p / "annotation.tiff").is_file())
    for path in sorted((root / "atlases").glob("*/*/manifest.json")):
        try:
            about = json.loads(path.read_text())
            places = _under(root, about["template"]["location"]), _under(root, about["annotation_set"]["location"])
            # One set of files holds every voxel size of an atlas.
            if None in places or places in found:
                continue
            own = views / hashlib.sha256(f"{places}".encode()).hexdigest()[:16]
            name = re.sub(r"[^\w.-]+", "_", str(about.get("name") or path.parent.parent.name))
            image = _view(places[0] / "template.ome.zarr", own / f"{name}_image.ome.zarr")
            regions = _view(places[1] / "annotations_compressed.ome.zarr", own / f"{name}_regions.ome.zarr")
            names = _under(root, about["terminology"]["location"])
        except (OSError, ValueError, KeyError, TypeError, IndexError, StopIteration):
            continue
        if image is None or regions is None:
            continue
        found[places] = {
            "id": path.parent.parent.name,
            "title": name.replace("_", " "),
            "species": str(about.get("species") or ""),
            "voxel_um": regions[1],
            "image": image[0],
            "regions": regions[0],
            "names": names is not None and (names / "terminology.csv").is_file(),
            "cite": str(about.get("citation") or ""),
        }
    return {"atlases": sorted(found.values(), key=lambda a: a["title"]), "old": old}


def names(atlas: str) -> str | None:
    """An atlas's table of region names (CSV text), by its id; None when it has none here."""
    root = folder()
    if root is None or not re.fullmatch(r"\w[\w.-]*", atlas):
        return None
    try:
        about = json.loads(sorted((root / "atlases" / atlas).glob("*/manifest.json"))[-1].read_text())
        path = _under(root, about["terminology"]["location"])
        if path is None or (path / "terminology.csv").stat().st_size > MOST_NAMES:
            return None
        return (path / "terminology.csv").read_text()
    except (OSError, ValueError, KeyError, IndexError):
        return None
