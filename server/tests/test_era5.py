"""ERA5 path: fake ARCO-ERA5 Zarr -> xarray -> nzthermo -> Icechunk -> API, on a global grid."""

import asyncio
import base64
import importlib
from datetime import datetime, timezone

import numpy as np
import pytest
from fastapi.testclient import TestClient

from tests import fakeera5

START = datetime(2026, 11, 18, tzinfo=timezone.utc)


@pytest.fixture(scope="module")
def mp():
    m = pytest.MonkeyPatch()
    yield m
    m.undo()


@pytest.fixture(scope="module")
def env(tmp_path_factory, mp):
    url = fakeera5.make_store(tmp_path_factory.mktemp("arco") / "era5.zarr", START)
    store_dir = tmp_path_factory.mktemp("icechunk_era5")
    for k, v in {
        "WX_STORE": "local", "WX_LOCAL_PATH": str(store_dir), "WX_MODELS": "era5", "WX_ERA5_URL": url,
        "WX_ERA5_STRIDE": "1", "WX_ERA5_HOURS": "0,6,12,18", "WX_LEVELS": "1000-100:25", "WX_DERIVE_STRIDE": "1", "WX_MAP_RES": "5",
    }.items():
        mp.setenv(k, v)
    from wxserver import config, era5
    config.get_settings.cache_clear()
    era5._dataset.cache_clear()
    return url


@pytest.fixture(scope="module")
def client(env):
    from wxserver import ingest
    asyncio.run(ingest.main_async(["once"]))  # latest complete day
    import wxserver.api as api
    importlib.reload(api)
    return TestClient(api.app)


def _band(js, name):
    return np.frombuffer(base64.b64decode(js["bands"][name]), "<f4").reshape(js["ny"], js["nx"])


def test_latest_run_uses_era5t_stop(env):
    from wxserver import config, era5
    run = era5.latest_run(config.get_settings())
    assert run == datetime(2026, 11, 19, tzinfo=timezone.utc)  # data end 19th 23Z, past valid_time_stop


def test_catalog_global(client):
    m = {x["id"]: x for x in client.get("/api/catalog").json()["models"]}["era5"]
    lon0, lat0, lon1, lat1 = m["bbox"]
    assert (lon0, lat0, lon1, lat1) == (-180, -90, 180, 90) and m["global"] is True
    assert m["kind"] == "reanalysis" and m["name"] == "ERA5 5° (ARCO)"
    r = m["runs"][0]
    assert r["run"] == "2026111900" and r["fhrs"] == [0, 6, 12, 18]
    assert r["levels"][0] == 1000 and r["levels"][-1] == 100 and 775 in r["levels"] and 275 not in r["levels"]


def test_global_maps(client):
    js = client.get("/api/map", params={"model": "era5", "fhr": 6, "level": "sfc", "bands": "t,u,v,iso,pr,sbcape"}).json()
    t = _band(js, "t")
    assert js["nx"] == 72 and js["ny"] == 36
    assert np.isfinite(t).mean() > 0.97
    assert np.nanmean(t[:3]) < np.nanmean(t[16:20]) - 20  # poles colder than tropics
    assert np.isfinite(t[:, 0]).all() and np.isfinite(t[:, -1]).all()  # both sides of the dateline
    z500 = _band(client.get("/api/map", params={"model": "era5", "fhr": 6, "level": "500", "bands": "iso,w"}).json(), "iso")
    assert 4800 < np.nanmedian(z500) < 6200


def test_default_res_fits_cell_limit(client, mp):
    import wxserver.api as api
    mp.setattr(api.settings, "map_res", 0.1)
    js = client.get("/api/map", params={"model": "era5", "fhr": 0, "bands": "t"}).json()
    assert js["nx"] * js["ny"] <= api.settings.max_map_cells and js["dlon"] > 0.1


def test_regular_grid_not_resampled_finer_than_native(client):
    js = client.get("/api/map", params={"model": "era5", "fhr": 0, "bands": "t", "res": 0.5}).json()
    assert js["dlon"] == 5 and js["nx"] == 72


def test_point_and_dateline(client):
    js = client.get("/api/point", params={"model": "era5", "lat": 42, "lon": -105}).json()
    assert js["grid_lon"] == -105 and js["h"] > 1500  # fake Rockies, from geopotential_at_surface
    s0 = js["steps"][0]
    assert len(s0["lev"]["w"]) == len(js["levels"]) and s0["sfc"]["T"] is not None
    assert s0["parcel"] is not None
    assert -90 <= s0["sun"]["el"] <= 90 and 0 <= s0["sun"]["az"] < 360
    for lon in (179.9, -179.9, 180.0):
        r = client.get("/api/point", params={"model": "era5", "lat": 0, "lon": lon})
        assert r.status_code == 200 and abs(abs(r.json()["grid_lon"]) - 180) < 0.01


def test_day_past_data_is_not_available(env):
    from wxserver import config, era5
    from wxserver.store import WxStore
    s = config.get_settings()
    n = asyncio.run(era5.ingest_run(datetime(2026, 11, 20, tzinfo=timezone.utc), s, WxStore(s)))
    assert n == 0


def test_solar_endpoint(client):
    js = client.get("/api/solar", params={"valid": "2026-11-29T12:00:00Z", "res": 2, "bands": "el,az"}).json()
    el = _band(js, "el")
    assert el.shape == (90, 180) and js["engine"] in ("torch_spa", "numpy")
    assert -22 < js["subsolar"]["lat"] < -21 and -4 < js["subsolar"]["lon"] < -2
    assert np.nanmax(el) > 88 and np.nanmin(el) < -88
    assert client.get("/api/solar", params={"valid": "noon"}).status_code == 400


def test_cache_headers(client):
    assert client.get("/api/map", params={"model": "era5", "fhr": 0, "bands": "t"}).headers["cache-control"] == "public, max-age=60"
    assert client.get("/api/catalog").headers["cache-control"] == "no-store"
    assert client.get("/api/map", params={"model": "nope", "fhr": 0}).headers.get("cache-control") == "no-store"
