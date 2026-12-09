"""The hue-keeping tone curve, edge colours (a second colour axis by the gradient) and the cinematic organ presets."""

from __future__ import annotations

import json

import numpy as np
import pytest

from ngplatform_render import cinematic as C
from ngplatform_render import presets as P
from ngplatform_render import renderer as R


# ------------------------------------------------------------------ tone
def test_filmic_keeps_hue_below_the_knee_and_aces_does_not():
    red = np.array([[0.5, 0.2, 0.15]])  # mapped max below the 0.8 knee
    f = C.srgb_to_linear(R.tone_curve(red, "filmic"))
    a = C.srgb_to_linear(R.tone_curve(red, "aces"))
    # filmic: the channels keep their ratios; the per-channel curve lifts the small ones (paler).
    assert np.allclose(f[0] / f[0, 0], red[0] / red[0, 0], atol=1e-6)
    assert a[0, 1] / a[0, 0] > red[0, 1] / red[0, 0] + 0.05
    # Both agree on greys, and very bright light still goes to white.
    grey = np.array([[0.3, 0.3, 0.3]])
    assert np.allclose(R.tone_curve(grey, "filmic"), R.tone_curve(grey, "aces"))
    assert R.tone_curve(np.array([[40.0, 20.0, 18.0]]), "filmic").min() > 0.95
    with pytest.raises(ValueError):
        R.tone_curve(red, "nope")


def test_untone_inverts_the_curve():
    srgb = np.array([[0.7, 0.3, 0.25], [0.5, 0.5, 0.5], [0.85, 0.75, 0.6]])
    back = R.tone_curve(C.untone(srgb, "filmic"), "filmic")
    assert np.allclose(back, srgb, atol=2e-3)


def test_presets_check_their_tone():
    with pytest.raises(ValueError):
        P.Preset.from_dict({"name": "x", "tone": "hdr"})
    assert P.Preset.from_dict({"name": "x"}).tone == "aces"


# ------------------------------------------------------------------ edge colours
class _Vol:
    lo, hi = 0.0, 100.0
    window = (20.0, 60.0)
    percentiles: dict = {}
    quantiles = None
    medium = ""


