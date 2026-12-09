"""Cinematic presets for the HiP-CT organs: colourmaps made to look well rather than to match photographs, built on
each organ's histogram as the photographed presets are.

The photographed presets (hipct-organs.json) colour each tissue as it was measured, with a lightness equalised over
the tissue's histogram. Fixed organs photograph dark and of one hue, so most of them render as dark red-brown, and
all of a tissue's texture is shown as lightness alone. These presets keep what made those work and change the rest:

* Placement: the stops sit at the same ranks of the tissue's histogram (the organ's design histogram, matched to
  each scan's own as before), so they follow every scan of that organ.
* Lightness: a contrast-limited equalisation of the histogram (clipped at 4 times its mean height), over a narrower
  range than before (OKLab L 0.36 to 0.90 by default, not L* 16 to 92), half of it from the tissue's own lightness, so
  the commonest values are mid-tones and a tissue keeps its own brightness (fat light, muscle darker).
* Hue and chroma: each tissue has a dark and a light colour (in OKLCh), and its colour runs between them with the
  equalised rank: hue shifts with lightness (crimson to coral, amber to gold), as painters' ramps do, so texture
  reads as colour as well as lightness. Tissues blend over a few hundredths of the window where they meet.
* Opacity: from how far light goes into each tissue (its mean free path in mm), not a 0..1 scale. With the old
  density (60 per mm) every opacity above about 0.2 is opaque within a voxel at the levels drawn, so the opacity
  curve only placed the surface. Here fat and parenchyma are a little translucent (0.2 to 0.4 mm), muscle and
  fibrous tissue less (0.05 to 0.1 mm); extinction is blended in its logarithm between tissues, and the photographed
  preset's ramp from the medium is kept, so the surface sits where it did.
* Tone: the "filmic" curve (renderer.tone_curve), which keeps a lit colour's hue and saturation; the ACES fit on
  each channel turns a lit red face pink.
* Calibration: each target colour is the colour a cut face shows, seen head on under the renders' key light and sky.
  A uniform slab is rendered at a range of grey albedos to find the radiance each gives, and each colour's albedo is
  read from that per channel (colour channels do not mix in the tracer), after undoing the tone curve; the exposure is
  the least that lets the lightest colour be reached with an albedo of 0.95.

`python -m ngplatform_render.cinematic build` writes presets/cinematic.json (it renders, so it needs the GPU).
"""

from __future__ import annotations

import argparse
import json
import math
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from . import presets as P

RANKS = P.RANKS
OUT = P.HERE / "cinematic.json"


# ------------------------------------------------------------------ colour
def srgb_to_linear(c):
    c = np.asarray(c, np.float64)
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(c):
    c = np.clip(np.asarray(c, np.float64), 0.0, 1.0)
    return np.where(c <= 0.0031308, 12.92 * c, 1.055 * c ** (1 / 2.4) - 0.055)


_M1 = np.array([[0.4122214708, 0.5363325363, 0.0514459929], [0.2119034982, 0.6806995451, 0.1073969566], [0.0883024619, 0.2817188376, 0.6299787005]])
_M2 = np.array([[0.2104542553, 0.7936177850, -0.0040720468], [1.9779984951, -2.4285922050, 0.4505937099], [0.0259040371, 0.7827717662, -0.8086757660]])


def linear_to_oklab(c):
    lms = np.cbrt(np.asarray(c, np.float64) @ _M1.T)
    return lms @ _M2.T


def oklab_to_linear(lab):
    lms = np.asarray(lab, np.float64) @ np.linalg.inv(_M2).T
    return (lms ** 3) @ np.linalg.inv(_M1).T


def hex_lch(h: str) -> tuple[float, float, float]:
    """A display colour (#rrggbb, sRGB) as OKLCh: L 0..1, chroma, hue in degrees."""
    rgb = np.array([int(h[i:i + 2], 16) / 255 for i in (1, 3, 5)])
    L, a, b = linear_to_oklab(srgb_to_linear(rgb))
    return float(L), float(math.hypot(a, b)), float(math.degrees(math.atan2(b, a)) % 360)


