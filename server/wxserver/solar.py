"""Solar geometry for the globe's day/night shading and the 3D scene's sun.

Uses `torch_spa <https://github.com/leaver2000/torch_spa>`_ (the NOAA solar-position algorithm in
PyTorch) when it is installed, which evaluates a whole global grid in one vectorised call. Without
torch, a NumPy implementation of the same NOAA algorithm is used, so torch stays optional.

Times go to torch_spa as ``datetime64[ns]``: torch_time reads any datetime64 array as nanoseconds
whatever its unit, so pandas 3's default microsecond timestamps would otherwise collapse to 1970.
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone

import numpy as np

log = logging.getLogger("wxserver.solar")

try:  # optional heavy dependency
    import torch  # noqa: F401
    from torch_spa import solar_position as _torch_solar_position

    ENGINE = "torch_spa"
except Exception:  # pragma: no cover - depends on the image
    _torch_solar_position = None
    ENGINE = "numpy"


def _ns(valid: datetime) -> np.ndarray:
    if valid.tzinfo is not None:
        valid = valid.astimezone(timezone.utc).replace(tzinfo=None)
    return np.array([np.datetime64(valid, "ns")])


def _refraction(el: np.ndarray) -> np.ndarray:
    """NOAA approximation of atmospheric refraction (degrees) at apparent elevation ``el``."""
    te = np.tan(np.radians(el))
    r = np.where(
        el > 85, 0.0,
        np.where(el > 5, 58.1 / te - 0.07 / te**3 + 0.000086 / te**5,
                 np.where(el > -0.575, 1735 + el * (-518.2 + el * (103.4 + el * (-12.79 + el * 0.711))), -20.772 / te)),
    )
    return r / 3600.0


def _sun_terms(valid: datetime) -> tuple[float, float, float]:
    """(fraction of the UTC day, declination in radians, equation of time in minutes), NOAA equations."""
    t = _ns(valid)[0].astype(np.int64) / 1e9
    jc = (t / 86400.0 + 2440587.5 - 2451545.0) / 36525.0
    l0 = (280.46646 + jc * (36000.76983 + jc * 0.0003032)) % 360
    m = np.radians(357.52911 + jc * (35999.05029 - 0.0001537 * jc))
    e = 0.016708634 - jc * (0.000042037 + 0.0000001267 * jc)
    c = np.sin(m) * (1.914602 - jc * (0.004817 + 0.000014 * jc)) + np.sin(2 * m) * (0.019993 - 0.000101 * jc) + np.sin(3 * m) * 0.000289
    omega = np.radians(125.04 - 1934.136 * jc)
    app_long = np.radians(l0 + c - 0.00569 - 0.00478 * np.sin(omega))
    eps0 = 23 + (26 + (21.448 - jc * (46.815 + jc * (0.00059 - jc * 0.001813))) / 60) / 60
    eps = np.radians(eps0 + 0.00256 * np.cos(omega))
    decl = np.arcsin(np.sin(eps) * np.sin(app_long))
    y = np.tan(eps / 2) ** 2
    l0r = np.radians(l0)
    eot = 4 * np.degrees(y * np.sin(2 * l0r) - 2 * e * np.sin(m) + 4 * e * y * np.sin(m) * np.cos(2 * l0r) - 0.5 * y * y * np.sin(4 * l0r) - 1.25 * e * e * np.sin(2 * m))
    return float((t / 86400.0) % 1.0), float(decl), float(eot)


def _numpy_solar_position(valid: datetime, lat: np.ndarray, lon: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """NOAA solar calculator equations; ``lat``/``lon`` broadcast together. Returns (azimuth, elevation) in degrees."""
    frac_day, decl, eot = _sun_terms(valid)
    tst = (frac_day * 1440 + eot + 4 * lon) % 1440  # true solar time, minutes
    ha = np.radians(tst / 4 - 180)
    phi = np.radians(lat)
    zen = np.arccos(np.clip(np.sin(phi) * np.sin(decl) + np.cos(phi) * np.cos(decl) * np.cos(ha), -1, 1))
    el = 90 - np.degrees(zen)
    el = el + _refraction(el)
    with np.errstate(invalid="ignore", divide="ignore"):
        ca = np.clip((np.sin(phi) * np.cos(zen) - np.sin(decl)) / (np.cos(phi) * np.sin(zen)), -1, 1)
    acs = np.degrees(np.arccos(ca))
    az = np.where(ha > 0, (acs + 180) % 360, (540 - acs) % 360)
    return az, el


def solar_grid(valid: datetime, lat1d: np.ndarray, lon1d: np.ndarray, engine: str | None = None) -> tuple[np.ndarray, np.ndarray]:
    """Sun azimuth and elevation (degrees, float32) on the grid ``lat1d`` x ``lon1d``: shape (ny, nx)."""
    lat1d = np.asarray(lat1d, np.float64)
    lon1d = np.asarray(lon1d, np.float64)
    use = engine or ENGINE
    if use == "torch_spa" and _torch_solar_position is not None:
        import torch

        sp = _torch_solar_position(_ns(valid), torch.from_numpy(lat1d), torch.from_numpy(lon1d))  # meshgrid (ij)
        az, el = (x.squeeze(0).numpy() for x in sp)
        return az.astype(np.float32), el.astype(np.float32)
    LO, LA = np.meshgrid(lon1d, lat1d)
    az, el = _numpy_solar_position(valid, LA, LO)
    return az.astype(np.float32), el.astype(np.float32)


def solar_point(valid: datetime, lat: float, lon: float, engine: str | None = None) -> tuple[float, float]:
    az, el = solar_grid(valid, np.array([lat]), np.array([lon]), engine)
    return float(az[0, 0]), float(el[0, 0])


def subsolar(valid: datetime) -> tuple[float, float]:
    """Latitude/longitude where the sun is overhead: the declination, and where true solar time is noon."""
    frac_day, decl, eot = _sun_terms(valid)
    lon = -(frac_day * 1440 + eot - 720) / 4
    return float(np.degrees(decl)), float((lon + 180) % 360 - 180)
