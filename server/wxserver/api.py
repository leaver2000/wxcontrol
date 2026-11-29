"""Read API for the Wx Analysis Console.

GET /api/health
GET /api/catalog                     models, runs, available forecast hours and levels
GET /api/map    model run fhr level  fields resampled from the native grid onto a regular lat/lon
                bands bbox res       grid; float32 little-endian, base64 per band
GET /api/point  model run lat lon    every stored forecast hour at the nearest grid point: the
                                     column, surface values, nzthermo parcel analysis and sun position
GET /api/obs/map    products time [tol] [bbox] [res]   MRMS grids nearest a time (block max; mean for precip rate)
GET /api/obs/point  lat lon [radius_km]               MRMS time series at a point (max within the radius)
GET /api/probsevere time [tol]                        ProbSevere v3 storm objects nearest a time
GET /api/probsevere/track id                          one storm object's history across the stored times
GET /api/solar  valid res bands      subsolar point and sun elevation/azimuth on a global grid
                                     (torch_spa when installed, else NumPy; see solar.py)
"""

from __future__ import annotations

import base64
import json
import logging
import threading
import warnings
from datetime import datetime, timedelta, timezone
from functools import lru_cache

import numpy as np
from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from scipy.spatial import cKDTree

from . import mrms, solar, thermo
from .config import get_settings
from .store import WxStore, parse_run

log = logging.getLogger("wxserver.api")
settings = get_settings()
app = FastAPI(title="wxserver", version="0.1.0")
app.add_middleware(GZipMiddleware, minimum_size=2048)
app.add_middleware(CORSMiddleware, allow_origins=settings.cors_origins.split(","), allow_methods=["GET"], allow_headers=["*"])

_store: WxStore | None = None
_lock = threading.Lock()


def store() -> WxStore:
    global _store
    with _lock:
        if _store is None:
            _store = WxStore(settings)
        return _store


def _xyz(lat, lon):
    la, lo = np.radians(lat), np.radians(lon)
    return np.stack([np.cos(la) * np.cos(lo), np.cos(la) * np.sin(lo), np.sin(la)], -1)