def lch_to_srgb(L: float, C: float, h: float) -> np.ndarray:
    """OKLCh to display sRGB 0..1, the chroma lowered until the colour is in gamut (hue and lightness kept)."""
    hr = math.radians(h)
    for _ in range(40):
        lin = oklab_to_linear([L, C * math.cos(hr), C * math.sin(hr)])
        if lin.min() >= -1e-6 and lin.max() <= 1 + 1e-6:
            break
        C *= 0.93
    return linear_to_srgb(np.clip(lin, 0, 1))


def _lerp_hue(a: float, b: float, u: float) -> float:
    d = (b - a + 180) % 360 - 180
    return (a + d * u) % 360


# ------------------------------------------------------------------ palettes
@dataclass
class Tissue:
    dark: str  # display colour of the tissue's darkest values (a cut face, head on)
    light: str  # .. and of its lightest
    mfp: float  # mean free path in mm: how far light goes into it
    specular: float = 0.18
    roughness: float = 0.4
    edge: str | tuple[str, str] | None = None  # display colour of its strong boundaries (exteriors, vessels' walls),
    # or a dark and a light one to run between with the rank as its colour does; None: its own colour
    mid: str | None = None  # a colour part way along its ramp, for a hue journey of three colours (None: dark to light)
    mid_at: float = 0.5  # where along the ramp (0..1 of the equalised rank) the mid colour is


FAT = Tissue("#a8682e", "#eed09a", 0.12, 0.16, 0.42, "#e2b878")
FIBROUS = Tissue("#cdbca8", "#f5ede0", 0.03, 0.22, 0.32, "#efe4d2")


def _p(bands, tail=None, **tissues):
    """A palette: tissues by name; `bands`, (tissue, the percentile of the tissue's histogram its band ends at) from
    the lowest values up, the last ending at 100; `tail`, the tissue denser than the 99th percentile, if any."""
    return {"tissues": {k.replace("_", " "): v for k, v in tissues.items()}, "bands": bands, "tail": tail}


# Organ -> its tissues and where they lie in its histogram. The names and bands follow the photographed presets, but
# fat keeps only the lowest few percentiles: in fixed organs the low values are as much the main tissue's partial
# volume at the surface as fat, and a golden fat band there colours the whole exterior. Colours are chosen for the
# look (warm saturated muscle, golden fat, ivory fibrous tissue), each organ with its own character.
PALETTES: dict[str, dict] = {
    "heart": _p([("epicardial fat", 6), ("myocardium", 100)], "valves and fibrous tissue",
                epicardial_fat=Tissue("#b48474", "#f0dcc8", 0.25, 0.16, 0.42, "#f0dccc"), myocardium=Tissue("#4a0a14", "#f2e4d4", 0.04, 0.28, 0.32, ("#c08e94", "#f2e0d2"), mid="#c4402c", mid_at=0.5), valves_and_fibrous_tissue=FIBROUS),
    "lung": _p([("parenchyma", 45), ("vessels", 95), ("airway cartilage", 100)], None,
               parenchyma=Tissue("#7e3e4a", "#f0b0ae", 0.15, 0.1, 0.5), vessels=Tissue("#701a28", "#d8606a", 0.05),
               airway_cartilage=Tissue("#c9c4bc", "#f1efe9", 0.03, 0.25, 0.3)),
    "kidney": _p([("sinus fat", 6), ("renal parenchyma", 100)], "capsule",
                 sinus_fat=FAT, renal_parenchyma=Tissue("#561614", "#d06e58", 0.04), capsule=FIBROUS),
    "liver": _p([("parenchyma", 100)], "portal tracts and vessels",
                parenchyma=Tissue("#441610", "#b85a3c", 0.04, 0.22, 0.34), portal_tracts_and_vessels=FIBROUS),
    "spleen": _p([("red pulp", 100)], "capsule and trabeculae",
                 red_pulp=Tissue("#3a1226", "#aa526c", 0.04), capsule_and_trabeculae=Tissue("#c9b4b6", "#f0e4e4", 0.03, 0.2, 0.34)),
    "colon": _p([("pericolic fat", 20), ("mucosa", 70), ("muscular wall", 100)], None,
                pericolic_fat=FAT, mucosa=Tissue("#74262c", "#ea9090", 0.05, 0.3, 0.28), muscular_wall=Tissue("#561c18", "#c46a56", 0.04)),
    "eye": _p([("uvea", 49), ("sclera", 100)], "lens",
              uvea=Tissue("#34202a", "#8a5a60", 0.04), sclera=Tissue("#d4cbc0", "#fbf6ee", 0.03, 0.25, 0.3),
              lens=Tissue("#d6cc9c", "#f6f0d2", 0.2, 0.35, 0.2)),
    "placenta": _p([("villous tissue", 100)], "membranes",
                   villous_tissue=Tissue("#581424", "#c85a6a", 0.05), membranes=Tissue("#cbbcc4", "#f2e8ee", 0.03)),
    "prostate": _p([("glandular tissue", 75), ("capsule", 100)], "calcification",
                   glandular_tissue=Tissue("#7e4e40", "#e2ae98", 0.06), capsule=Tissue("#a06456", "#e8c4b2", 0.03),
                   calcification=Tissue("#e6dfcc", "#fffbef", 0.02, 0.3, 0.3)),
    "testis": _p([("parenchyma", 60), ("tunica albuginea", 100)], None,
                 parenchyma=Tissue("#7e5034", "#e8c298", 0.06), tunica_albuginea=Tissue("#cbc4d0", "#f4f1f7", 0.03, 0.25, 0.3)),
    "uterus": _p([("endometrium", 55), ("myometrium", 100)], None,
                 endometrium=Tissue("#722430", "#e08894", 0.05, 0.25, 0.3), myometrium=Tissue("#682a26", "#d48e7e", 0.04)),
    "brain": _p([("grey matter", 56), ("white matter", 100)], None,
                grey_matter=Tissue("#664440", "#d0a494", 0.05, 0.15, 0.42), white_matter=Tissue("#c4b29a", "#f6eedc", 0.04, 0.15, 0.42)),
}

