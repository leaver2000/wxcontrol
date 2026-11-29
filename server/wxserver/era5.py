"""ERA5 (global reanalysis) from Google's analysis-ready, cloud-optimised Zarr (ARCO-ERA5).

ERA5 is a reanalysis, so there is no forecast: each UTC day is stored as one "run" whose
forecast hours are the analysis hours of that day (``WX_ERA5_HOURS``, default 00/06/12/18).
The arrays written are the same as the GRIB path produces (T and Td in °C, heights in m,
omega in Pa/s, pressures in hPa, precipitation in mm/h), on a regular latitude/longitude grid
with latitude ascending and longitude in [-180, 180), so the store, API and nzthermo
derivation are shared.

ARCO-ERA5 chunks hold a whole globe at all 37 levels for one hour (about 154 MB per pressure
variable), so a step reads whole chunks and thins them here (``WX_ERA5_STRIDE``, 2 = 0.5°).

    python -m wxserver.ingest once --model era5                  # latest complete ERA5T day
    python -m wxserver.ingest once --model era5 --run 2021082900 # any day back to 1940
"""

from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime, timedelta, timezone
from functools import lru_cache

import numpy as np

from . import thermo
from .config import Settings
from .decode import Grid
from .store import WxStore, run_key

log = logging.getLogger("wxserver.era5")

MODEL_ID = "era5"
G = 9.80665
LEVEL_VARS = {
    "z": "geopotential",
    "t": "temperature",
    "q": "specific_humidity",
    "u": "u_component_of_wind",
    "v": "v_component_of_wind",
    "w": "vertical_velocity",  # Pa/s
}
SFC_VARS = {
    "t2m": "2m_temperature",
    "td2m": "2m_dewpoint_temperature",
    "u10": "10m_u_component_of_wind",
    "v10": "10m_v_component_of_wind",
    "psfc": "surface_pressure",
    "mslp": "mean_sea_level_pressure",
    "gust": "instantaneous_10m_wind_gust",
    "prate": "total_precipitation",  # m accumulated over the hour ending at the valid time
    "ptype": "precipitation_type",
    "tcc": "total_cloud_cover",
}
REQUIRED = {"z", "t", "q", "u", "v", "t2m", "td2m", "u10", "v10", "psfc"}
SNOW_PTYPES = (5, 6)  # ECMWF ptype: 5 snow, 6 wet snow


class StepNotAvailable(Exception):
    pass


def open_dataset(url: str):
    import xarray as xr

    kw: dict = {"chunks": None}
    if url.startswith("gs://"):
        kw["storage_options"] = {"token": "anon"}
    try:
        return xr.open_zarr(url, consolidated=True, **kw)
    except (KeyError, FileNotFoundError, ValueError):
        return xr.open_zarr(url, consolidated=False, **kw)


@lru_cache(maxsize=2)
def _dataset(url: str):
    return open_dataset(url)


def _lat_lon(ds) -> tuple[np.ndarray, np.ndarray]:
    lat = ds["latitude"].values if "latitude" in ds.coords else ds["lat"].values
    lon = ds["longitude"].values if "longitude" in ds.coords else ds["lon"].values
    return np.asarray(lat, np.float64), np.asarray(lon, np.float64)


class Layout:
    """Index maps from the native ERA5 grid (lat descending, lon 0..360) to the stored grid."""

    def __init__(self, ds, stride: int):
        lat, lon = _lat_lon(ds)
        self.stride = stride
        lat_s, lon_s = lat[::stride], lon[::stride]
        lon180 = (lon_s + 180.0) % 360.0 - 180.0
        self.lat_order = np.argsort(lat_s, kind="stable")
        self.lon_order = np.argsort(lon180, kind="stable")
        self.lat = lat_s[self.lat_order]
        self.lon = lon180[self.lon_order]
        res = abs(float(lat[1] - lat[0])) * stride if lat.size > 1 else 0.25
        LO, LA = np.meshgrid(self.lon, self.lat)
        self.res = res
        self.grid = Grid(LA.astype(np.float32), LO.astype(np.float32), f"era5-ll-{res:g}deg-{lat_s.size}x{lon_s.size}", "regular_ll")

    def apply(self, a: np.ndarray) -> np.ndarray:
        """(..., lat, lon) native -> stride -> reorder."""
        s = self.stride
        a = a[..., ::s, ::s]
        return np.ascontiguousarray(a[..., self.lat_order, :][..., self.lon_order])


def time_bounds(ds) -> tuple[datetime, datetime]:
    """First and last valid times that hold data (ERA5T included)."""
    t = ds.indexes["time"]
    t0 = t[0].to_pydatetime().replace(tzinfo=timezone.utc)
    stop = ds.attrs.get("valid_time_stop_era5t") or ds.attrs.get("valid_time_stop")
    t1 = datetime.fromisoformat(str(stop)).replace(tzinfo=timezone.utc) if stop else t[-1].to_pydatetime().replace(tzinfo=timezone.utc)
    return t0, min(t1, t[-1].to_pydatetime().replace(tzinfo=timezone.utc))


def hours_list(s: Settings) -> list[int]:
    return sorted({int(h) for h in s.era5_hours.split(",") if h.strip()})


def latest_run(s: Settings, ds=None) -> datetime | None:
    ds = ds if ds is not None else _dataset(s.era5_url)
    t0, t1 = time_bounds(ds)
    last_hour = max(hours_list(s))
    day = (t1 - timedelta(hours=last_hour)).replace(hour=0, minute=0, second=0, microsecond=0)
    return day if day >= t0 else None


