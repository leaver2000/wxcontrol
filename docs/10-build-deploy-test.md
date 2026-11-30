# 10 · Build, deploy and test

Back to [CONTEXT](../CONTEXT.md).

## Client build

```
client/
  src/index.template.html   the app: HTML, CSS, core JS, with placeholders
  src/scene3d.js globe.js obs.js link.js
  data/geo.json             CONUS basemap (50m coast, borders, US states) + land mask
  data/world.json           world basemap (110m coast + borders) + 1° land mask
  tools/build.js            inlines everything → client/index.html
  tools/geo.js / world.js   regenerate the basemaps (world-atlas, us-atlas, topojson-client, d3-geo)
```

- **`node tools/build.js`** replaces the placeholders `/*GEOW*/`, `/*GEO*/`, `/*SCENE3D*/`, `/*GLOBE*/`, `/*OBS*/` and `/*LINK*/` with the files' contents. Replacement functions are used so `$` in the code is not treated as a pattern. Missing placeholders throw. The output, `index.html`, is one self-contained file (about 250 KB with the basemaps).
- **`npm run geo`** rebuilds `geo.json`; `world.js` builds `world.json`. Both need the devDependencies in `package.json`.
- **`npm run serve`** serves the client on :8080 with no cache. Without a server, the page falls back to the synthetic model.
- **Three.js** is not bundled. The Docker build copies `three.module.js` and `three.core.js` (0.187.0) into `vendor/`, and the page tries `<meta name="wx-three">`, then `./vendor/three.module.js`, then jsDelivr. `client/vendor/` is git-ignored.

## Server image

`server/Dockerfile` has two stages and serves both the `server` and `ingest` containers.

1. **Build stage:**
   - nzthermo from GitHub at `3435f97683ec826ea1ee625cfc95c98ac38a8381`, built with **Cython 3.0.11 and `--no-build-isolation`**. Its `_ufunc.pyx` uses `bint` ufuncs that Cython ≥ 3.1 rejects, and pip ≥ 25.2 no longer applies constraints inside isolated builds.
   - When `WITH_TORCH=1` (the default), `scripts/build_torch_spa.sh` builds torch_time and torch_spa wheels ([11](11-external-projects.md)).
   - Then the wxserver wheel.
2. **Runtime stage:**
   - `python:3.12-slim` with `libgomp1` (OpenMP for nzthermo);
   - CPU torch from `https://download.pytorch.org/whl/cpu`, then all wheels;
   - user `wx` (uid 1000), `OMP_NUM_THREADS=4`;
   - healthcheck `GET /api/health`;
   - `uvicorn wxserver.api:app --workers 2` on :8000.

Python dependencies: numpy, scipy (cKDTree), zarr ≥ 3, icechunk ≥ 2, eccodes + eccodeslib, httpx, fastapi, uvicorn, pydantic-settings, xarray, fsspec, gcsfs, aiohttp. Test extras: pytest, moto[server] (plus boto3 in CI).

## docker compose

```
cp .env.example .env && docker compose up --build      →  http://localhost:8080
```

| Service | Image | Role |
|---|---|---|
| db | `chrislusf/seaweedfs` | single-node S3 gateway on :8333, bound to 127.0.0.1. An identity file is generated from `S3_ACCESS_KEY`/`S3_SECRET_KEY`. Healthcheck: `/cluster/status` on 9333 |
| db-init | same | creates bucket `WX_S3_BUCKET` (default `wxdata`) once with `weed shell` |
| ingest | `./server` | `python -m wxserver.ingest loop` |
| server | `./server` | FastAPI; `WX_CORS_ORIGINS` |
| client | `./client` | nginx: builds `index.html` (node 22) and serves it; proxies `/api/` → `server:8000` (120 s read timeout); gzip; `Cache-Control: no-cache` on the page |

Shared environment: `WX_STORE=s3`, `WX_S3_ENDPOINT=http://db:8333`, keys from `.env`, `WX_S3_ALLOW_HTTP=true`.

**SeaweedFS, not MinIO.** Icechunk commits need S3 conditional writes (`If-Match`/`If-None-Match`), and MinIO's community edition stopped publishing images in October 2025.

Useful commands:

```
docker compose run --rm ingest python -m wxserver.ingest once --model hrrr --fhr 0-6
docker compose run --rm ingest python -m wxserver.ingest once --model era5 --run 2021082900
docker compose logs -f ingest
```

## Configuration

Everything comes from `WX_*` environment variables (`server/wxserver/config.py`, documented in `.env.example`). `.env` is git-ignored; never commit it.