L_RANGE = (0.28, 0.93)  # OKLab L of the darkest and lightest tissue
OWN = 0.15  # how much of a colour's lightness is the tissue's own (the rest is the equalised rank)
SHADE = {"shade_mix": 0.3, "gradient_scale": 5.0, "surface_inset": 1.5, "albedo": 1.0, "phase_g": 0.0}
EDGE = {"edge_mix": 0.75, "edge_scale": 3.0}  # boundaries' colour (presets.Preset.edge_mix); the gradient in windows a voxel


# ------------------------------------------------------------------ design
def _value_at(rank: float, hist: np.ndarray) -> float:
    if rank <= 1:
        return float(hist[0] - (1 - rank) * (hist[1] - hist[0]))
    if rank >= 99:
        return float(hist[-1] + (rank - 99) * (hist[-1] - hist[-2]))
    return float(np.interp(rank, RANKS, hist))


def equalised(hist, values, clip: float = 4.0) -> np.ndarray:
    """A contrast-limited equalisation of a tissue's histogram (its values at percentiles 1..99) at `values`: the
    density of values (from the quantiles' spacing) clipped at `clip` times its mean, the excess spread evenly,
    cumulated: 0 at the 1st percentile, 1 at the 99th, held past them."""
    h = np.asarray(hist, np.float64)
    grid = np.linspace(h[0], h[-1], 2001)
    cdf = np.interp(grid, h, RANKS)
    dens = np.gradient(cdf, grid)
    dens = np.maximum(dens, 0)
    for _ in range(8):  # clipping, then spreading the excess, raises the floor: repeat until it holds
        cap = clip * dens.mean()
        excess = np.maximum(dens - cap, 0).sum()
        dens = np.minimum(dens, cap) + excess / len(dens)
    cum = np.concatenate([[0], np.cumsum((dens[1:] + dens[:-1]) / 2 * np.diff(grid))])
    cum /= cum[-1]
    return np.interp(np.asarray(values, np.float64), grid, cum)


