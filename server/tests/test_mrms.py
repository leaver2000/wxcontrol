"""MRMS + ProbSevere: fake noaa-mrms-pds (paginated S3 listings) -> ingest -> Icechunk ring -> API."""

import asyncio
import base64
import importlib
from datetime import datetime, timezone

import numpy as np
import pytest
from fastapi.testclient import TestClient

from tests import fakemrms, fakenoaa

T0 = datetime(2026, 11, 29, 18, tzinfo=timezone.utc)
GAP = {f"18:{m:02d} mesh" for m in range(34, 47)}  # no MESH file within ±5 min of 18:40


@pytest.fixture(scope="module")
def mp():
    m = pytest.MonkeyPatch()
    yield m
    m.undo()


@pytest.fixture(scope="module")
def env(tmp_path_factory, mp):
    from wxserver import mrms
    root = tmp_path_factory.mktemp("mrms_bucket")
    fakemrms.make_bucket(root, T0, 70, {k: v[0] for k, v in mrms.PRODUCTS.items()}, skip=GAP)
    base, _srv = fakenoaa.serve(root)
    for k, v in {
        "WX_STORE": "local", "WX_LOCAL_PATH": str(tmp_path_factory.mktemp("icechunk_mrms")), "WX_MODELS": "mrms",
        "WX_MRMS_BASE_URL": base, "WX_MRMS_EVERY_MIN": "10", "WX_MRMS_RETAIN_HOURS": "1", "WX_MRMS_STRIDE": "1", "FAKE_MAX_KEYS": "7",
    }.items():
        mp.setenv(k, v)
    from wxserver import config
    config.get_settings.cache_clear()
    return base


def _ingest(end: str):
    from wxserver import ingest
    asyncio.run(ingest.main_async(["once", "--model", "mrms", "--run", end]))


@pytest.fixture(scope="module")
def client(env):
    _ingest("202611291900")
    import wxserver.api as api
    importlib.reload(api)
    return TestClient(api.app)


def _band(js, name):
    return np.frombuffer(base64.b64decode(js["bands"][name]), "<f4").reshape(js["ny"], js["nx"])


def test_catalog_lists_the_window(client):
    o = client.get("/api/catalog").json()["obs"]
    assert [t[11:16] for t in o["times"]] == ["18:10", "18:20", "18:30", "18:40", "18:50", "19:00"]
    assert o["probsevere"] == [3] * 6 and {p["key"] for p in o["products"]} == {"refl", "prate", "mesh", "rot"}
    lon0, lat0, lon1, lat1 = o["bbox"]
    assert abs(lon0 + 130) < 0.01 and abs(lat1 - 55) < 0.01 and o["res"] == pytest.approx(0.1)


def test_obs_map_values_and_coverage(client):
    js = client.get("/api/obs/map", params={"time": "2026-11-29T18:31:00Z", "products": "refl,prate,mesh"}).json()
    assert js["valid"].startswith("2026-11-29T18:30")
    r = _band(js, "refl")
    assert np.nanmax(r) > 55
    assert np.isnan(r[50, 10]) and r[300, 600] == -30  # offshore: no coverage; inland: no echo
    assert np.nanmax(_band(js, "mesh")) > 20


def test_coarsening_keeps_peaks_and_averages_rain(client):
    full = client.get("/api/obs/map", params={"time": "2026-11-29T18:30:00Z", "products": "refl,prate"}).json()
    coarse = client.get("/api/obs/map", params={"time": "2026-11-29T18:30:00Z", "products": "refl,prate", "res": 0.5}).json()
    assert coarse["dlon"] == pytest.approx(0.5) and coarse["nx"] == 140
    assert np.nanmax(_band(coarse, "refl")) == pytest.approx(np.nanmax(_band(full, "refl")))
    assert np.nanmax(_band(coarse, "prate")) < np.nanmax(_band(full, "prate"))
    sub = client.get("/api/obs/map", params={"time": "2026-11-29T18:30:00Z", "lon0": -105, "lon1": -95, "lat0": 30, "lat1": 40}).json()
    assert 100 <= sub["nx"] <= 102 and 100 <= sub["ny"] <= 102