def _read(ds, name: str, ti: int, li: np.ndarray | None) -> np.ndarray:
    da = ds[name]
    sel = {"time": ti} if "time" in da.dims else {}
    if li is not None:
        sel["level"] = li
    return np.asarray(da.isel(sel).values, dtype=np.float32)


async def read_step(ds, valid: datetime, levels: list[float], lay: Layout, concurrency: int = 3):
    """Read one analysis time; returns (level_fields, sfc) in GRIB-path units on the stored grid."""
    tix = ds.indexes["time"]
    try:
        ti = int(tix.get_loc(np.datetime64(valid.replace(tzinfo=None), "ns")))
    except KeyError:
        raise StepNotAvailable(valid.isoformat()) from None
    native = [float(p) for p in ds["level"].values]
    li = np.array([native.index(p) for p in levels])
    sem = asyncio.Semaphore(concurrency)

    async def one(key: str, name: str, lev: bool):
        if name not in ds:
            if key in REQUIRED:
                raise RuntimeError(f"ERA5 store lacks required variable {name}")
            return key, None
        async with sem:
            a = await asyncio.to_thread(_read, ds, name, ti, li if lev else None)
        return key, lay.apply(a)

    t0 = time.monotonic()
    jobs = [one(k, n, True) for k, n in LEVEL_VARS.items()] + [one(k, n, False) for k, n in SFC_VARS.items()]
    got = dict(await asyncio.gather(*jobs))
    log.info("era5 %s: read %d variables in %.1fs", valid.strftime("%Y-%m-%dT%HZ"), sum(v is not None for v in got.values()), time.monotonic() - t0)

    lvl = {
        "z": got["z"] / G,
        "t": got["t"] - 273.15,
        "u": got["u"],
        "v": got["v"],
    }
    if got.get("w") is not None:
        lvl["w"] = got["w"]
    if not np.isfinite(lvl["t"]).any():
        raise StepNotAvailable(valid.isoformat())  # time axis can run past the data
    p = np.asarray(levels, np.float32)[:, None, None]
    lvl["td"] = np.minimum(thermo.td_from_q(p, np.maximum(got["q"], 1e-7)), lvl["t"]).astype(np.float32)
    lvl = {k: v.astype(np.float32) for k, v in lvl.items()}

    sfc = {
        "t2m": got["t2m"] - 273.15,
        "td2m": got["td2m"] - 273.15,
        "u10": got["u10"],
        "v10": got["v10"],
        "psfc": got["psfc"] / 100.0,
    }
    sfc["td2m"] = np.minimum(sfc["td2m"], sfc["t2m"])
    if got.get("mslp") is not None:
        sfc["mslp"] = got["mslp"] / 100.0
    if got.get("gust") is not None:
        sfc["gust"] = got["gust"]
    if got.get("prate") is not None:
        sfc["prate"] = np.maximum(got["prate"] * 1000.0, 0)  # m/h -> mm/h
    if got.get("ptype") is not None:
        sfc["csnow"] = np.isin(np.rint(got["ptype"]), SNOW_PTYPES).astype(np.float32)
    if got.get("tcc") is not None:
        sfc["tcc"] = np.clip(got["tcc"], 0, 1)
    sfc = {k: np.asarray(v, np.float32) for k, v in sfc.items()}
    return lvl, sfc


def surface_height(ds, lay: Layout) -> np.ndarray:
    for name in ("geopotential_at_surface", "orography"):
        if name in ds:
            a = _read(ds, name, 0, None)
            a = a if a.ndim == 2 else a[0]
            return lay.apply(a) / (G if name.startswith("geopotential") else 1.0)
    return np.zeros(lay.grid.lat.shape, np.float32)


async def ingest_run(run: datetime, s: Settings, store: WxStore, hours: list[int] | None = None) -> int:
    from .ingest import derive  # shared with the GRIB path

    ds = _dataset(s.era5_url)
    lay = Layout(ds, max(1, s.era5_stride))
    native = {float(p) for p in ds["level"].values}
    levels = [p for p in s.level_list() if p in native]
    if len(levels) < 5:
        raise RuntimeError(f"era5: only {len(levels)} of the requested levels exist in the store ({sorted(native)})")
    plan = hours if hours is not None else hours_list(s)
    st = store.run_state(MODEL_ID, run)
    fhrs = st["fhrs"] if st else plan
    done = set(st["done"]) if st else set()
    _, t1 = time_bounds(ds)
    store.ensure_model(MODEL_ID, f"ERA5 {lay.res:g}° (ARCO)", lay.grid, lay.stride, surface_height(ds, lay), kind="reanalysis")
    added = 0
    for h in plan:
        if h in done:
            continue
        valid = run + timedelta(hours=h)
        if valid > t1:
            log.info("era5 %s not available yet (data end %s)", valid.isoformat(), t1.isoformat())
            break
        if h not in fhrs:
            log.warning("era5 %s: hour %02d is not in this day's plan %s; skipped", run_key(run), h, fhrs)
            continue
        try:
            lvl, sfc = await read_step(ds, valid, levels, lay)
        except StepNotAvailable:
            log.info("era5 %s not in the store", valid.isoformat())
            break
        t0 = time.monotonic()
        derived = await asyncio.to_thread(derive, levels, lvl, sfc, max(1, s.derive_stride))
        sfc.update(derived)
        await asyncio.to_thread(store.write_step, MODEL_ID, run, fhrs, h, levels, lvl, sfc, s.derive_stride)
        log.info("era5 %s +%02dh: derived and stored in %.1fs", run_key(run), h, time.monotonic() - t0)
        added += 1
    if added and not st:
        store.prune(MODEL_ID, s.era5_retain_days)
    return added