def _membership(values: np.ndarray, hist: np.ndarray, palette: dict, width: float = 3.0) -> np.ndarray:
    """(len(values), tissues) weights: each value's tissue from its rank in the histogram and the palette's bands,
    blended over +-width percentiles where bands meet; the tail tissue from the 99th percentile to 99.7th."""
    names = list(palette["tissues"])
    r = np.interp(values, hist, RANKS, left=0.0, right=100.0)
    out = np.zeros((len(values), len(names)))
    lo = 0.0
    for k, (name, hi) in enumerate(palette["bands"]):
        last = k == len(palette["bands"]) - 1
        up = np.ones_like(r) if k == 0 else np.clip((r - lo + width) / (2 * width), 0, 1)
        down = np.ones_like(r) if last else np.clip((hi + width - r) / (2 * width), 0, 1)
        out[:, names.index(name)] += np.minimum(up, down)
        lo = hi
    if palette.get("tail"):
        t = np.clip((values - _value_at(99, hist)) / max(_value_at(99.7, hist) - _value_at(99, hist), 1e-9), 0, 1)
        t = t * t * (3 - 2 * t)
        out *= (1 - t)[:, None]
        out[:, names.index(palette["tail"])] += t
    return out / np.maximum(out.sum(axis=1, keepdims=True), 1e-9)


def _ramp(values: np.ndarray, base: dict, hist: np.ndarray) -> np.ndarray:
    """The photographed preset's opacity from the medium up to the tissue, as 0..1 of its value at the 10th
    percentile (1 from there on): where the surface forms."""
    xs = np.array([s["value"] for s in base["stops"]])
    ops = np.array([s["opacity"] for s in base["stops"]])
    o = np.interp(values, xs, ops)
    top = max(float(np.interp(_value_at(10, hist), xs, ops)), 1e-6)
    r = np.clip(o / top, 0, 1)
    r[values >= _value_at(10, hist)] = 1.0
    return r


def design(base: dict, palette: dict, l_range=L_RANGE, own: float = OWN, translucency: float = 1.0) -> list[dict]:
    """The stops of a cinematic preset on `base` (a photographed organ preset): value (window units, as the base's),
    target display colour (sRGB 0..1, a cut face head on), extinction per mm, gloss, tissue."""
    hist = np.asarray(base["histogram"], np.float64)
    tissues: dict[str, Tissue] = palette["tissues"]
    names = list(tissues)
    xs = [s["value"] for s in base["stops"]]
    first = next(s["value"] for s in base["stops"] if s["opacity"] > 0)
    lo = min(xs[0], first - 0.03)
    # Values: dense where the tissue is (every half percentile), the ramp from the medium, and the dense tail.
    v = sorted(set([lo, *np.linspace(first - 0.03, _value_at(1, hist), 6), *[_value_at(r, hist) for r in np.arange(1, 99.01, 1.0)],
                    *np.linspace(_value_at(99, hist), max(xs[-1], _value_at(99, hist) + 0.05), 10)]))
    v = np.array([x for x in v if x >= lo])
    g = equalised(hist, v)
    # Past the 99th percentile the tissue's lightest (the dense tail: valves, capsules, calcification).
    tail = v > hist[-1]
    g[tail] = 1.0
    w = _membership(v, hist, palette)
    ramp = _ramp(v, base, hist)
    # Below where the tissue begins the colour holds (partial volume against the medium shows as the tissue).
    hold = _value_at(1, hist)
    gh = np.where(v < hold, float(equalised(hist, [hold])[0]), g)
    out = []
    lch = {n: ((hex_lch(t.dark), hex_lch(t.mid), hex_lch(t.light)) if t.mid else (hex_lch(t.dark), hex_lch(t.light))) for n, t in tissues.items()}
    for i, x in enumerate(v):
        u = float(gh[i])
        L_eq = l_range[0] + (l_range[1] - l_range[0]) * u
        Ls, Cs, hs, sig, spec, rough = [], [], [], [], [], []
        for k, n in enumerate(names):
            seg = lch[n]
            if len(seg) == 3:  # dark, mid, light: two segments
                m = tissues[n].mid_at
                (a, b), f = ((seg[0], seg[1]), u / m) if u <= m else ((seg[1], seg[2]), (u - m) / (1 - m))
            else:
                (a, b), f = seg, u
            Ls.append(a[0] + (b[0] - a[0]) * f)
            Cs.append(a[1] + (b[1] - a[1]) * f)
            hs.append(_lerp_hue(a[2], b[2], f))
            sig.append(math.log(1.0 / (tissues[n].mfp * translucency)))
            spec.append(tissues[n].specular)
            rough.append(tissues[n].roughness)
        wk = w[i]
        L = (1 - own) * L_eq + own * float(np.dot(wk, Ls))
        C = float(np.dot(wk, Cs))
        # Hue: the circular mean, weighted.
        hv = np.dot(wk, np.exp(1j * np.radians(hs)))
        h = math.degrees(math.atan2(hv.imag, hv.real)) % 360
        rgb = lch_to_srgb(L, C, h)
        # The edge colour: each tissue's own, or its colour here; blended in OKLab by membership.
        labs = []
        for n in names:
            t = tissues[n]
            if t.edge is None:
                labs.append(linear_to_oklab(srgb_to_linear(rgb)))
                continue
            ends = [t.edge] if isinstance(t.edge, str) else list(t.edge)
            el = [linear_to_oklab(srgb_to_linear(np.array([int(e[j:j + 2], 16) / 255 for j in (1, 3, 5)]))) for e in ends]
            labs.append(el[0] if len(el) == 1 else el[0] + (el[1] - el[0]) * u)
        edge = linear_to_srgb(np.clip(oklab_to_linear(np.dot(wk, np.array(labs))), 0, 1))
        sigma = math.exp(float(np.dot(wk, sig))) * float(ramp[i])
        out.append({"value": float(x), "target": [float(c) for c in rgb], "edge": [float(c) for c in edge], "sigma": sigma, "specular": float(np.dot(wk, spec)),
                    "roughness": float(np.dot(wk, rough)), "tissue": names[int(np.argmax(wk))]})
    return out


