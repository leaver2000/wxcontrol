# wxcontrol: Wx Analysis Console

A weather analysis platform with five linked views, on regional forecasts (HRRR, RRFS) or a global reanalysis (ERA5), with MRMS radar mosaics and NOAA ProbSevere storm objects as observations:

- **Map**, in the style of windy.com: color-filled fields (wind, temperature, humidity, clouds, rain/snow, CAPE, composite reflectivity), animated wind particles, and labelled height contours or isobars.
- **Skew-T log-P**, styled after Air Force operational weather squadron products: temperature, dewpoint, a surface parcel with CAPE/CIN shading, LCL/LFC/EL, wind barbs, a hodograph and stability indices.
- **Meteogram**: a time–height cross-section (RH, isotherms, wind) above panels for 2 m T/Td, 10 m wind and gust, MSLP, and precipitation with cloud cover.
- **Observations** on the map and globe: MRMS composite reflectivity, MESH hail size and the 60-minute rotation track as map layers, and NOAA ProbSevere v3 storm objects as an overlay (outlines coloured by the probability of any severe weather, 30-minute motion arrows). They are matched to the shared valid time T (nearest sample within ±20 min, stamped on the map), so the model and the radar can be compared at the same time. Click a storm object for its ProbHail, ProbWind and ProbTor, the main predictors, and its probability history. Without a server the page uses a labelled synthetic stand-in for the first 24 hours.
- **Globe** (Three.js): the map's field and products for the current level and time, wrapped on a rotatable Earth with day and night from the sun's elevation (computed with [torch_spa](https://github.com/leaver2000/torch_spa) on the server). The globe is also a controller: click the surface for **Y X**, drag the handle on the level stalk standing on the selected point for **Z**, and drag around the time bezel for **T**.
- **3D scene** (Three.js): a procedural view of the weather at the selected point, time and level. The model column is reduced to categorical weather organised like CIGI 3.3 Weather Control layers (ground fog, up to three cloud layers typed St/Sc/Ns/As/Ac/Cs/Ci/Cc/Cu/Cb, rain/snow/sleet/hail), and the scene is drawn only from those layers: sky and sun from the valid time, puff clouds drifting with the layer wind, precipitation, lightning, and visibility fog. The camera sits at the selected level. A panel shows the flight category, a model-derived METAR-style line and the layer table; **Copy CIGI JSON** exports the layers.

All the views share one cursor in **X Y Z T**:

| View      | Controls | Input |
|-----------|----------|-------|
| Map       | Y X      | Click a point, or choose a station |
| Skew-T    | Z        | Click or drag vertically; ↑ ↓ when focused |
| Meteogram | T, Z     | Click or drag for T; height in the time–height panel sets Z; ← → (Shift = 6 h), ↑ ↓, Play |
| Globe     | Y X, Z, T | Click the surface; drag the level-stalk handle; drag the time bezel. Drag rotates, wheel or pinch zooms, double-click flies in. Keys: arrows rotate, PgUp PgDn level, [ ] time, Enter picks the centre, Home flies to the point |
| 3D scene  | view only | Follows X Y Z T; drag or arrow keys to look around, wheel to zoom |

## Multiple windows

In an operations setting the views live on several monitors. Any number of browser windows on the same machine (same origin) work as one console:

- **Linked state.** Each window keeps its own copy of the cursor (**X Y Z T**) and the data source; changes go out on a [BroadcastChannel](https://developer.mozilla.org/docs/Web/API/BroadcastChannel) and every linked window applies them. Level and time travel as physical values (hPa, valid time), so a window that is momentarily on a different run still lands on the right level and hour. A window opened later joins the running session's state and source.
- **Pop-out.** The ⧉ button on a view opens it alone in its own window and hides it here; **Bring back** (or closing that window) docks it again.
- **Unlink.** The **Linked** button holds a window where it is (say, a sounding you want to keep while you browse elsewhere); clicking it again rejoins the shared state.
- **Layouts.** **Windows → Presets** opens a working arrangement, such as map / soundings / MRMS radar / globe, one window per monitor via the [Window Management API](https://developer.mozilla.org/docs/Web/API/Window_Management_API) where the browser grants it (Chromium), otherwise tiled on this screen. **Save current windows as a layout** records every linked window's views, map layer and position, and reopens them in place later. If the browser allows only some of the new windows, the rest are offered as buttons.
- **URLs.** `?view=map,skewt` shows just those views (`map`, `globe`, `skewt`, `meteogram`, `scene`), `?layer=mrms` starts the map on a layer, and `?link=<name>` puts a window in a separate group, so two independent sets of windows can run side by side.
- **Data.** Each window fetches what it shows. API data responses carry `Cache-Control: public, max-age=60` (`WX_CACHE_SECONDS`), so windows asking for the same map, point or observation share one fetch through the browser cache.

## Architecture

```
  NOAA open data (S3)                         docker compose
  ───────────────────                         ─────────────────────────────────────────────────────
  noaa-hrrr-bdp-pds     .idx + byte ranges    ingest ──► db (SeaweedFS, S3 API) ◄── server ◄── client
  noaa-rrfs-ops-pds   ─────────────────────►  ecCodes      Icechunk repository       FastAPI    nginx + page
                                              nzthermo     (zarr v3, versioned)      /api/*     :8080
  ARCO-ERA5 (GCS Zarr)  whole-globe chunks    xarray                                 torch_spa
  gcp-public-data-arco-era5 ─────────────────►
  noaa-mrms-pds         S3 listing + .gz      MRMS grids, ProbSevere GeoJSON (ring of time slots)
  (MRMS, ProbSevere) ────────────────────────►
```

- **ingest** (`python -m wxserver.ingest loop`) finds the newest HRRR and RRFS cycles. It reads each forecast hour's `.idx` inventory and downloads only the GRIB2 messages it needs, merging adjacent byte ranges. It decodes them with ecCodes on the native 3 km Lambert grid, then uses **nzthermo** to compute gridded SBCAPE, SBCIN, MUCAPE, MLCAPE, LCL pressure and lifted index. Each forecast hour is committed to **Icechunk** as one snapshot, so readers never see a partly written hour. Old runs are pruned, and expired snapshots are garbage-collected.
- **ERA5** comes from Google's analysis-ready, cloud-optimised ERA5 Zarr (`gs://gcp-public-data-arco-era5/ar/full_37-1h-0p25deg-chunk-1.zarr-v3`, read anonymously). ERA5 is a reanalysis, so each UTC day is stored as one run whose hours are the analysis times (`WX_ERA5_HOURS`, default 00/06/12/18). The grid is flipped to ascending latitude and −180…180 longitude and thinned by `WX_ERA5_STRIDE` (2 = 0.5°). Fields go through the same unit conversions and nzthermo derivation as the GRIB path. ARCO-ERA5 chunks hold a whole globe at all 37 levels for one hour (about 154 MB per pressure variable), so each analysis hour reads roughly 1 GB. ERA5T trails real time by about a week; `latest` uses the last complete day before `valid_time_stop_era5t`. Any day back to 1940 can be ingested with `--run`.
- **MRMS and ProbSevere** come from `noaa-mrms-pds`. Files are found by listing the bucket (the names carry the second each mosaic finished, so they can't be guessed). The ingest samples the file nearest every `WX_MRMS_EVERY_MIN` (10) minutes for reflectivity, precipitation rate, MESH and rotation track, plus the ProbSevere GeoJSON for the same time. The grids are thinned by `WX_MRMS_STRIDE` (2 = 0.02°) with a block maximum (a mean for precipitation rate), so storm cores survive. Each sample is written to a ring of time slots under `/obs` covering `WX_MRMS_RETAIN_HOURS` (6), one Icechunk snapshot per sample, with the compacted ProbSevere objects stored as JSON beside the grids. MRMS's −999 (no radar coverage) becomes NaN and −99 (no echo) becomes −30 dBZ. `--run YYYYMMDDHH[MM]` backfills the window ending then, for case studies; MRMS on AWS goes back to 2020.
- **server** (FastAPI) serves these endpoints:
  - `/api/catalog`: models, runs, available hours and levels.
  - `/api/map`: native-grid fields resampled onto a regular lat/lon grid for a bounding box, using a KD-tree on the sphere so any projection works.
  - `/api/point`: every hour of the column at the nearest grid point, plus a full nzthermo parcel analysis (trace, SB/MU/ML CAPE and CIN, LCL, LFC, EL, LI, DCAPE) and the sun's elevation and azimuth.
  - `/api/obs/map`, `/api/obs/point`: MRMS grids nearest a time (block-aggregated to the requested resolution) and MRMS time series at a point. `/api/catalog` lists the stored sample times under `obs`.
  - `/api/probsevere`, `/api/probsevere/track`: ProbSevere v3 objects nearest a time, and one object's history across the stored times.
  - `/api/solar`: the subsolar point and sun elevation/azimuth on a global grid for any time. It uses **torch_spa** (the NOAA solar-position algorithm in PyTorch) when installed, which the Docker image does with CPU-only torch, and a NumPy implementation of the same equations otherwise (`/api/health` reports which). The globe's day and night and the 3D scene's sun come from here.
- **db** is SeaweedFS running as a single-node S3 gateway. MinIO's community edition stopped publishing images in October 2025. Icechunk needs an S3 server that supports conditional writes (`If-Match`/`If-None-Match`), which SeaweedFS does.
- **client** is the single-page console behind nginx, which also proxies `/api`. On load the page looks for `/api/catalog`. If the API responds, it switches to live data and shows a model and run picker. If not (when opened as a plain file or published as a static page, for example), it falls back to its built-in synthetic atmosphere.

### Storage layout

```
/{model}                     attrs: name, grid_id, ny, nx, stride, bbox
/{model}/grid/lat, lon, hgt
/{model}/runs/{YYYYMMDDHH}   attrs: init, fhrs (planned), done, levels
    m_{z,t,td,u,v}   (fhr, level, y, x)  chunks (1, 1, 256, 256)   map planes
    c_{z,t,td,u,v}   (fhr, level, y, x)  chunks (1, L, 48, 48)     sounding columns
    s_{...}          (fhr, y, x)         chunks (1, 256, 256)      surface + nzthermo fields
```

Pressure-level fields are stored twice. A map needs one level over the whole domain, while a sounding or meteogram needs every level at one point for every hour. With a single chunk shape, one of those reads would pull hundreds of MB.

## Run it

```sh
cp .env.example .env        # models, levels, forecast hours, strides, retention, credentials
docker compose up --build
open http://localhost:8080
```

The first HRRR forecast hour appears a minute or two after start-up; the page polls the catalog every minute. Ingest cost per forecast hour at native resolution is roughly 37 levels × 5 fields plus about 12 surface fields, a few hundred MB of GRIB2. To trade resolution for speed and storage, set `WX_STRIDE=2` and/or a coarser `WX_LEVELS`.

One-off ingest, for a specific cycle or hours:

```sh
docker compose run --rm ingest python -m wxserver.ingest once --model hrrr --fhr 0-6
docker compose run --rm ingest python -m wxserver.ingest once --model rrfs --run 2026112712
docker compose run --rm ingest python -m wxserver.ingest once --model era5 --run 2021082900   # any ERA5 day
docker compose run --rm ingest python -m wxserver.ingest once --model mrms --run 2024052022   # MRMS + ProbSevere for the 6 h ending then
```

## Develop without network access

```sh
cd server
pip install "Cython==3.0.11" numpy setuptools setuptools_scm wheel
pip install --no-build-isolation "git+https://github.com/leaver2000/nzthermo@3435f97683ec826ea1ee625cfc95c98ac38a8381"
pip install -e ".[test]" boto3
pytest -q                      # fake NOAA bucket -> ingest -> Icechunk -> API, plus Icechunk over S3 (moto)
python -m tests.devstack       # fake HRRR, ERA5 and MRMS/ProbSevere through the same pipeline, then serves API + client on http://127.0.0.1:8000
```

`tests/fakenoaa.py` writes real GRIB2 files (Lambert conformal, encoded with ecCodes) with wgrib2-style `.idx` sidecars and serves them over HTTP with Range support. The pipeline under test is the one that runs against NOAA.

The client is `client/src/index.template.html`. Run `node client/tools/build.js` to inline the basemaps (`data/geo.json` for CONUS, `data/world.json` for the globe and global maps, built by `tools/geo.js` and `tools/world.js`), `client/src/scene3d.js` and `client/src/globe.js` into `client/index.html`. Without a server the page offers two synthetic sources, CONUS (0.5°) and Global (2°). The 3D view imports Three.js 0.187.0 from `client/vendor/` (the Docker build puts it there; locally, `npm i three@0.187.0` and copy `build/three.module.js` and `build/three.core.js`), falling back to the jsDelivr CDN. Serve the client over HTTP; module imports do not work from `file://`.

## Notes

- **nzthermo build:** current Cython (3.1 and later) rejects the `bint` ufuncs in `_ufunc.pyx`, and pip 25.2 and later no longer applies constraints to isolated build environments. A plain `pip install git+…/nzthermo` therefore fails, so the Dockerfile builds it with Cython 3.0.11 and `--no-build-isolation`.
- **RRFS paths:** RRFS v1 went operational in October 2026 on `noaa-rrfs-ops-pds`. The default path template follows NCEP's naming (`rrfs.YYYYMMDD/CC/rrfs.tCCz.prslev.3km.fFFF.conus.grib2`). If the bucket layout differs, override it with `WX_RRFS_PATH`.
- **Terrain:** pressure levels below the ground are dropped from each profile before nzthermo runs, and the surface (psfc, 2 m T/Td) becomes the first level. nzthermo calls are grouped by the number of levels above ground, so every call gets NaN-free arrays.