class GridIndex:
    """Nearest-neighbour lookup on a curvilinear grid (any projection) via a KD-tree on the sphere."""

    def __init__(self, lat: np.ndarray, lon: np.ndarray):
        self.shape = lat.shape
        self.tree = cKDTree(_xyz(lat.ravel().astype(np.float64), lon.ravel().astype(np.float64)))
        ny, nx = lat.shape
        d = _xyz(lat[ny // 2, nx // 2], lon[ny // 2, nx // 2]) - _xyz(lat[ny // 2, nx // 2 + 1], lon[ny // 2, nx // 2 + 1])
        self.spacing = float(np.linalg.norm(d))  # chord length of one grid step

    def query(self, lat, lon, max_steps: float = 1.5):
        dist, k = self.tree.query(_xyz(lat, lon), distance_upper_bound=self.spacing * max_steps, workers=-1)
        ok = np.isfinite(dist)
        k = np.where(ok, k, 0)
        j, i = np.unravel_index(k, self.shape)
        return j, i, ok


@lru_cache(maxsize=4)
def grid_index(model: str, grid_id: str) -> GridIndex:
    g = store().reader()[f"{model}/grid"]
    return GridIndex(g["lat"][:], g["lon"][:])


def _model(model: str):
    root = store().reader()
    if model not in root:
        raise HTTPException(404, f"unknown model {model}")
    return root[model]


def _run(model: str, run: str | None):
    mg = _model(model)
    keys = sorted((k for k in mg["runs"].group_keys() if mg["runs"][k].attrs.get("done")), reverse=True)
    if not keys:
        raise HTTPException(404, f"no runs stored for {model}")
    rk = keys[0] if run in (None, "", "latest") else run
    if rk not in keys:
        raise HTTPException(404, f"run {rk} not stored for {model}")
    return mg, mg["runs"][rk], rk


def _b64(a: np.ndarray) -> str:
    return base64.b64encode(np.ascontiguousarray(a, dtype="<f4").tobytes()).decode()


# Data responses are cacheable for a minute, so several linked browser windows asking for the same
# map, point or observation share one fetch through the browser's HTTP cache. Catalog and health stay fresh.
CACHEABLE = ("/api/map", "/api/point", "/api/obs/", "/api/probsevere", "/api/solar")


@app.middleware("http")
async def cache_headers(request, call_next):
    resp = await call_next(request)
    if request.method == "GET" and resp.status_code == 200 and request.url.path.startswith(CACHEABLE):
        resp.headers.setdefault("Cache-Control", f"public, max-age={settings.cache_seconds}")
    elif request.url.path.startswith("/api/"):
        resp.headers.setdefault("Cache-Control", "no-store")
    return resp


@app.get("/api/health")
def health():
    return {"ok": True, "store": settings.store, "solar_engine": solar.ENGINE}


@app.get("/api/catalog")
def catalog():
    return {"models": store().catalog(), "obs": obs_catalog()}


SFC_BANDS = {"t": "s_t2m", "td": "s_td2m", "u": "s_u10", "v": "s_v10", "iso": "s_mslp", "cf": "s_tcc", "pr": "s_prate", "sn": "s_csnow", "refc": "s_refc", "gust": "s_gust", "psfc": "s_psfc", "sbcape": "s_sbcape", "sbcin": "s_sbcin", "mucape": "s_mucape", "mlcape": "s_mlcape", "lcl": "s_lcl", "li": "s_li"}
LEVEL_BANDS = {"t": "m_t", "td": "m_td", "u": "m_u", "v": "m_v", "iso": "m_z", "w": "m_w"}
SFC_ONLY = {"pr", "sn", "refc", "gust", "psfc", "sbcape", "sbcin", "mucape", "mlcape", "lcl", "li"}


@app.get("/api/map")
def map_fields(
    model: str,
    fhr: int,
    level: str = "sfc",
    run: str | None = None,
    bands: str = "t,rh,u,v,iso,cf,bg,pr,sn",
    bbox: str | None = None,
    res: float | None = None,
):
    mg, rg, rk = _run(model, run)
    a = rg.attrs
    if fhr not in a["done"]:
        raise HTTPException(404, f"f{fhr:03d} not stored for {model} {rk}")
    fi = a["fhrs"].index(fhr)
    want = [b.strip() for b in bands.split(",") if b.strip()]
    lon0, lat0, lon1, lat1 = (float(x) for x in bbox.split(",")) if bbox else mg.attrs["bbox"]
    if res is None:  # default: map_res, coarsened as needed so a large (e.g. global) bbox fits the cell limit
        area = max((lon1 - lon0) * (lat1 - lat0), 1e-6)
        res = max(settings.map_res, float(np.ceil(np.sqrt(area / settings.max_map_cells) * 100) / 100))
    res = max(float(res), 0.01)
    if mg.attrs.get("grid_type") == "regular_ll" and mg.attrs.get("nx"):  # never resample a lat/lon grid finer than native (blocky NN)
        res = max(res, 360.0 / mg.attrs["nx"] if mg.attrs.get("global") else res)
    nx, ny = int(np.ceil((lon1 - lon0) / res)), int(np.ceil((lat1 - lat0) / res))
    if nx * ny > settings.max_map_cells:
        raise HTTPException(400, f"{nx}x{ny} cells exceeds limit; use a coarser res or smaller bbox")
    lons = lon0 + (np.arange(nx) + 0.5) * res
    lats = lat0 + (np.arange(ny) + 0.5) * res
    LO, LA = np.meshgrid(lons, lats)
    gi = grid_index(model, mg.attrs["grid_id"])
    j, i, ok = gi.query(LA.ravel(), LO.ravel())
    if not ok.any():
        raise HTTPException(404, "bbox does not overlap the model domain")
    j0, j1, i0, i1 = j[ok].min(), j[ok].max() + 1, i[ok].min(), i[ok].max() + 1
    jj, ii = j - j0, i - i0

    is_sfc = level.lower() in ("sfc", "surface")
    li = None
    if not is_sfc:
        try:
            li = [float(x) for x in a["levels"]].index(float(level))
        except ValueError:
            raise HTTPException(404, f"level {level} not stored; have {a['levels']}") from None

    cache: dict[str, np.ndarray] = {}

    def plane(name: str) -> np.ndarray:
        if name not in cache:
            arr = rg[name]
            cache[name] = arr[fi, li, j0:j1, i0:i1] if name.startswith("m_") else arr[fi, j0:j1, i0:i1]
        return cache[name]

    def pick(name: str) -> np.ndarray:
        out = plane(name)[jj, ii].astype(np.float32)
        out[~ok] = np.nan
        return out.reshape(ny, nx)

    out: dict[str, str] = {}
    for b in want:
        if b == "rh":
            t = pick(SFC_BANDS["t"] if is_sfc else LEVEL_BANDS["t"])
            td = pick(SFC_BANDS["td"] if is_sfc else LEVEL_BANDS["td"])
            out[b] = _b64(thermo.rh_from_td(t, td))
        elif b == "cf" and not is_sfc:
            rh = thermo.rh_from_td(pick("m_t"), pick("m_td"))
            out[b] = _b64(np.clip((rh - 72) / 26, 0, 1) ** 1.3)
        elif b == "bg":
            out[b] = _b64(np.zeros((ny, nx), np.float32) if is_sfc else (pick("s_psfc") < a["levels"][li]).astype(np.float32))
        elif is_sfc and b in SFC_BANDS:
            out[b] = _b64(pick(SFC_BANDS[b]))
        elif not is_sfc and b in LEVEL_BANDS:
            if LEVEL_BANDS[b] in rg:  # runs ingested before a field was added simply lack it
                out[b] = _b64(pick(LEVEL_BANDS[b]))
        elif not is_sfc and b in SFC_ONLY and b in SFC_BANDS:
            out[b] = _b64(pick(SFC_BANDS[b]))
    init = datetime.fromisoformat(a["init"])
    return {
        "model": model, "run": rk, "fhr": fhr, "valid": (init + timedelta(hours=fhr)).isoformat(), "level": "sfc" if is_sfc else a["levels"][li],
        "lon0": lon0, "lat0": lat0, "dlon": res, "dlat": res, "nx": nx, "ny": ny, "bands": out,
    }


@app.get("/api/point")
def point(model: str, lat: float, lon: float, run: str | None = None):
    mg, rg, rk = _run(model, run)
    a = rg.attrs
    gi = grid_index(model, mg.attrs["grid_id"])
    j, i, ok = gi.query(np.array([lat]), np.array([lon]), max_steps=3)
    if not ok[0]:
        raise HTTPException(404, "point is outside the model domain")
    j, i = int(j[0]), int(i[0])
    fhrs = a["fhrs"]
    done = [f for f in fhrs if f in a["done"]]
    idx = [fhrs.index(f) for f in done]
    levels = np.asarray(a["levels"], np.float64)
    col = {v: rg[f"c_{v}"][:, :, j, i][idx] for v in ("z", "t", "td", "u", "v", "w") if f"c_{v}" in rg}
    sf = {k: rg[f"s_{k}"][:, j, i][idx] for k in ("t2m", "td2m", "u10", "v10", "psfc", "mslp", "gust", "prate", "csnow", "tcc", "refc", "sbcape", "mucape", "mlcape", "li")}
    g = mg["grid"]
    hgt = float(g["hgt"][j, i])
    P, T, D = thermo.surface_profiles(levels, col["t"].astype(np.float64), col["td"].astype(np.float64), sf["psfc"].astype(np.float64), sf["t2m"].astype(np.float64), sf["td2m"].astype(np.float64))
    parcels = thermo.sounding_parcels(P, T, D)
    init = datetime.fromisoformat(a["init"])

    def r(x, nd=2):
        x = float(x)
        return None if not np.isfinite(x) else round(x, nd)

    steps = []
    for n, f in enumerate(done):
        steps.append({
            "fhr": f,
            "valid": (init + timedelta(hours=f)).isoformat(),
            "sfc": {"p": r(sf["psfc"][n]), "T": r(sf["t2m"][n]), "Td": r(sf["td2m"][n]), "u": r(sf["u10"][n]), "v": r(sf["v10"][n]), "gust": r(sf["gust"][n]), "mslp": r(sf["mslp"][n]), "pr": r(sf["prate"][n], 3), "snow": bool(sf["csnow"][n] >= 0.5), "tcc": r(sf["tcc"][n]), "refc": r(sf["refc"][n], 1)},
            "lev": {k: [r(x, 3 if k == "w" else 2) for x in col[k][n]] for k in col},
            "parcel": parcels[n],
            "sun": dict(zip(("az", "el"), (r(x, 2) for x in solar.solar_point(init + timedelta(hours=f), float(g["lat"][j, i]), float(g["lon"][j, i]))))),
        })
    return {
        "model": model, "run": rk, "init": a["init"], "lat": lat, "lon": lon, "grid_lat": r(g["lat"][j, i], 4), "grid_lon": r(g["lon"][j, i], 4), "h": r(hgt, 1), "levels": a["levels"], "steps": steps,
    }


@app.get("/api/solar")
def solar_field(valid: str, res: float = Query(1.0, ge=0.1, le=10.0), bands: str = "el"):
    try:
        t = datetime.fromisoformat(valid.replace("Z", "+00:00"))
    except ValueError:
        raise HTTPException(400, "valid must be an ISO 8601 time") from None
    if t.tzinfo is None:
        t = t.replace(tzinfo=timezone.utc)
    lat0, lon0 = -90 + res / 2, -180 + res / 2
    lats = lat0 + np.arange(int(round(180 / res))) * res
    lons = lon0 + np.arange(int(round(360 / res))) * res
    want = {b.strip() for b in bands.split(",") if b.strip()}
    az, el = solar.solar_grid(t, lats, lons) if want & {"az", "el"} else (None, None)
    slat, slon = solar.subsolar(t)
    out = {k: _b64(v) for k, v in (("el", el), ("az", az)) if k in want and v is not None}
    return {
        "valid": t.astimezone(timezone.utc).isoformat(), "engine": solar.ENGINE, "subsolar": {"lat": round(slat, 3), "lon": round(slon, 3)},
        "lon0": lon0, "lat0": lat0, "dlon": res, "dlat": res, "nx": len(lons), "ny": len(lats), "bands": out,
    }


# ------------------------------------------------------------------ observations (MRMS, ProbSevere)
def _obs():
    try:
        return store().reader()["obs"]
    except KeyError:
        return None


def _iso(ts: int) -> str:
    return datetime.fromtimestamp(int(ts), timezone.utc).isoformat()


def _obs_slots(og) -> list[tuple[int, int]]:
    """(epoch seconds, slot) for the slots inside the retention window, oldest first."""
    t = og["times"][:]
    if not t.any():
        return []
    newest = int(t.max())
    keep = newest - int(settings.mrms_retain_hours * 3600)
    return sorted((int(x), i) for i, x in enumerate(t) if x and x > keep - 1)


def obs_catalog() -> dict | None:
    og = _obs()
    if og is None:
        return None
    a = dict(og.attrs)
    sl = _obs_slots(og)
    nps = og["nps"][:]
    g = a["grid"]
    return {
        "source": "MRMS (noaa-mrms-pds)", "every_min": a["every_min"],
        "times": [_iso(t) for t, _ in sl], "probsevere": [int(nps[i]) for _, i in sl],
        "products": [{"key": k, "name": mrms.PRODUCTS[k][2], "units": mrms.PRODUCTS[k][1]} for k in a["products"]],
        "bbox": [g["lon0"] - g["dlon"] / 2, g["lat0"] - g["dlat"] / 2, g["lon0"] + (g["nx"] - 0.5) * g["dlon"], g["lat0"] + (g["ny"] - 0.5) * g["dlat"]],
        "res": g["dlon"],
    }


def _obs_pick(og, time: str, tol: float) -> tuple[int, int]:
    try:
        want = datetime.fromisoformat(time.replace("Z", "+00:00"))
    except ValueError:
        raise HTTPException(400, "time must be ISO 8601") from None
    want = want if want.tzinfo else want.replace(tzinfo=timezone.utc)
    sl = _obs_slots(og)
    if not sl:
        raise HTTPException(404, "no MRMS data stored")
    t, i = min(sl, key=lambda x: abs(x[0] - want.timestamp()))
    if abs(t - want.timestamp()) > tol * 60:
        raise HTTPException(404, f"no MRMS sample within {tol:g} min of {want.isoformat()}")
    return t, i


@app.get("/api/obs/map")
def obs_map(time: str, products: str = "refl", tol: float = Query(20, ge=0, le=180),
            lon0: float | None = None, lat0: float | None = None, lon1: float | None = None, lat1: float | None = None, res: float | None = None):
    og = _obs()
    if og is None:
        raise HTTPException(404, "no MRMS data stored")
    a = dict(og.attrs)
    g = a["grid"]
    t, slot = _obs_pick(og, time, tol)
    bb = obs_catalog()["bbox"]
    lon0, lat0, lon1, lat1 = (bb[0] if lon0 is None else lon0), (bb[1] if lat0 is None else lat0), (bb[2] if lon1 is None else lon1), (bb[3] if lat1 is None else lat1)
    i0 = int(np.clip(np.floor((lon0 - g["lon0"]) / g["dlon"]), 0, g["nx"] - 1)); i1 = int(np.clip(np.ceil((lon1 - g["lon0"]) / g["dlon"]) + 1, i0 + 1, g["nx"]))
    j0 = int(np.clip(np.floor((lat0 - g["lat0"]) / g["dlat"]), 0, g["ny"] - 1)); j1 = int(np.clip(np.ceil((lat1 - g["lat0"]) / g["dlat"]) + 1, j0 + 1, g["ny"]))
    k = max(1, int(round((res or 0) / g["dlon"])))
    while ((i1 - i0) // k) * ((j1 - j0) // k) > settings.max_map_cells:
        k += 1
    bands = {}
    for key in (b.strip() for b in products.split(",") if b.strip()):
        if key not in a["products"]:
            raise HTTPException(400, f"unknown product {key} (have {', '.join(a['products'])})")
        bands[key] = _b64(mrms.block(og[key][slot, j0:j1, i0:i1], k, k, mrms.PRODUCTS[key][3]))
    ny, nx = (j1 - j0) // k, (i1 - i0) // k
    h = (k - 1) / 2
    return {"valid": _iso(t), "lon0": g["lon0"] + (i0 + h) * g["dlon"], "lat0": g["lat0"] + (j0 + h) * g["dlat"],
            "dlon": g["dlon"] * k, "dlat": g["dlat"] * k, "nx": nx, "ny": ny, "bands": bands}


@app.get("/api/obs/point")
def obs_point(lat: float, lon: float, radius_km: float = Query(5.0, ge=0, le=50)):
    og = _obs()
    if og is None:
        raise HTTPException(404, "no MRMS data stored")
    a = dict(og.attrs)
    g = a["grid"]
    j = int(round((lat - g["lat0"]) / g["dlat"])); i = int(round((lon - g["lon0"]) / g["dlon"]))
    if not (0 <= j < g["ny"] and 0 <= i < g["nx"]):
        raise HTTPException(404, "point outside the MRMS domain")
    rj = int(np.ceil(radius_km / (111.2 * g["dlat"]))); ri = int(np.ceil(radius_km / (111.2 * g["dlon"] * max(0.2, np.cos(np.radians(lat))))))
    js, is_ = slice(max(0, j - rj), j + rj + 1), slice(max(0, i - ri), i + ri + 1)
    sl = _obs_slots(og)
    idx = [s for _, s in sl]
    out = {"lat": g["lat0"] + j * g["dlat"], "lon": g["lon0"] + i * g["dlon"], "radius_km": radius_km, "times": [_iso(t) for t, _ in sl]}
    for key in a["products"]:
        win = og[key].oindex[idx, js, is_] if idx else np.zeros((0, 1, 1), np.float32)
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", RuntimeWarning)  # windows with no coverage stay NaN
            v = np.nanmean(win, axis=(1, 2)) if mrms.PRODUCTS[key][3] == "mean" else np.nanmax(win, axis=(1, 2))
        out[key] = [None if not np.isfinite(x) else round(float(x), 4 if key == "rot" else 2) for x in v]
    return out


@lru_cache(maxsize=64)
def _ps_doc(slot: int, t: int) -> dict:
    og = _obs()
    raw = str(og["ps"][slot]) if og is not None else ""
    return json.loads(raw) if raw else {"features": []}


@app.get("/api/probsevere")
def probsevere(time: str, tol: float = Query(20, ge=0, le=180)):
    og = _obs()
    if og is None:
        raise HTTPException(404, "no MRMS data stored")
    t, slot = _obs_pick(og, time, tol)
    if int(og["nps"][slot]) < 0:
        raise HTTPException(404, "no ProbSevere file for that time")
    d = _ps_doc(slot, t)
    return {"valid": _iso(t), "file": d.get("file"), "product": d.get("product"), "features": d["features"]}


@app.get("/api/probsevere/track")
def probsevere_track(id: str):
    og = _obs()
    if og is None:
        raise HTTPException(404, "no MRMS data stored")
    nps = og["nps"][:]
    rows = []
    for t, slot in _obs_slots(og):
        if nps[slot] < 0:
            continue
        f = next((f for f in _ps_doc(slot, t)["features"] if f["id"] == id), None)
        if f:
            rows.append({"valid": _iso(t), **{k: f.get(k) for k in ("ps", "hail", "wind", "tor", "lat", "lon", "mesh_in", "compref", "maxllaz", "u", "v")}})
    if not rows:
        raise HTTPException(404, f"storm object {id} not found in the stored times")
    return {"id": id, "track": rows}


def run_time(rk: str) -> datetime:
    return parse_run(rk)


if settings.client_dir:  # optional: serve the built client from the same origin (dev / single container)
    from fastapi.staticfiles import StaticFiles

    app.mount("/", StaticFiles(directory=settings.client_dir, html=True), name="client")