| Setting | Default | Notes |
|---|---|---|
| `WX_STORE` | `local` (`s3` in compose) | `local_path ./data/icechunk` |
| `WX_S3_BUCKET` / `_PREFIX` / `_ENDPOINT` / `_REGION` | `wxdata` / `icechunk` / — / `us-east-1` | |
| `WX_S3_ACCESS_KEY`, `WX_S3_SECRET_KEY` | — | from `.env` |
| `WX_S3_ALLOW_HTTP`, `WX_S3_CONDITIONAL_WRITES` | true, true | turn off conditional writes only for S3 servers without them |
| `WX_MODELS` | `hrrr,rrfs,era5,mrms` | |
| `WX_LEVELS` | `1000-100:25` | or a comma list |
| `WX_MAX_FHR` | 18 | cap per run |
| `WX_CYCLES` | `synoptic` | or `all` |
| `WX_STRIDE` / `WX_DERIVE_STRIDE` | 1 / 2 | native 3 km; CAPE etc. on every 2nd point |
| `WX_RETAIN_RUNS` | 2 | |
| `WX_POLL_SECONDS` | 300 | |
| `WX_LOOKBACK_HOURS` | 12 | |
| `WX_MERGE_GAP_BYTES` | 262144 | byte-range merge gap |
| `WX_HTTP_CONCURRENCY` / `_TIMEOUT` | 8 / 120 s | |
| `WX_HRRR_BASE_URL`, `WX_HRRR_PATH`, `WX_RRFS_*` | NOAA buckets | see [08](08-backend-ingest-and-storage.md#model-registry-modelspy) |
| `WX_ERA5_URL` | ARCO-ERA5 0.25° v3 on GCS | a local path or http(s) URL also works |
| `WX_ERA5_HOURS` / `_STRIDE` / `_RETAIN_DAYS` | `0,6,12,18` / 2 / 2 | one analysis hour reads about 1 GB (whole-globe chunks) |
| `WX_MRMS_BASE_URL` | `https://noaa-mrms-pds.s3.amazonaws.com` | |
| `WX_MRMS_PREFIX`, `WX_PROBSEVERE_PREFIXES` | `CONUS/{product}/{date}/`, `ProbSevere/{date}/,ProbSevere/PROBSEVERE/{date}/` | |
| `WX_MRMS_PRODUCTS` | `refl,prate,mesh,rot` | |
| `WX_MRMS_EVERY_MIN` / `_RETAIN_HOURS` / `_STRIDE` / `_LATENCY_MIN` | 10 / 6 / 2 / 4 | |
| `WX_PROBSEVERE` | true | |
| `WX_MAP_RES` / `WX_MAX_MAP_CELLS` | 0.1° / 1 500 000 | |
| `WX_CACHE_SECONDS` | 60 | data responses |
| `WX_CORS_ORIGINS` | `*` | |
| `WX_CLIENT_DIR` | — | serve a built client from `/` (dev) |

Client-side switches:
- `<meta name="wx-api">` (API base) and `<meta name="wx-three">` (Three.js URL);
- URL parameters `?view=map,skewt&link=group&layer=…` ([01](01-client-core-and-state.md)).

## Tests

`cd server && pytest -q` gives **34 passed** (32 test functions; some are parametrised) in about 15 s. nzthermo, ecCodes and, for the solar comparison, torch with torch_spa must be installed.

Fakes in `server/tests/`:
- **`fakenoaa.py`:** writes real GRIB2 files with ecCodes (Lambert conformal) plus wgrib2-style `.idx` files in the NOAA layout, and serves them from a local HTTP server that supports Range requests and answers S3 listings.
- **`fakeera5.py`:** a small Zarr store with ARCO variable names, latitude descending and longitude 0–360, `valid_time_stop`/`valid_time_stop_era5t` attributes, `geopotential_at_surface`, and a time axis that runs past the data.
- **`fakemrms.py`:** an MRMS bucket with gzipped GRIB2 files with irregular second stamps like the real ones, plus ProbSevere v3 GeoJSON (served by `fakenoaa.serve`).

| File | Tests | Covers |
|---|---|---|
| `test_idx.py` | 3 | `.idx` parsing, instantaneous preference, range merging |
| `test_pipeline.py` | 6 | fake bucket → ingest → Icechunk → API: catalog, surface and level maps, point sounding and series, RRFS with RH + PRMSL, idempotent re-ingest, error codes |
| `test_era5.py` | 9 | ERA5T stop, global catalog, global maps, default res within the cell limit, no resampling finer than native, point and dateline, a day past the data, `/api/solar`, cache headers |
| `test_mrms.py` | 10 | the window in the catalog, obs map values and coverage, coarsening keeps peaks and averages rain, a missing product is NaN not stale, time tolerance, point series, ProbSevere objects and track, ring overwrites the oldest slot, alternate ProbSevere prefix |
| `test_solar.py` | 3 | matches the NOAA calculator, grid shape and subsolar point, torch_spa = NumPy on a global grid |
| `test_s3.py` | 1 | Icechunk round trip over S3 (moto server) |

**Devstack** (`python -m tests.devstack` from `server/`):
- builds the fake HRRR run 2026112712 (21 levels, F000–F012, set with `DEVSTACK_FHRS`), 3 h of MRMS every 10 min, and fake ERA5;
- ingests them;
- serves the API and the built client on http://127.0.0.1:8000.

All the examples in [09](09-api-reference.md) come from it.

**CI** (`.github/workflows/ci.yml`):
1. `server-tests`: Python 3.12; install nzthermo (Cython 3.0.11, no isolation), wxserver `[test]` and boto3, CPU torch and torch_spa; assert `solar.ENGINE == 'torch_spa'`; `pytest -q`.
2. `compose-build`:
   - `docker compose config` and `build`;
   - bring up db, db-init, server and client with `WX_MODELS=hrrr`;
   - wait for `/api/health`;
   - check `/api/catalog`, `solar_engine: torch_spa`, `/api/solar` containing `subsolar`, and that the page contains "Wx Analysis Console".

**Browser checks** were run with Playwright (Chromium, headless) against the built page in synthetic mode and against the devstack. They are not part of the repo. In Playwright, `page.evaluate` must be given a function or an IIFE, not a function-returning expression.

## Acceptance checks

Use these to confirm a rebuild step by step (rebuild order in [CONTEXT §6](../CONTEXT.md)). Numbers refer to the synthetic model unless noted.

1. **Client core:**
   - the page opens on the synthetic CONUS model with the pin at KOFF;
   - clicking the map moves the Skew-T and meteogram;
   - dragging the Skew-T changes the level on the map;
   - dragging the meteogram changes the time everywhere;
   - KOFF F000 indices: SBCAPE 0, LI 5.8, LCL 1002 hPa, K 19, TT 50, PW 15.1 mm, FZL 6400 ft, shear 42 kt ([04](04-skewt-and-meteogram.md)).
2. **Map products:**
   - standard products per level match [03](03-map-and-products.md#standard-products-by-level);
   - the 300 hPa jet core label reads `J 132` near 36N 124W;
   - at 850 hPa F030 an `LLJ 42` label appears near 36N 97.5W;
   - 500 hPa vorticity advection peaks at 9.77×10⁻⁹ s⁻² near 41.5N 107.5W.
3. **Backend:**
   - `pytest` → 34 passed;
   - devstack `/api/point?model=hrrr&lat=35.2&lon=-97.4` F003 parcel: SBCAPE 246, LCL 863.2, LFC 713.3, EL 402.8.
4. **Compose:**
   - `docker compose up` → `/api/health` `{"ok":true,…,"solar_engine":"torch_spa"}`;
   - the ingest log shows `hrrr … f000: N messages`;
   - the footer text changes from the synthetic notice to a description of the live model, and "HRRR 3 km" appears in the source picker.
5. **3D scene:**
   - at 37N 101W t=6, the METAR reads `18010KT 6SM -RA SCT016CB 12/08 A2989` (VFR) and a Cb stands ahead of the camera;
   - at 32.5N 111.5W t=0 the night snow case is LIFR ([05](05-3d-scene.md)).
6. **ERA5, solar and globe:**
   - the catalog lists ERA5 with `global: true` and bbox ±180/±90;
   - the globe shows the field, the terminator, a stalk handle that changes the level, and a bezel that changes the time;
   - `/api/solar` at 2010‑06‑21 18:06Z gives el 69.687° at 40N 105W.
7. **MRMS and ProbSevere:**
   - devstack 13:10Z refl max 63.1 dBZ;
   - object 1001 with PS 99, whose card shows a sparkline from 12:10;
   - synthetic t=9: 10 objects, strongest `S433528-0` PS 23.
8. **Linked windows:**
   - popping out the Skew-T opens a window that follows the main window's pin;
   - dragging in either moves both;
   - the link badge counts peers;
   - closing the pop-out docks the view back ([01](01-client-core-and-state.md)).
