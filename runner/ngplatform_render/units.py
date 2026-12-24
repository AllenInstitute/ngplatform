"""Units of length by name, for every reader of an image's or a store's own metadata. The page has the same table
(src/sdk/units.ts); tests/data/reader_vectors.json holds it for both sides' tests."""

from __future__ import annotations

#: SI prefixes: as spelled out (OME-NGFF), as a symbol (N5), and the power of ten.
_PREFIXES = (
    ("yotta", "Y", 24), ("zetta", "Z", 21), ("exa", "E", 18), ("peta", "P", 15), ("tera", "T", 12), ("giga", "G", 9),
    ("mega", "M", 6), ("kilo", "k", 3), ("hecto", "h", 2), ("deca", "da", 1), ("", "", 0), ("deci", "d", -1),
    ("centi", "c", -2), ("milli", "m", -3), ("micro", "\u00b5", -6), ("nano", "n", -9), ("pico", "p", -12),
    ("femto", "f", -15), ("atto", "a", -18), ("zepto", "z", -21), ("yocto", "y", -24),
)

#: Millimetres in one of each unit of length.
UNIT_MM: dict[str, float] = {
    **{name: float(f"1e{power + 3}") for long, symbol, power in _PREFIXES for name in (f"{long}meter", f"{symbol}m")},
    "um": 1e-3,
    # µ is written as the micro sign (above) or the Greek letter, which look the same; so are Å and the Ångström sign.
    "\u03bcm": 1e-3, "micron": 1e-3, "microns": 1e-3, "angstrom": 1e-7, "\u00c5": 1e-7, "\u212b": 1e-7,
    "inch": 25.4, "foot": 304.8, "yard": 914.4, "mile": 1609344.0, "parsec": 3.085677581491367e19,
}


def unit_mm(unit: str, what: str) -> float:
    """Millimetres in one `unit`: a symbol as written (Mm is not mm), a name spelled out in any case. A ValueError for
    a name that is not a unit of length known here, `what` saying what is in it (a store's address and axis)."""
    name = unit if unit in UNIT_MM else unit.lower()
    if name not in UNIT_MM or (name != unit and len(name) <= 3):
        raise ValueError(f'{what} is in "{unit}", which is not a unit of length known here (such as millimeter, micrometer or nm), so its size cannot be told')
    return UNIT_MM[name]
