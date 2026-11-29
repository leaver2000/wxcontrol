"""A small stand-in for ARCO-ERA5 (``full_37-1h-0p25deg-chunk-1.zarr-v3``).

Same variable names, units, dimension order and conventions as the real store: latitude runs
90 -> -90, longitude 0 -> 360, 37 pressure levels, hourly time, ``valid_time_start/stop`` and
``valid_time_stop_era5t`` attributes, a static ``geopotential_at_surface``, and a time axis that
runs past the data (filled with NaN) like the real one. Coarse (5°) so tests stay fast.
"""

from __future__ import annotations

from datetime import datetime, timedelta

import numpy as np

LEVELS = [1, 2, 3, 5, 7, 10, 20, 30, 50, 70, 100, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500, 550, 600, 650, 700, 750, 775, 800, 825, 850, 875, 900, 925, 950, 975, 1000]
G, RD = 9.80665, 287.04


def make_store(path, start: datetime, days_with_data: int = 2, days_total: int = 3, res: float = 5.0) -> str:
    import xarray as xr

    lat = np.arange(90, -90 - 1e-6, -res)
    lon = np.arange(0, 360, res)
    p = np.asarray(LEVELS, np.float64)
    times = np.array([np.datetime64(start.replace(tzinfo=None) + timedelta(hours=h), "ns") for h in range(24 * days_total)])
    nt, nl, ny, nx = len(times), len(p), len(lat), len(lon)
    LA, LO = np.meshgrid(np.radians(lat), np.radians(lon), indexing="ij")
    hrs = np.arange(nt)[:, None, None]

    # terrain: a "Rocky" ridge, a "Himalaya" block, an "Antarctic" plateau
    zs = 2500 * np.exp(-(((np.degrees(LO) - 255) / 12) ** 2 + ((np.degrees(LA) - 42) / 12) ** 2))
    zs += 4500 * np.exp(-(((np.degrees(LO) - 85) / 10) ** 2 + ((np.degrees(LA) - 32) / 6) ** 2))
    zs += 2800 * (np.degrees(LA) < -70)
    # a travelling wave, so hours differ
    wave = np.sin(4 * LO[None] - 2 * np.pi * hrs / 96) * np.cos(LA[None]) ** 2
    t_sfc = 300 - 45 * np.sin(LA) ** 2 + 4 * wave - 0.0065 * zs  # K
    ps = 101325 * np.exp(-zs / 8000) * (1 + 0.01 * wave)  # Pa

    T = np.empty((nt, nl, ny, nx), np.float32)
    Z = np.empty_like(T)
    for k, pk in enumerate(p * 100):
        # T falls with height to a 216 K tropopause; heights by the hypsometric equation from sea level
        tk = np.maximum(t_sfc + 0.0065 * zs - 0.0065 * (RD * 288 / G) * np.log(101325 / pk), 216.0)
        T[:, k] = tk
        Z[:, k] = G * (RD * 0.5 * (tk + t_sfc + 0.0065 * zs) / G) * np.log(101325 / pk) * (1 + 0.003 * wave)
    rh = np.clip(0.75 - 0.4 * (1 - p / 1000)[None, :, None, None] + 0.2 * wave[:, None], 0.05, 1.0)
    es = 611.2 * np.exp(17.67 * (T - 273.15) / (T - 29.65))
    Q = (0.622 * rh * es / (p[None, :, None, None] * 100)).astype(np.float32)
    jet = np.exp(-(((np.degrees(LA) - 40 * np.sign(np.degrees(LA))) / 12) ** 2))
    U = (5 + 40 * jet * np.exp(-((np.log(p / 250)) ** 2) / 0.5)[None, :, None, None] + 5 * wave[:, None]).astype(np.float32)
    V = (8 * np.cos(4 * LO - 2 * np.pi * hrs / 96)[:, None] * np.cos(LA) ** 2 * np.ones((1, nl, 1, 1))).astype(np.float32)
    W = (-0.4 * wave[:, None] * np.sin(np.pi * p / 1000)[None, :, None, None]).astype(np.float32)

    # surface
    t2m = t_sfc.astype(np.float32)
    td2m = (t2m - 3 - 4 * (1 - rh[:, -1])).astype(np.float32)
    tp = np.maximum(0.002 * wave, 0).astype(np.float32)  # m per hour
    ptype = np.where(tp > 0, np.where(t2m < 273.15, 5, 1), 0).astype(np.float32)
    mslp = (101325 + 1500 * wave).astype(np.float32)

    data_end = start + timedelta(hours=24 * days_with_data - 1)
    nod = slice(24 * days_with_data, None)  # the axis runs past the data, as in the real store
    for a in (T, Z, Q, U, V, W):
        a[nod] = np.nan
    for a in (t2m, td2m, tp, ptype, mslp):
        a[nod] = np.nan

    lvl = ("time", "level", "latitude", "longitude")
    sfc = ("time", "latitude", "longitude")
    ds = xr.Dataset(
        {
            "geopotential": (lvl, Z),
            "temperature": (lvl, T),
            "specific_humidity": (lvl, Q),
            "u_component_of_wind": (lvl, U),
            "v_component_of_wind": (lvl, V),
            "vertical_velocity": (lvl, W),
            "2m_temperature": (sfc, t2m),
            "2m_dewpoint_temperature": (sfc, td2m),
            "10m_u_component_of_wind": (sfc, U[:, -1]),
            "10m_v_component_of_wind": (sfc, V[:, -1]),
            "surface_pressure": (sfc, ps.astype(np.float32) * np.where(np.isnan(t2m), np.nan, 1)),
            "mean_sea_level_pressure": (sfc, mslp),
            "instantaneous_10m_wind_gust": (sfc, (np.hypot(U[:, -1], V[:, -1]) * 1.4).astype(np.float32)),
            "total_precipitation": (sfc, tp),
            "precipitation_type": (sfc, ptype),
            "total_cloud_cover": (sfc, np.clip(rh[:, -5] * 1.1, 0, 1).astype(np.float32)),
            "geopotential_at_surface": (("latitude", "longitude"), (zs * G).astype(np.float32)),
        },
        coords={"time": times, "level": np.asarray(LEVELS, np.int64), "latitude": lat.astype(np.float32), "longitude": lon.astype(np.float32)},
        attrs={
            "valid_time_start": start.strftime("%Y-%m-%d"),
            "valid_time_stop": (start + timedelta(hours=24 * days_with_data - 25)).strftime("%Y-%m-%d"),  # final ERA5 lags ERA5T
            "valid_time_stop_era5t": data_end.strftime("%Y-%m-%dT%H:%M:%S"),
        },
    )
    enc = {v: {"chunks": ((1, nl, ny, nx) if ds[v].ndim == 4 else (1, ny, nx) if ds[v].ndim == 3 else (ny, nx))} for v in ds.data_vars}
    ds.to_zarr(str(path), mode="w", zarr_format=2, consolidated=True, encoding=enc)
    return str(path)
