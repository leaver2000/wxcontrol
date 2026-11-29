"""MRMS radar mosaics and NOAA ProbSevere v3 storm objects, from NOAA's open-data bucket (noaa-mrms-pds).

Observations, not a model: MRMS writes a CONUS mosaic every ~2 minutes and ProbSevere a GeoJSON of
storm objects at the same cadence. wxserver samples them every ``WX_MRMS_EVERY_MIN`` minutes (the
file nearest each mark), keeps the last ``WX_MRMS_RETAIN_HOURS`` in a ring of time slots in the same
Icechunk repository, and commits each sampled time (all grids plus the ProbSevere objects) as one
snapshot.

Layout (``/obs``)::

    attrs   grid {lat0 dlat ny lon0 dlon nx}, every_min, slots, products
    times   (slots,)          int64 epoch seconds of the sample in each slot (0 = empty)
    {key}   (slots, ny, nx)   float32 grids: refl (dBZ), prate (mm/h), mesh (mm), rot (1/s)
    ps      (slots,)          compact ProbSevere objects for that time, JSON text

Files are found by listing the bucket (S3 ListObjectsV2), not by guessing names: MRMS stamps
files with the second its mosaic finished, so names are not predictable.

MRMS missing-value conventions: -999 = no radar coverage (stored as NaN); -99 = covered but no
echo (stored as -30 dBZ for reflectivity, 0 for the others).
"""

from __future__ import annotations

import asyncio
import gzip
import json
import logging
import re
import time
import warnings
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone

import eccodes
import numpy as np

from .config import Settings

log = logging.getLogger("wxserver.mrms")

MODEL_ID = "mrms"
# key: (MRMS product name, units, label, block aggregation used when the API coarsens the grid)
PRODUCTS: dict[str, tuple[str, str, str, str]] = {
    "refl": ("MergedReflectivityQCComposite_00.50", "dBZ", "Composite reflectivity", "max"),
    "prate": ("PrecipRate_00.00", "mm/h", "Precipitation rate", "mean"),
    "mesh": ("MESH_00.50", "mm", "Maximum expected size of hail", "max"),
    "rot": ("RotationTrack60min_00.50", "1/s", "Rotation track, 0–2 km azimuthal shear, 60 min", "max"),
}
NO_ECHO = {"refl": -30.0}
STAMP = re.compile(r"(\d{8})[-_](\d{6})")
S3NS = "{http://s3.amazonaws.com/doc/2006-03-01/}"

# ProbSevere v3 properties kept per object (others stay in the source files)
PS_KEEP = {
    "MESH": "mesh_in", "COMPREF": "compref", "VIL": "vil", "MLCAPE": "mlcape", "MUCAPE": "mucape", "MLCIN": "mlcin",
    "EBSHEAR": "ebshear", "SRH01KM": "srh01", "MAXLLAZ": "maxllaz", "P98LLAZ": "p98llaz", "P98MLAZ": "p98mlaz",
    "FLASH_RATE": "flash_rate", "MaxFED": "max_fed", "EchoTop_50": "et50", "PWAT": "pwat", "MLAT": "lat", "MLON": "lon", "SIZE": "size",
}