def test_edge_table_takes_the_stops_edge_colours_and_their_own_elsewhere():
    p = P.Preset.from_dict({"name": "x", "domain": "data", "stops": [
        {"value": 0, "color": [1, 0, 0], "opacity": 0.0, "edge": [0, 1, 0]},
        {"value": 50, "color": [1, 0, 0], "opacity": 1.0},
        {"value": 100, "color": [0, 0, 1], "opacity": 1.0, "edge": [1, 1, 1]}]})
    t = P.edge_table(p, _Vol()).reshape(-1, 4)
    assert np.allclose(t[0, :3], [0, 1, 0]) and np.allclose(t[-1, :3], [1, 1, 1])
    assert np.allclose(t[len(t) // 2, :3], [1, 0, 0], atol=0.01)
    assert np.allclose(t[:, 3], 1.0)
    # edge_scale is in windows a voxel: the window here spans 0.4 of the texture.
    assert P.edge_unit(p, _Vol()) == pytest.approx(0.4)


# ------------------------------------------------------------------ the cinematic presets
def _heart():
    return next(p for p in json.loads((P.HERE / "hipct-organs.json").read_text()) if p.get("organ") == "heart")


def test_equalised_runs_from_0_to_1_and_rises():
    h = np.asarray(_heart()["histogram"])
    g = C.equalised(h, np.linspace(h[0], h[-1], 200))
    assert g[0] == pytest.approx(0, abs=1e-9) and g[-1] == pytest.approx(1)
    assert np.all(np.diff(g) >= -1e-12)


def test_design_follows_the_histogram_and_the_bands():
    base = _heart()
    st = C.design(base, C.PALETTES["heart"])
    v = [s["value"] for s in st]
    assert v == sorted(v)
    # Clear up to the photographed preset's last clear stop; opaque tissue from the 10th percentile.
    bs = base["stops"]
    clear = bs[next(i for i, s in enumerate(bs) if s["opacity"] > 0) - 1]["value"]
    assert all(s["sigma"] == 0 for s in st if s["value"] <= clear + 1e-9)
    h = np.asarray(base["histogram"])
    assert all(s["sigma"] > 0 for s in st if s["value"] >= C._value_at(10, h))
    # Bands: fat at the low end, the dense tail fibrous, myocardium between.
    tissue = {s["tissue"] for s in st if C._value_at(2, h) < s["value"] < C._value_at(4, h)}
    assert tissue == {"epicardial fat"}
    assert st[-1]["tissue"] == "valves and fibrous tissue"
    mid = [s for s in st if C._value_at(40, h) < s["value"] < C._value_at(60, h)]
    assert {s["tissue"] for s in mid} == {"myocardium"}
    # Colours in gamut; lighter with value through the tissue (the equalised lightness).
    t = np.array([s["target"] for s in st])
    assert t.min() >= 0 and t.max() <= 1
    L = C.linear_to_oklab(C.srgb_to_linear(np.array([s["target"] for s in st if C._value_at(10, h) < s["value"] < C._value_at(95, h)])))[:, 0]
    assert L[-1] - L[0] > 0.3


def test_membership_sums_to_one():
    h = np.asarray(_heart()["histogram"])
    v = np.linspace(h[0] - 0.05, h[-1] + 0.3, 300)
    w = C._membership(v, h, C.PALETTES["heart"])
    assert np.allclose(w.sum(axis=1), 1)


def test_lch_to_srgb_stays_in_gamut_and_keeps_hue():
    rgb = C.lch_to_srgb(0.6, 0.4, 30.0)  # far out of gamut: chroma lowered
    assert rgb.min() >= 0 and rgb.max() <= 1
    lab = C.linear_to_oklab(C.srgb_to_linear(rgb))
    assert abs(np.degrees(np.arctan2(lab[2], lab[1])) - 30) < 2


def test_the_built_presets_load():
    b = P.builtin()
    names = [n for n in b if n.startswith("Cinematic: ")]
    assert "Cinematic: heart" in names and len(names) == len(C.PALETTES)
    for n in names:
        p = b[n]
        assert p.tone == "filmic" and p.edge_mix > 0 and p.histogram and p.domain == "window"
        assert all(0 <= s.opacity <= 1 for s in p.stops) and max(s.opacity for s in p.stops) == pytest.approx(1)
        assert all(s.edge is not None for s in p.stops)


# ------------------------------------------------------------------ on the GPU
def _gpu():
    try:
        import cupy as cp
        cp.cuda.runtime.getDeviceCount()
        return True
    except Exception:
        return False


@pytest.mark.skipif(not _gpu(), reason="needs a CUDA GPU")
def test_tonemap_kernel_matches_numpy():
    import cupy as cp

    from ngplatform_render import kernels
    rng = np.random.default_rng(1)
    acc = np.concatenate([rng.uniform(0, 3, (64, 3)), np.ones((64, 1))], 1).astype(np.float32)
    for k, tone in enumerate(P.TONES):
        out = cp.zeros((64, 4), cp.uint8)
        R._kernels().get_function("tonemap")((1,), (64, 1), (cp.asarray(acc), np.float32(1.0), np.float32(1.0), out, np.int32(64), np.int32(1), np.int32(k)))
        want = np.round(R.tone_curve(acc[:, :3], tone) * 255)
        assert np.abs(cp.asnumpy(out)[:, :3].astype(int) - want).max() <= 1, tone
    assert kernels.OFFSETS["TONE"] > 0


@pytest.mark.skipif(not _gpu(), reason="needs a CUDA GPU")
def test_edges_take_the_edge_colour():
    """A ball lit head on: with edge_mix the rim (strong gradient) goes to the edge colour; the centre of a cut through
    it (no gradient) keeps the colour."""
    n = 48
    z, y, x = np.mgrid[:n, :n, :n]
    r = np.sqrt((x - 23.5) ** 2 + (y - 23.5) ** 2 + (z - 23.5) ** 2)
    data = np.clip((18 - r) * 60 + 128, 0, 255).astype(np.uint8)  # a soft-edged ball
    Rn = R.Renderer(0)
    try:
        Rn.set_volume(R.Volume(data, np.diag([1.0, 1.0, 1.0, 1.0]), 0.0, 255.0))
        vp = R.look_at((23.5, 23.5, -80.0), (23.5, 23.5, 23.5), (0, 1, 0), 40.0, 1.0, 1.0, 300.0)
        base = {"name": "e", "domain": "data", "density": 5.0, "shade_mix": 0.0, "exposure": 2.0, "tone": "filmic", "edge_scale": 400.0,
                "stops": [{"value": 0, "color": [0.8, 0.1, 0.1], "opacity": 0.0, "edge": [0.1, 0.8, 0.1]},
                          {"value": 100, "color": [0.8, 0.1, 0.1], "opacity": 1.0, "edge": [0.1, 0.8, 0.1]},
                          {"value": 255, "color": [0.8, 0.1, 0.1], "opacity": 1.0, "edge": [0.1, 0.8, 0.1]}]}
        imgs = {}
        for mix in (0.0, 1.0):
            Rn.set_view(R.RenderState(np.linalg.inv(vp), 64, 64, P.Preset.from_dict({**base, "edge_mix": mix}), denoise=False))
            Rn.step(64)
            imgs[mix] = Rn.image().astype(float)
        cov = imgs[0.0][..., 3] > 200
        green = lambda im: (im[..., 1] - im[..., 0])[cov].mean()  # noqa: E731
        assert green(imgs[1.0]) > green(imgs[0.0]) + 20
        # A cut through the middle: its face has no gradient, so it keeps the red.
        Rn.set_view(R.RenderState(np.linalg.inv(vp), 64, 64, P.Preset.from_dict({**base, "edge_mix": 1.0}), denoise=False,
                                  clips=[(0.0, 0.0, 1.0, -23.5)]))
        Rn.step(64)
        im = Rn.image().astype(float)
        c = im[26:38, 26:38]
        assert (c[..., 0] - c[..., 1]).mean() > 20
    finally:
        Rn.close()


def test_thin_keeps_what_interpolation_cannot_reproduce():
    v = np.linspace(0, 1, 50)
    stops = [{"value": float(x), "color": [float(x), 0.5, 0.2], "edge": [0.1, 0.1, 0.1], "opacity": float(min(1, 2 * x)),
              "specular": 0.2, "roughness": 0.4} for x in v]
    kept = C.thin(stops)
    # Straight lines with one corner (the opacity reaching 1 at 0.5): the ends and the corner's neighbours remain.
    assert kept[0] is stops[0] and kept[-1] is stops[-1] and len(kept) <= 5
    for s in stops:  # every dropped stop is reproduced by the kept ones within the tolerances
        i = np.searchsorted([k["value"] for k in kept], s["value"])
        a, b = kept[max(i - 1, 0)], kept[min(i, len(kept) - 1)]
        w = 0 if b["value"] == a["value"] else (s["value"] - a["value"]) / (b["value"] - a["value"])
        assert abs(a["opacity"] + (b["opacity"] - a["opacity"]) * w - s["opacity"]) <= C.THIN_TOL["opacity"] + 1e-9
