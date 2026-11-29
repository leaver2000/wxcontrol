"""Solar geometry against rows of the NOAA Solar Calculator (40N 105W, 21 Jun 2010, times UTC),
the reference torch_spa's own tests use."""

from datetime import datetime, timezone

import numpy as np
import pytest

from wxserver import solar

NOAA = [  # time, elevation corrected for refraction, azimuth (deg cw from N)
    ("00:06", 25.16377753, 280.3651047),
    ("06:06", -25.23348197, 345.8691023),
    ("12:06", 5.114909026, 63.3553255),
    ("18:06", 69.68679203, 140.4221116),
    ("23:06", 36.6083928, 271.3624466),
]
ENGINES = ["numpy"] + (["torch_spa"] if solar.ENGINE == "torch_spa" else [])


def _t(hm):
    h, m = map(int, hm.split(":"))
    return datetime(2010, 6, 21, h, m, tzinfo=timezone.utc)


@pytest.mark.parametrize("engine", ENGINES)
def test_matches_noaa_calculator(engine):
    for hm, el, az in NOAA:
        a, e = solar.solar_point(_t(hm), 40.0, -105.0, engine=engine)
        assert abs(e - el) < (0.05 if engine == "numpy" else 0.6), (engine, hm, e, el)
        assert abs((a - az + 180) % 360 - 180) < (0.05 if engine == "numpy" else 0.6), (engine, hm, a, az)


def test_grid_shape_and_subsolar():
    valid = datetime(2026, 11, 29, 12, tzinfo=timezone.utc)
    lat, lon = np.arange(-90, 90.1, 1.0), np.arange(-180, 180, 1.0)
    az, el = solar.solar_grid(valid, lat, lon)
    assert az.shape == el.shape == (181, 360)
    slat, slon = solar.subsolar(valid)
    assert -22 < slat < -21 and -4 < slon < -2  # late November: dec ~ -21.5, EoT ~ +11.5 min
    j, i = np.unravel_index(np.argmax(el), el.shape)
    assert abs(lat[j] - slat) <= 1 and abs(lon[i] - slon) <= 1


@pytest.mark.skipif(solar.ENGINE != "torch_spa", reason="torch_spa not installed")
def test_torch_spa_agrees_with_numpy_on_a_global_grid():
    valid = datetime(2026, 3, 20, 6, 30, tzinfo=timezone.utc)
    lat, lon = np.arange(-89.5, 90, 1.0), np.arange(-179.5, 180, 1.0)
    _, e_t = solar.solar_grid(valid, lat, lon, engine="torch_spa")
    _, e_n = solar.solar_grid(valid, lat, lon, engine="numpy")
    assert np.nanmax(np.abs(e_t - e_n)) < 0.6