# ------------------------------------------------------------------ calibration
def _aces_inv(y):
    y = np.clip(np.asarray(y, np.float64), 0, 0.999)
    a, b, c = 2.51 - 2.43 * y, 0.03 - 0.59 * y, -0.14 * y
    return (-b + np.sqrt(b * b - 4 * a * c)) / (2 * a)


def untone(srgb, tone: str = "filmic") -> np.ndarray:
    """The linear colour (after exposure) the tone curve shows as `srgb`; the brightest channel kept under 0.8 of the
    curve, where "filmic" keeps hue (renderer.tone_curve)."""
    d = srgb_to_linear(srgb)
    if tone == "aces":
        return _aces_inv(np.minimum(d, 0.95))
    m = np.maximum(d.max(axis=-1, keepdims=True), 1e-6)
    scale = np.minimum(1.0, 0.8 / m)
    d, m = d * scale, m * scale
    return d * (_aces_inv(m) / m)


def slab_response(shade: dict, env: dict | None = None, albedos=None, samples: int = 384, device: int = 0):
    """The radiance (before exposure and tone) a cut face of a uniform slab shows head on, per albedo: rendered with
    the renders' key light and sky (renderer.Light, the preset's environment), the clip through the slab's middle so
    the face is the volume's own (no gradient: volume scattering only)."""
    from . import renderer

    albedos = np.asarray(albedos if albedos is not None else [0.02, 0.05, 0.1, 0.18, 0.27, 0.36, 0.45, 0.55, 0.65, 0.75, 0.85, 0.92, 0.97, 1.0])
    n, vox = 64, 0.05
    data = np.full((n, n, n), 200, np.uint8)
    R = renderer.Renderer(device)
    try:
        R.set_volume(renderer.Volume(data, np.diag([vox, vox, vox, 1.0]), 0.0, 255.0))
        c = (n - 1) * vox / 2
        W = H = 48
        vp = renderer.look_at((c, c, -20.0), (c, c, c), (0, 1, 0), 3.0, 1.0, 1.0, 100.0)
        out = []
        for a in albedos:
            pr = P.Preset.from_dict({"name": "slab", "domain": "data", "density": 40.0, "exposure": 1.0, **shade,
                                     **({"environment": env} if env else {}),
                                     "stops": [{"value": 0, "color": [a, a, a], "opacity": 1.0}, {"value": 255, "color": [a, a, a], "opacity": 1.0}]})
            st = renderer.RenderState(np.linalg.inv(vp), W, H, pr, clips=[(0.0, 0.0, 1.0, -c)], denoise=False)
            R.set_view(st)
            R.step(samples)
            acc = R.cp.asnumpy(R._accum).reshape(H, W, 4)[12:36, 12:36, :3] / R.samples
            out.append(float(acc.mean()))
        return albedos, np.array(out)
    finally:
        R.close()


