# 09 · API reference

Source: `server/wxserver/api.py` (FastAPI). Behind nginx the client calls `/api/…` on its own origin; set `<meta name="wx-api" content="https://host/api">` to point it elsewhere. Back to [CONTEXT](../CONTEXT.md).

Examples were captured from the devstack (`server/tests/devstack.py`), which serves fake HRRR, ERA5 and MRMS data, so the values are made up but the shapes are real.

## Conventions

- **Grids.** Map responses are regular lat/lon grids.
  - **`/api/map` and `/api/solar`:** `lon0`/`lat0` is the south-west corner of the request, and cell centres are at `lon0 + (i+½)·dlon`, `lat0 + (j+½)·dlat`.
  - **`/api/obs/map`:** `lon0`/`lat0` is the first cell centre.

  In every case `j` increases northward.
- **Bands.** Each band is little-endian float32, row-major `(ny, nx)`, base64-encoded. NaN means no data.
- **Times.** Times are ISO 8601 UTC. In query strings, send `Z` or URL-encode `+`; a raw `+00:00` arrives as a space and fails to parse.
- **Caching.** `Cache-Control: public, max-age=60` (`WX_CACHE_SECONDS`) on successful GETs of `/api/map`, `/api/point`, `/api/obs/*`, `/api/probsevere*` and `/api/solar`, so linked windows share one fetch. Every other `/api/` response is `no-store`.
- **Errors.** Errors are `{"detail": "…"}` with 400 (bad parameters, too many cells) or 404 (unknown model, run, hour or level; outside the domain; no observations).

## `GET /api/health`

```json
{"ok": true, "store": "s3", "solar_engine": "torch_spa"}
```

## `GET /api/catalog`

```json
{"models": [
  {"id": "hrrr", "name": "HRRR 3 km", "kind": "forecast", "global": false,
   "bbox": [-134.1, 21.1, -60.9, 52.6], "grid": {"ny": 44, "nx": 64},
   "runs": [{"run": "2026112712", "init": "2026-11-27T12:00:00+00:00",
             "fhrs": [0,1,2,3,4,5,6], "planned": [0,…,18], "levels": [1000, 975, …, 100]}]},
  {"id": "era5", "name": "ERA5 2.5° (ARCO)", "kind": "reanalysis", "global": true,
   "bbox": [-180, -90, 180, 90], "runs": [{"run": "2026111900", "fhrs": [0,3,6,…,21], …}]}],
 "obs": {"source": "MRMS (noaa-mrms-pds)", "every_min": 10,
   "times": ["2026-11-27T12:10:00+00:00", …, "2026-11-27T15:00:00+00:00"],   // 18 times
   "probsevere": [3, …],                                                     // objects per time, −1 = no file
   "products": [{"key": "refl", "name": "Composite reflectivity", "units": "dBZ"}, …],
   "bbox": [-130, 20, -60, 55], "res": 0.2}}
```

Only runs with at least one finished hour are listed, newest first. `obs` is `null` when there is no `/obs` group. (The bbox and grid numbers above are those of the fake grids; the real HRRR grid is 1059×1799.)

## `GET /api/map`

| Param | Default | Meaning |
|---|---|---|
| model | — | catalog id |
| fhr | — | forecast hour (ERA5: hour of the day) |
| level | `sfc` | `sfc` or a stored pressure level (e.g. `500`) |
| run | latest | `YYYYMMDDHH` |
| bands | `t,rh,u,v,iso,cf,bg,pr,sn` | comma list, see below |
| bbox | model bbox | `lon0,lat0,lon1,lat1` |
| res | `map_res` (0.1°), coarsened to fit `max_map_cells` (1.5 M) | output spacing in degrees; never finer than native on a global lat/lon grid |

Bands:

| Band | Surface source | Level source |
|---|---|---|
| t, td | `s_t2m`, `s_td2m` °C | `m_t`, `m_td` |
| u, v | `s_u10`, `s_v10` m/s | `m_u`, `m_v` |
| iso | `s_mslp` hPa | `m_z` m (geopotential height) |
| rh | from t/td | from t/td |
| cf | `s_tcc` 0–1 | `clamp((RH−72)/26)^1.3` |
| bg | zeros | 1 where `psfc < level` (below ground) |
| w | — | `m_w` Pa/s |
| pr, sn, refc, gust, psfc | surface fields (also returned at a level) | same |
| sbcape, sbcin, mucape, mlcape, lcl, li | nzthermo fields (also returned at a level) | same |

Resampling uses a nearest-neighbour KD-tree on unit vectors on the sphere (`GridIndex`, cached per grid id). This works for any projection (HRRR Lambert, ERA5 lat/lon). Points farther than 1.5 grid steps from any model point are NaN.

Response:

```json
{"model": "hrrr", "run": "2026112712", "fhr": 3, "valid": "2026-11-27T15:00:00+00:00", "level": 500,
 "lon0": -134.1, "lat0": 21.1, "dlon": 1.0, "dlat": 1.0, "nx": 66, "ny": 32,
 "bands": {"t": "<base64 f32>", "u": "…", "v": "…", "iso": "…", "w": "…"}}
```

