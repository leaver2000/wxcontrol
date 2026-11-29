"""A stand-in for noaa-mrms-pds: gzipped GRIB2 mosaics on MRMS's grid convention (north-to-south scan,
0-360 longitudes, -999 = no coverage, -99 = no echo) and ProbSevere v3 GeoJSON, every 2 minutes with
irregular second stamps like the real files. Served by fakenoaa.serve (which answers S3 listings).

Three storms move east-north-east; storm 1001 strengthens (hail, rotation), 1002 is steady, 1003 decays.
"""

from __future__ import annotations

import gzip
import json
import math
from datetime import datetime, timedelta
from pathlib import Path

import eccodes
import numpy as np

RES = 0.1
LAT_N, LAT_S, LON_W, LON_E = 54.95, 20.05, -129.95, -60.05
NJ, NI = int(round((LAT_N - LAT_S) / RES)) + 1, int(round((LON_E - LON_W) / RES)) + 1
STORMS = [  # id, lat, lon at t0, peak dBZ at t0, dBZ change per hour, radius deg
    ("1001", 35.0, -100.0, 58.0, 6.0, 0.35),
    ("1002", 40.0, -92.0, 52.0, 0.0, 0.30),
    ("1003", 31.0, -88.0, 54.0, -14.0, 0.30),
]
U, V = 15.0, 5.0  # storm motion, m/s


def storm_state(t0: datetime, t: datetime):
    hrs = (t - t0).total_seconds() / 3600
    out = []
    for sid, la, lo, z, dz, r in STORMS:
        lat = la + V * hrs * 3600 / 111_200
        lon = lo + U * hrs * 3600 / (111_200 * math.cos(math.radians(la)))
        out.append((sid, lat, lon, z + dz * hrs, r))
    return out


def fields(t0: datetime, t: datetime) -> dict[str, np.ndarray]:
    lat = LAT_N - RES * np.arange(NJ)[:, None]  # north to south, as MRMS
    lon = LON_W + RES * np.arange(NI)[None, :]
    refl = np.full((NJ, NI), -99.0)
    rot = np.zeros((NJ, NI))
    for sid, la, lo, z, r in storm_state(t0, t):
        d2 = ((lat - la) / r) ** 2 + ((lon - lo) / (r / math.cos(math.radians(la)))) ** 2
        core = z * np.exp(-d2) - 10 * d2
        refl = np.where(core > 5, np.maximum(refl, core), refl)
        if sid == "1001":
            rot = np.maximum(rot, 0.012 * np.exp(-d2 * 6))
    cover = (lon > -125.0) | (lat > 46)  # the Pacific south of 46N has no radar coverage
    Z = 10 ** (np.maximum(refl, 0) / 10)
    prate = np.where(refl > 5, (Z / 300) ** (1 / 1.4), -99.0)
    mesh = np.where(refl > 50, (refl - 50) * 4.0, 0.0)
    out = {"refl": refl, "prate": prate, "mesh": mesh, "rot": rot}
    return {k: np.where(cover, v, -999.0) for k, v in out.items()}


def encode(values: np.ndarray) -> bytes:
    gid = eccodes.codes_grib_new_from_samples("regular_ll_sfc_grib2")
    for k, v in {"Ni": NI, "Nj": NJ, "latitudeOfFirstGridPointInDegrees": LAT_N, "longitudeOfFirstGridPointInDegrees": LON_W + 360,
                 "latitudeOfLastGridPointInDegrees": LAT_S, "longitudeOfLastGridPointInDegrees": LON_E + 360,
                 "iDirectionIncrementInDegrees": RES, "jDirectionIncrementInDegrees": RES, "jScansPositively": 0}.items():
        eccodes.codes_set(gid, k, v)
    eccodes.codes_set(gid, "packingType", "grid_simple")
    eccodes.codes_set(gid, "bitsPerValue", 24)
    eccodes.codes_set_values(gid, values.astype(np.float64).ravel())
    b = eccodes.codes_get_message(gid)
    eccodes.codes_release(gid)
    return gzip.compress(b)


def probsevere(t0: datetime, t: datetime) -> dict:
    feats = []
    for sid, la, lo, z, r in storm_state(t0, t):
        if z < 35:
            continue
        ring = [[round(lo + r * 1.3 * math.cos(a) / math.cos(math.radians(la)), 3), round(la + r * 1.3 * math.sin(a), 3)] for a in np.linspace(0, 2 * math.pi, 13)]
        ring[-1] = ring[0]
        ps = int(np.clip((z - 45) * 5, 1, 99))
        hail, wind, tor = int(np.clip((z - 50) * 6, 0, 99)), int(np.clip((z - 48) * 3, 0, 99)), (int(np.clip((z - 55) * 6, 0, 80)) if sid == "1001" else 1)
        feats.append({
            "type": "Feature",
            "geometry": {"type": "Polygon", "coordinates": [ring]},
            "models": {"probsevere": {"PROB": str(ps), "LINE01": f"ProbSevere: {ps}% | Hail {hail}% | Wind {wind}% | Tor {tor}%", "LINE02": f"MESH: {max(0, (z - 50) * 4) / 25.4:.2f} in.", "LINE03": ""},
                       "probhail": {"PROB": str(hail)}, "probwind": {"PROB": str(wind)}, "probtor": {"PROB": str(tor)}},
            "properties": {  # the real files mix numbers and numeric strings
                "ID": sid, "ProbSevere": ps, "ProbHail": hail, "ProbWind": wind, "ProbTor": tor,
                "MESH": f"{max(0, (z - 50) * 4) / 25.4:.2f}", "COMPREF": round(z, 1), "MLCAPE": "2150", "MUCAPE": 2900, "EBSHEAR": "45",
                "SRH01KM": 180 if sid == "1001" else 60, "MAXLLAZ": 0.012 if sid == "1001" else 0.003, "FLASH_RATE": 30,
                "MLAT": round(la, 3), "MLON": round(lo, 3), "SIZE": 400, "MOTION_EAST": U, "MOTION_SOUTH": -V,
            },
        })
    return {"source": "fake NCO", "product": "ProbSevere 3.0", "validTime": t.strftime("%Y%m%d_%H%M%S UTC"),
            "productionTime": t.strftime("%Y%m%d_%H%M%S UTC"), "machine": "fake", "type": "FeatureCollection", "features": feats}


def make_bucket(root: Path, t0: datetime, minutes: int, products: dict[str, str], ps_prefix: str = "ProbSevere/{date}/", skip: set[str] = frozenset(), step: int = 2) -> list[datetime]:
    """Write files every 2 minutes from t0 for ``minutes``; ``products`` maps key -> MRMS product name.
    ``skip`` holds 'HH:MM product' pairs to leave out (gaps)."""
    times = []
    for k in range(0, minutes + 1, step):
        t = t0 + timedelta(minutes=k, seconds=36 + (k * 7) % 20)
        times.append(t)
        f = fields(t0, t)
        for key, prod in products.items():
            if f"{t:%H:%M} {key}" in skip:
                continue
            p = root / "CONUS" / prod / f"{t:%Y%m%d}" / f"MRMS_{prod}_{t:%Y%m%d-%H%M%S}.grib2.gz"
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(encode(f[key]))
        p = root / ps_prefix.format(date=f"{t:%Y%m%d}") / f"MRMS_PROBSEVERE_{t:%Y%m%d_%H%M%S}.json"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(probsevere(t0, t)))
    return times