def calibrate(stops: list[dict], albedos, radiance, tone: str = "filmic", top: float = 0.95) -> tuple[list[list[float]], float]:
    """Each stop's albedo colour, and the exposure: the targets' linear colours over the slab's radiance per albedo."""
    lin = untone(np.array([s["target"] for s in stops]), tone)
    r_top = float(np.interp(top, albedos, radiance))
    exposure = max(float(lin.max()) / r_top, 0.5)
    exposure = math.ceil(exposure * 20) / 20
    need = lin / exposure
    alb = np.interp(need, radiance, albedos)
    return [[float(x) for x in row] for row in np.clip(alb, 0, 1)], exposure


def build(base: dict, palette: dict, response, name: str | None = None, **kw) -> dict:
    stops = design(base, palette, **kw)
    cols, exposure = calibrate(stops, *response)
    lin_e = untone(np.array([st["edge"] for st in stops])) / exposure
    edges = np.clip(np.interp(lin_e, response[1], response[0]), 0, 1)
    density = max(s["sigma"] for s in stops)
    d = {k: base[k] for k in ("domain", "histogram", "design_scan", "organ", "classes", "split") if k in base}
    organ = base.get("organ", "")
    d.update({
        "name": name or f"Cinematic: {organ}" + (f" ({base['name'].split('(')[-1]}" if "(" in base["name"] else ""),
        "modality": "HiP-CT",
        "description": f"{organ.capitalize()}, cinematic: colours chosen for the look on the histogram of {base['name']}; "
                       "translucent fat and parenchyma, hue-keeping tone curve.",
        "density": round(density, 3), "exposure": exposure, "tone": "filmic", "specular": 0.18, "roughness": 0.4, **SHADE, **EDGE,
        "stops": [{"value": round(s["value"], 5), "color": [round(c, 4) for c in col], "opacity": round(s["sigma"] / density, 5),
                   "tissue": s["tissue"], "specular": round(s["specular"], 3), "roughness": round(s["roughness"], 3),
                   "edge": [round(float(c), 4) for c in e]}
                  for s, col, e in zip(stops, cols, edges)],
    })
    d["stops"] = thin(d["stops"])
    return d


THIN_TOL = {"color": 0.004, "edge": 0.004, "opacity": 0.002, "specular": 0.005, "roughness": 0.005}


def thin(stops: list[dict], tol: dict = THIN_TOL) -> list[dict]:
    """The stops without those that linear interpolation between the stops kept reproduces within `tol` (sRGB 0..1
    for the colours, 0..1 for the others), Douglas-Peucker on each value's colour, edge, opacity and gloss: the
    transfer table renders the same, and the browser loads a third of the bytes."""
    keys = list(tol)
    v = np.array([s["value"] for s in stops])
    f = np.array([np.concatenate([np.atleast_1d(s[k]) for k in keys]) for s in stops], float)
    t = np.concatenate([np.full(np.atleast_1d(stops[0][k]).size, tol[k]) for k in keys])
    keep = {0, len(stops) - 1}

    def split(i, j):
        if j - i < 2:
            return
        w = ((v[i + 1:j] - v[i]) / max(v[j] - v[i], 1e-12))[:, None]
        err = (np.abs(f[i + 1:j] - (f[i] + (f[j] - f[i]) * w)) / t).max(axis=1)
        k = int(err.argmax())
        if err[k] > 1:
            keep.add(i + 1 + k)
            split(i, i + 1 + k)
            split(i + 1 + k, j)

    split(0, len(stops) - 1)
    return [stops[i] for i in sorted(keep)]


def build_all(device: int = 0, out: Path = OUT) -> list[dict]:
    organs = json.loads((P.HERE / "hipct-organs.json").read_text())
    response = slab_response(SHADE, device=device)
    made, seen = [], set()
    for base in organs:
        organ = base.get("organ")
        if organ not in PALETTES or organ in seen:  # one an organ (the fixed brain, as HiP-CT brains are)
            continue
        seen.add(organ)
        made.append(build(base, PALETTES[organ], response))
    out.write_text(json.dumps(made, indent=1) + "\n")
    return made


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="python -m ngplatform_render.cinematic", description="Build the cinematic organ presets.")
    ap.add_argument("command", choices=["build"])
    ap.add_argument("--device", type=int, default=0)
    a = ap.parse_args(argv)
    made = build_all(a.device)
    for p in made:
        print(p["name"], "exposure", p["exposure"], "density", p["density"], "stops", len(p["stops"]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