Example (`model=hrrr&fhr=3&level=500&res=1`): 66×32; iso 5530.8–5618.07 m; t −28.62 … −4.62 °C; w −0.77 … 0.38 Pa/s. At the surface: sbcape max 8626.7 J/kg (the fake data is deliberately extreme), refc 10–50 dBZ.

## `GET /api/point`

`?model=hrrr&lat=35.2&lon=-97.4[&run=]` → the nearest grid point (within 3 steps) for every finished hour.

```json
{"model": "hrrr", "run": "2026112712", "lat": 35.2, "lon": -97.4,
 "grid_lat": 35.0275, "grid_lon": -97.4552, "h": 97.0, "levels": [1000, …],
 "steps": [{"fhr": 3, "valid": "2026-11-27T15:00:00+00:00",
   "sfc": {"p": 1000.79, "T": 23.58, "Td": 13.56, "u": …, "v": …, "gust": …, "mslp": 1010.35,
           "pr": 0.716, "snow": false, "tcc": 0.33, "refc": 23.3},
   "lev": {"z": […], "t": […], "td": […], "u": […], "v": […], "w": […]},
   "parcel": {"trace": [[1000.8, 23.58], [972.0, …], …],          // 22 points, hPa / °C
              "sbcape": 246, "sbcin": -45, "mucape": …, "mlcape": 0, "lcl_p": 863.2, "lcl_t": 11.3,
              "lfc_p": 713.3, "el_p": 402.8, "li": -1.4, "dcape": 770},
   "sun": {"az": 132.33, "el": 16.91}}]}
```

Levels below ground are still returned; the client marks them with `bg` by comparing against `sfc.p`. The client's `column()` maps a step to `{sfc, lev[], h, mslp, srv: parcel, sun}` ([01](01-client-core-and-state.md)).

Example (ERA5, 42N 105W): h 2495.7 m; 06Z: sfc p 741.19, T −10.19; LI 2.5.

## `GET /api/solar`

`?valid=2026-11-27T15:00Z&res=1&bands=el[,az]` (res 0.1–10) → a global grid, cell-centred from (−90+res/2, −180+res/2).

```json
{"valid": "…", "engine": "torch_spa", "subsolar": {"lat": -21.523, "lon": -2.926},
 "lon0": -175, "lat0": -85, "dlon": 10, "dlat": 10, "nx": 36, "ny": 18, "bands": {"el": "…"}}
```

Example (res 10): elevation from −86.03 to +86.03.

## Observations

| Endpoint | Params | Returns |
|---|---|---|
| `GET /api/obs/map` | `time`, `products=refl[,prate,mesh,rot]`, `tol=20` (min), optional `lon0,lat0,lon1,lat1`, `res` | nearest stored slot within `tol`: `{valid, lon0, lat0, dlon, dlat, nx, ny, bands}`, coarsened by an integer factor `round(res/native)` with block max (mean for prate) |
| `GET /api/obs/point` | `lat, lon, radius_km=5` (≤ 50) | `{lat, lon, radius_km, times[], refl[], prate[], mesh[], rot[]}`: per stored time, the max (mean for prate) in the window |
| `GET /api/probsevere` | `time`, `tol=20` | `{valid, file, product, features[]}` (compact objects, [07](07-observations-mrms-probsevere.md)) |
| `GET /api/probsevere/track` | `id` | `{id, track: [{valid, ps, hail, wind, tor, lat, lon, mesh_in, compref, maxllaz, u, v}]}` |

Examples (fake MRMS):
- `/api/obs/map?time=2026-11-27T13:10Z&products=refl,mesh&res=1` → 70×35; refl max 63.1, 5 % NaN, 94 % no-echo (−30); MESH max 52.3.
- `/api/obs/point?lat=35.3&lon=-99.0&radius_km=10` → refl −30, 9.27, 24.83, 40.14, ….
- `/api/probsevere?time=2026-11-27T13:10Z` → file `MRMS_PROBSEVERE_20261127_131046.json`; object `1001` PS 99, hail 90, wind 51, tor 60.
- `/api/probsevere/track?id=1001` → 12:10 PS 70 / hail 54 / wind 33 / tor 24 → 12:40 PS 85 → ….

## Client usage summary

| Client need | Call |
|---|---|
| startup, source list | `/api/catalog` |
| map field for (z, t) | `/api/map?model&run&fhr&level&bands=t,td,u,v,iso,cf,bg,pr,sn,w[,refc,sbcape]&bbox&res` (cached per key) |
| Skew-T / meteogram / 3D scene | `/api/point` (all hours at once, cached per point) |
| globe day/night | `/api/solar?res=1&bands=el` |
| radar, hail, rotation layers | `/api/obs/map` |
| storm objects, card history | `/api/probsevere`, `/api/probsevere/track` |