def stamp_of(key: str) -> datetime | None:
    m = STAMP.search(key.rsplit("/", 1)[-1])
    return datetime.strptime(m.group(1) + m.group(2), "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc) if m else None


def _num(v):
    try:
        x = float(v)
        return x if np.isfinite(x) else None
    except (TypeError, ValueError):
        return None


# ----------------------------------------------------------------------------- bucket access
async def list_keys(fetcher, base: str, prefix: str, max_keys: int = 1000) -> list[str]:
    """All keys under ``prefix`` (S3 ListObjectsV2, anonymous, paginated)."""
    keys: list[str] = []
    token = None
    while True:
        url = f"{base}/?list-type=2&prefix={prefix}&max-keys={max_keys}" + (f"&continuation-token={token}" if token else "")
        body = await fetcher.text(url)
        if not body:
            return keys
        root = ET.fromstring(body)
        ns = S3NS if root.tag.startswith(S3NS) else ""
        keys += [c.findtext(f"{ns}Key") for c in root.findall(f"{ns}Contents")]
        if root.findtext(f"{ns}IsTruncated") != "true":
            return keys
        token = root.findtext(f"{ns}NextContinuationToken")
        if not token:
            return keys


class Catalog:
    """Per-iteration cache of bucket listings, one listing per (prefix, UTC day)."""

    def __init__(self, fetcher, s: Settings):
        self.f, self.s, self.cache = fetcher, s, {}

    async def _day(self, tmpl: str, day: datetime, **kw) -> list[tuple[datetime, str]]:
        prefix = tmpl.format(date=day.strftime("%Y%m%d"), **kw)
        if prefix not in self.cache:
            keys = await list_keys(self.f, self.s.mrms_base_url, prefix)
            self.cache[prefix] = sorted((t, k) for k in keys if (t := stamp_of(k)))
        return self.cache[prefix]

    async def nearest(self, kind: str, mark: datetime, tol: timedelta) -> str | None:
        tmpls = [t.strip() for t in (self.s.probsevere_prefixes.split(",") if kind == "ps" else [self.s.mrms_prefix]) if t.strip()]
        best = None
        for tmpl in tmpls:
            for day in {(mark - tol).date(), (mark + tol).date()}:
                d = datetime(day.year, day.month, day.day, tzinfo=timezone.utc)
                for t, k in await self._day(tmpl, d, product=PRODUCTS[kind][0] if kind != "ps" else ""):
                    dt = abs(t - mark)
                    if dt <= tol and (best is None or dt < best[0]):
                        best = (dt, k)
            if best:
                break  # first template that has files wins
        return best[1] if best else None


# ----------------------------------------------------------------------------- decoding
def decode_grib(blob: bytes) -> tuple[np.ndarray, dict]:
    """One MRMS GRIB2 message (gzip or not) -> (values (ny, nx), regular lat/lon grid with latitude ascending)."""
    if blob[:2] == b"\x1f\x8b":
        blob = gzip.decompress(blob)
    gid = eccodes.codes_new_from_message(blob)
    try:
        nx, ny = eccodes.codes_get(gid, "Ni"), eccodes.codes_get(gid, "Nj")
        la1 = eccodes.codes_get(gid, "latitudeOfFirstGridPointInDegrees")
        lo1 = eccodes.codes_get(gid, "longitudeOfFirstGridPointInDegrees")
        di = eccodes.codes_get(gid, "iDirectionIncrementInDegrees")
        dj = eccodes.codes_get(gid, "jDirectionIncrementInDegrees")
        jpos = eccodes.codes_get(gid, "jScansPositively")
        vals = eccodes.codes_get_values(gid).astype(np.float32).reshape(ny, nx)
        if eccodes.codes_get(gid, "bitmapPresent"):
            vals[vals == eccodes.codes_get(gid, "missingValue")] = -999.0
    finally:
        eccodes.codes_release(gid)
    lo1 = (lo1 + 180) % 360 - 180
    if not jpos:  # MRMS scans north to south
        vals = vals[::-1]
        la1 = la1 - (ny - 1) * dj
    return vals, {"lat0": round(la1, 6), "dlat": dj, "ny": ny, "lon0": round(lo1, 6), "dlon": di, "nx": nx}


def clean(key: str, v: np.ndarray) -> np.ndarray:
    out = v.astype(np.float32, copy=True)
    out[v <= -900] = np.nan
    out[(v > -900) & (v <= -90)] = NO_ECHO.get(key, 0.0)
    if key != "refl":
        out[(v > -90) & (v < 0)] = 0.0
    return out


def block(v: np.ndarray, sy: int, sx: int, agg: str) -> np.ndarray:
    """Aggregate (ny, nx) over sy x sx blocks (trailing partial blocks dropped); NaN-aware max or mean."""
    ny, nx = (v.shape[0] // sy) * sy, (v.shape[1] // sx) * sx
    b = v[:ny, :nx].reshape(ny // sy, sy, nx // sx, sx)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)  # all-NaN blocks (no coverage) stay NaN
        return (np.nanmax(b, axis=(1, 3)) if agg == "max" else np.nanmean(b, axis=(1, 3))).astype(np.float32)


def thin(v: np.ndarray, g: dict, stride: int, agg: str = "max") -> tuple[np.ndarray, dict]:
    """Coarsen by ``stride``: block max keeps storm cores (reflectivity, hail, rotation); precip rate is averaged."""
    if stride <= 1:
        return v, g
    out = block(v, stride, stride, agg)
    h = (stride - 1) / 2
    return out, {"lat0": g["lat0"] + h * g["dlat"], "dlat": g["dlat"] * stride, "ny": out.shape[0],
                 "lon0": g["lon0"] + h * g["dlon"], "dlon": g["dlon"] * stride, "nx": out.shape[1]}


def compact_probsevere(doc: dict) -> dict:
    """ProbSevere v3 GeoJSON -> the small JSON stored per time slot."""
    feats = []
    for f in doc.get("features") or []:
        p = f.get("properties") or {}
        geom = (f.get("geometry") or {}).get("coordinates") or []
        ring = geom[0] if geom and isinstance(geom[0], list) and geom[0] and isinstance(geom[0][0], list) else geom
        if len(ring) < 3:
            continue
        obj = {
            "id": str(p.get("ID", "")),
            "poly": [[round(float(x), 3), round(float(y), 3)] for x, y in ring],
            "ps": _num(p.get("ProbSevere")), "hail": _num(p.get("ProbHail")), "wind": _num(p.get("ProbWind")), "tor": _num(p.get("ProbTor")),
            # MOTION_SOUTH is the southward component; stored here as u (east) / v (north), m/s
            "u": _num(p.get("MOTION_EAST")), "v": (lambda s: None if s is None else -s)(_num(p.get("MOTION_SOUTH"))),
        }
        for k, short in PS_KEEP.items():
            if (x := _num(p.get(k))) is not None:
                obj[short] = x
        m = (f.get("models") or {}).get("probsevere") or {}
        lines = [str(m[k]) for k in sorted(m) if k.startswith("LINE") and str(m[k]).strip()]
        if lines:
            obj["lines"] = lines
        if obj["ps"] is None:  # older files keep probabilities only under models
            obj["ps"] = _num(m.get("PROB"))
            for k, short in (("probhail", "hail"), ("probwind", "wind"), ("probtor", "tor")):
                obj[short] = obj[short] if obj[short] is not None else _num(((f.get("models") or {}).get(k) or {}).get("PROB"))
        feats.append(obj)
    return {"valid": doc.get("validTime"), "product": doc.get("product"), "features": feats}


# ----------------------------------------------------------------------------- storage
class ObsStore:
    def __init__(self, wx):
        self.wx = wx

    def ensure(self, s: Settings, grid: dict) -> None:
        sess, root = self.wx.writer()
        slots = max(1, int(round(s.mrms_retain_hours * 60 / s.mrms_every_min)))
        prods = [k for k in s.mrms_product_list() if k in PRODUCTS]
        want = {"grid": grid, "every_min": s.mrms_every_min, "slots": slots, "products": prods}
        if "obs" in root and {k: root["obs"].attrs.get(k) for k in want} == json.loads(json.dumps(want)):
            return
        if "obs" in root:
            del root["obs"]
        og = root.create_group("obs")
        og.create_array("times", shape=(slots,), chunks=(slots,), dtype="int64", fill_value=0)
        og.create_array("ps", shape=(slots,), chunks=(1,), dtype=str, fill_value="")
        og.create_array("nps", shape=(slots,), chunks=(slots,), dtype="int32", fill_value=-1)  # ProbSevere objects per slot, -1 = no file
        for k in prods:
            og.create_array(k, shape=(slots, grid["ny"], grid["nx"]), chunks=(1, 512, 512), dtype="float32", fill_value=np.nan)
        og.attrs.update(want)
        sess.commit(f"mrms: layout {grid['ny']}x{grid['nx']}, {slots} slots")

    def slot(self, t: datetime, every: int, slots: int) -> int:
        return int(t.timestamp() // 60 // every) % slots

    def have(self) -> set[int]:
        try:
            og = self.wx.reader(max_age=0)["obs"]
        except KeyError:
            return set()
        return {int(x) for x in og["times"][:] if x}

    def write(self, t: datetime, grids: dict[str, np.ndarray | None], ps: dict | None) -> None:
        sess, root = self.wx.writer()
        og = root["obs"]
        a = og.attrs
        i = self.slot(t, a["every_min"], a["slots"])
        g = a["grid"]
        for k in a["products"]:
            v = grids.get(k)
            og[k][i] = v if v is not None else np.full((g["ny"], g["nx"]), np.nan, np.float32)  # clears the slot's old data
        og["ps"][i] = json.dumps(ps, separators=(",", ":")) if ps is not None else ""
        og["nps"][i] = len(ps["features"]) if ps is not None else -1
        og["times"][i] = int(t.timestamp())
        sess.commit(f"mrms {t:%Y-%m-%dT%H:%MZ}")


# ----------------------------------------------------------------------------- ingest
def marks(end: datetime, s: Settings) -> list[datetime]:
    """Sample times (multiples of every_min) in the retention window ending at ``end``."""
    step = timedelta(minutes=s.mrms_every_min)
    last = datetime.fromtimestamp(end.timestamp() // step.total_seconds() * step.total_seconds(), timezone.utc)
    n = max(1, int(round(s.mrms_retain_hours * 60 / s.mrms_every_min)))
    return [last - step * k for k in range(n)][::-1]


async def ingest_window(s: Settings, wx, fetcher, end: datetime | None = None) -> int:
    """Fill every missing sample time in the window ending at ``end`` (default: now minus latency)."""
    end = end or (datetime.now(timezone.utc) - timedelta(minutes=s.mrms_latency_min))
    cat, obs = Catalog(fetcher, s), ObsStore(wx)
    tol = timedelta(minutes=s.mrms_every_min / 2)
    have, wrote, ensured = obs.have(), 0, False
    prods = [k for k in s.mrms_product_list() if k in PRODUCTS]
    for mark in marks(end, s):
        if int(mark.timestamp()) in have:
            continue
        keys = dict(zip(prods, await asyncio.gather(*(cat.nearest(k, mark, tol) for k in prods))))
        if not keys.get(prods[0]):
            log.info("mrms %s: no %s file within ±%s", mark.strftime("%H:%MZ"), PRODUCTS[prods[0]][0], tol)
            continue
        t0 = time.monotonic()
        blobs = await asyncio.gather(*(fetcher.content(f"{s.mrms_base_url}/{k}") if k else _none() for k in keys.values()))
        grids: dict[str, np.ndarray | None] = {}
        grid = None
        for k, blob in zip(keys, blobs):
            if not blob:
                grids[k] = None
                continue
            v, g = await asyncio.to_thread(decode_grib, blob)
            v, g = thin(clean(k, v), g, max(1, s.mrms_stride), PRODUCTS[k][3])
            grid = grid or g
            if (g["ny"], g["nx"]) != (grid["ny"], grid["nx"]):
                log.warning("mrms %s: %s grid %sx%s differs from %sx%s; skipped", mark, k, g["ny"], g["nx"], grid["ny"], grid["nx"])
                grids[k] = None
                continue
            grids[k] = v
        ps = None
        if s.probsevere:
            pk = await cat.nearest("ps", mark, tol)
            body = await fetcher.text(f"{s.mrms_base_url}/{pk}") if pk else None
            if body:
                try:
                    ps = compact_probsevere(json.loads(body))
                    ps["file"] = pk.rsplit("/", 1)[-1]
                except (ValueError, TypeError) as e:
                    log.warning("probsevere %s unreadable: %s", pk, e)
        if grid is None:
            log.warning("mrms %s: no product could be read", mark.strftime("%H:%MZ"))
            continue
        if not ensured:
            await asyncio.to_thread(obs.ensure, s, grid)
            ensured = True
        await asyncio.to_thread(obs.write, mark, grids, ps)
        wrote += 1
        log.info("mrms %s: %s%s in %.1fs", mark.strftime("%Y-%m-%dT%H:%MZ"), ",".join(k for k, v in grids.items() if v is not None),
                 f", {len(ps['features'])} ProbSevere objects" if ps else "", time.monotonic() - t0)
    return wrote


async def _none():
    return None