def test_missing_product_is_nan_not_stale(client):
    js = client.get("/api/obs/map", params={"time": "2026-11-29T18:40:00Z", "products": "refl,mesh"}).json()
    assert np.isnan(_band(js, "mesh")).all() and np.nanmax(_band(js, "refl")) > 50


def test_time_tolerance(client):
    assert client.get("/api/obs/map", params={"time": "2026-11-29T16:00:00Z"}).status_code == 404
    assert client.get("/api/obs/map", params={"time": "2026-11-29T18:12:00Z", "tol": 1}).status_code == 404
    assert client.get("/api/obs/map", params={"time": "noon"}).status_code == 400


def test_point_series(client):
    from tests.fakemrms import storm_state
    _, la, lo, _, _ = storm_state(T0, datetime(2026, 11, 29, 18, 30, tzinfo=timezone.utc))[0]
    js = client.get("/api/obs/point", params={"lat": la, "lon": lo, "radius_km": 10}).json()
    assert len(js["times"]) == 6 and len(js["refl"]) == 6
    k = js["times"].index("2026-11-29T18:30:00+00:00")
    assert js["refl"][k] > 50 and js["rot"][k] > 0.005 and js["prate"][k] > 10
    assert js["refl"][0] < js["refl"][k]  # the storm had not arrived at 18:10
    assert client.get("/api/obs/point", params={"lat": 10, "lon": -100}).status_code == 404


def test_probsevere_objects(client):
    js = client.get("/api/probsevere", params={"time": "2026-11-29T18:30:00Z"}).json()
    f = {x["id"]: x for x in js["features"]}
    assert set(f) == {"1001", "1002", "1003"} and js["product"] == "ProbSevere 3.0"
    a = f["1001"]
    assert a["ps"] > 50 and a["tor"] > 10 and a["mesh_in"] > 0.5 and a["mlcape"] == 2150  # numeric strings parsed
    assert a["u"] == 15 and a["v"] == 5  # MOTION_SOUTH = -5 -> moving north at 5 m/s
    assert a["lines"][0].startswith("ProbSevere:") and len(a["lines"]) == 2  # empty LINE03 dropped
    assert a["poly"][0] == a["poly"][-1] and len(a["poly"]) == 13


def test_probsevere_track(client):
    js = client.get("/api/probsevere/track", params={"id": "1001"}).json()
    tr = js["track"]
    assert len(tr) == 6
    assert [r["ps"] for r in tr] == sorted(r["ps"] for r in tr) and tr[-1]["lon"] > tr[0]["lon"]
    assert client.get("/api/probsevere/track", params={"id": "nope"}).status_code == 404


def test_ring_overwrites_oldest(client):
    import wxserver.api as api
    _ingest("202611291910")
    api.store()._ro = None  # drop the API's cached reader
    o = client.get("/api/catalog").json()["obs"]
    assert [t[11:16] for t in o["times"]] == ["18:20", "18:30", "18:40", "18:50", "19:00", "19:10"]


def test_probsevere_alternate_prefix(tmp_path, env):
    from wxserver import config, mrms
    from wxserver.fetch import Fetcher
    fakemrms.make_bucket(tmp_path, T0, 4, {"refl": mrms.PRODUCTS["refl"][0]}, ps_prefix="ProbSevere/PROBSEVERE/{date}/")
    base, _srv = fakenoaa.serve(tmp_path)
    s = config.get_settings().model_copy(update={"mrms_base_url": base})

    async def go():
        f = Fetcher()
        try:
            return await mrms.Catalog(f, s).nearest("ps", datetime(2026, 11, 29, 18, 2, tzinfo=timezone.utc), mrms.timedelta(minutes=5))
        finally:
            await f.close()

    key = asyncio.run(go())
    assert key.startswith("ProbSevere/PROBSEVERE/20261129/MRMS_PROBSEVERE_20261129_1802")
