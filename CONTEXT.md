# wxctrl — Wx Analysis Console: rebuild context

This file is the single entry point for understanding, maintaining or rebuilding the project from scratch. It states what the system is, how its parts fit together, the contracts between them, and where each algorithm is documented in detail under [`docs/`](docs/). Every number quoted in `docs/` was produced by running the code (the synthetic atmosphere in the browser, or the real ingest pipeline on the fake data feeds in `server/tests/`), not invented.

Repository: `github.com/leaver2000/wxctrl` (private; history moved from `leaver2000/wxcontrol`). State as of commit `542d745` (29 Nov 2026).

---

## 1. What it is

A weather analysis platform for operational forecasting, styled after windy.com (map) and US Air Force Operational Weather Squadron products (Skew-T, meteogram). All views share one cursor in four dimensions and each view controls part of it:

| View | Sets | How |
|---|---|---|
| Map | **Y X** | click (snaps to stations within 8 px); pan, zoom, pinch |
| Skew-T | **Z** | click or drag vertically; ↑ ↓ |
| Meteogram | **T**, and **Z** in the time–height panel | click or drag; ← → (Shift = 6 h), ↑ ↓; Play |
| Globe | **Y X**, **Z**, **T** | click the surface; drag the level-stalk handle; drag the time bezel |
| 3D scene | view only | follows X Y Z T; look around with drag / arrows |

Data sources: a built-in **synthetic atmosphere** (CONUS 0.5° or Global 2°, works with no server), live **HRRR** and **RRFS** (NOAA GRIB2), **ERA5** reanalysis (ARCO Zarr), and observations from **MRMS** radar mosaics and **NOAA ProbSevere v3** storm objects. Views can be spread across **several linked browser windows** (multi-monitor ops desk).

## 2. Architecture

```
 NOAA S3 (HRRR, RRFS GRIB2 + .idx) ──byte ranges──┐
 Google ARCO-ERA5 Zarr (anonymous) ──whole chunks─┼─► ingest worker ──► Icechunk repo (zarr v3) ◄── FastAPI server ◄── nginx ◄── browser windows
 NOAA noaa-mrms-pds (MRMS .grib2.gz, ProbSevere)──┘    (wxserver.ingest)     on SeaweedFS (S3)          (wxserver.api)    /api proxy   (index.html)
                                                        ecCodes, xarray,                                   KD-tree resample               BroadcastChannel
                                                        nzthermo, torch_spa                                torch_spa sun                  between windows
```

Containers (`docker-compose.yml`): `db` (SeaweedFS S3 on :8333), `db-init` (creates bucket `wxdata`), `ingest` (loop), `server` (uvicorn :8000, 2 workers), `client` (nginx :8080, proxies `/api/`).

The client is **one HTML file** built from `client/src/index.template.html` with modules inlined (`obs.js`, `scene3d.js`, `globe.js`, `link.js`) plus the basemaps. Three.js 0.187.0 is loaded with dynamic `import()` from `./vendor/` (falls back to jsDelivr). No framework, no bundler.

## 3. Repository map

| Path | Lines | Role | Detail |
|---|---|---|---|
| `client/src/index.template.html` | 961 | CSS, HTML, core JS: helpers, synthetic model, data source, state store, map, products, Skew-T, meteogram, source picker | [01](docs/01-client-core-and-state.md) [02](docs/02-synthetic-atmosphere.md) [03](docs/03-map-and-products.md) [04](docs/04-skewt-and-meteogram.md) |
| `client/src/obs.js` | 118 | MRMS layers, ProbSevere overlay/card, synthetic observations | [07](docs/07-observations-mrms-probsevere.md) |
| `client/src/scene3d.js` | 233 | `wxState` categorical weather, CIGI JSON, Three.js scene | [05](docs/05-3d-scene.md) |
| `client/src/globe.js` | 208 | Three.js globe, on-globe controls | [06](docs/06-globe.md) |
| `client/src/link.js` | 141 | Linked windows, pop-out, layouts | [01](docs/01-client-core-and-state.md#linked-windows) |
| `client/tools/build.js` / `geo.js` / `world.js` | | inline modules + basemaps; build CONUS / world basemaps | [10](docs/10-build-deploy-test.md) |
| `client/data/geo.json`, `world.json` | | CONUS 50m lines + 0.5° land mask; world 110m lines + 1° mask | [02](docs/02-synthetic-atmosphere.md#land-mask-and-terrain) |
| `server/wxserver/config.py` | 93 | all settings, env prefix `WX_` | [10](docs/10-build-deploy-test.md#configuration) |
| `server/wxserver/models.py`, `idx.py`, `fetch.py`, `decode.py` | | GRIB model registry, `.idx` inventories, byte-range fetch, ecCodes decode | [08](docs/08-backend-ingest-and-storage.md) |
| `server/wxserver/ingest.py` | 317 | worker: discover runs, fetch, decode, derive, commit | [08](docs/08-backend-ingest-and-storage.md) |
| `server/wxserver/thermo.py` | 192 | profiles for nzthermo; gridded and sounding parcels | [08](docs/08-backend-ingest-and-storage.md#thermodynamics-with-nzthermo) |
| `server/wxserver/store.py` | 216 | Icechunk layout, catalog, writes, prune, GC | [08](docs/08-backend-ingest-and-storage.md#icechunk-layout) |
| `server/wxserver/era5.py` | 249 | ARCO-ERA5 reader | [08](docs/08-backend-ingest-and-storage.md#era5) |
| `server/wxserver/mrms.py` | 318 | MRMS + ProbSevere ingest, ring storage | [07](docs/07-observations-mrms-probsevere.md) |
| `server/wxserver/solar.py` | 107 | sun position: torch_spa or NumPy | [08](docs/08-backend-ingest-and-storage.md#solar-geometry) |
| `server/wxserver/api.py` | 428 | FastAPI endpoints | [09](docs/09-api-reference.md) |
| `server/tests/` | | fakes (NOAA, ERA5, MRMS), devstack, 34 tests | [10](docs/10-build-deploy-test.md#tests) |
| `server/scripts/build_torch_spa.sh` | | builds torch_time + torch_spa wheels around their packaging bugs | [11](docs/11-external-projects.md) |
| `docker-compose.yml`, `*/Dockerfile`, `.env.example`, `.github/workflows/ci.yml` | | deployment and CI | [10](docs/10-build-deploy-test.md) |

## 4. Core contracts

**Shared state** (client): `S={lat,lon,z,t}`. `z` is an index: `0` = surface, `k` = `PL[k-1]` hPa. `t` is an index into `STEPS` (forecast hours). Only `setState(patch, src)` mutates it: it clamps (`z∈[0,len(PL)]`, `t∈[0,NT-1]`, lat/lon 0.5° inside `DOM`) and calls every subscriber with `(changedKeys, src)`. Valid time is `vt(t)=INIT+STEPS[t]·3600 s`. Across windows, level and time travel as physical values (`p` hPa, `valid` epoch ms). See [01](docs/01-client-core-and-state.md).

**Data access** (client): views call only `column(lon,lat,t)` and `grid(li,t)`. Synthetic mode computes them; remote mode returns `null` until `/api/point` / `/api/map` arrive, then schedules a redraw.

**Column object** (both sources): `{lon,lat,t,h,ps,mslp,sh, sfc:{p,z,T,Td,u,v,rh,gust,pr,snow,tcc}, lev:[{p,z,zagl,T,Td,rh,cf,u,v,w,bg}], srv?, sun?}`. Units: °C, m, m/s, hPa, mm/h; `w` is ω in Pa/s; `bg` = level below ground.

**Grid object**: `{g:{lon0,lat0,dlon,dlat,nx,ny}, U,V,W,T,RH,CF,PR,SN,ISO,BG,S,(CAPE,REFC)}`, Float32Arrays row-major, `ISO` = geopotential height (m) on levels or MSLP (hPa) at the surface. Observation grids use `OR,OM,OZ` (dBZ, mm, 10⁻³ s⁻¹).

**API wire format**: map bands are float32 little-endian, base64 per band, on a regular lat/lon grid of cell centres (`lon0+dlon/2…`). See [09](docs/09-api-reference.md).

**Storage**: one Icechunk repository, branch `main`; each forecast hour / analysis hour / MRMS sample is one commit. Pressure fields are stored twice (`m_` map chunks, `c_` column chunks). See [08](docs/08-backend-ingest-and-storage.md#icechunk-layout).

## 5. Product catalogue

| Product | Algorithm | Example (from running the code) | Doc |
|---|---|---|---|
| Synthetic atmosphere | baroclinic waves + cyclone + terrain + diurnal cycle; geostrophic wind with friction | KOFF F000 500 hPa: z 5608 m, −24.5 °C, 254° 39 kt, ω −0.14 Pa/s | [02](docs/02-synthetic-atmosphere.md) |
| Base fields (wind, T, RH, clouds, precip, CAPE, radar) | bilinear sampling + 256-entry colour LUT, Mercator | layers and stops in doc | [03](docs/03-map-and-products.md) |
| Heights / isobars | marching squares, 30/60/120 m or 4 hPa | 500 hPa 5183–5897 m, 60 m interval, 198 segments at 5580 m | [03](docs/03-map-and-products.md#heights-and-isobars) |
| Isotherms | 5 °C, 0 °C emphasised | 500 hPa −41.4…−7.1 °C | [03](docs/03-map-and-products.md#isotherms) |
| Jet stream (300/250/200) | isotach shading 70/90/110/130/150 kt, block-max jet cores | 250 hPa core 139 kt; 300 hPa 132 kt at 36N 124W | [03](docs/03-map-and-products.md#isotachs-jets-and-low-level-jets) |
| Low-level jet (850/925) | shading 30–70 kt, LLJ label ≥ 40 kt | 850 hPa F030: LLJ 42 kt at 36N 97.5W | [03](docs/03-map-and-products.md#isotachs-jets-and-low-level-jets) |
| Mid-level vertical velocity (700/600) | ω ×10 → μb/s, contours −20…10 | 700 hPa −9.6…+2.0 μb/s | [03](docs/03-map-and-products.md#vertical-velocity) |
| PVA / NVA (500/400) | −V·∇(ζ+f) on smoothed winds, ×10⁻⁹ s⁻² | 500 hPa −5.2…+9.8, PVA max 41.5N 107.5W | [03](docs/03-map-and-products.md#absolute-vorticity-advection-pvanva) |
| Skew-T + indices | moist adiabats (RK2), parcel CAPE/CIN; nzthermo on server | KOFF: LI 5.8, K 19, TT 50, PW 15.1 mm | [04](docs/04-skewt-and-meteogram.md) |
| Server parcel (nzthermo) | SB/MU/ML CAPE, LCL/LFC/EL, LI, DCAPE | fake HRRR 35.2N 97.4W F003: SBCAPE 246, CIN −45, LCL 863 hPa, LFC 713, EL 403, LI −1.4 | [08](docs/08-backend-ingest-and-storage.md#thermodynamics-with-nzthermo) |
| Meteogram | time–height RH/isotherms/barbs + 4 surface panels | panels and thresholds in doc | [04](docs/04-skewt-and-meteogram.md#meteogram) |
| 3D categorical weather + METAR + CIGI | RH layers, parcel convection, precip type, fog, visibility, flight category | `18010KT 6SM -RA SCT016CB 12/08 A2989` | [05](docs/05-3d-scene.md) |
| Globe | equirectangular texture from the map rasteriser; sun-elevation shading; on-globe controls | stalk ×120, bezel ±150° | [06](docs/06-globe.md) |
| Sun position | NOAA solar equations (torch_spa / NumPy) | 21 Jun 2010 18:06Z 40N 105W: el 69.687°, az 140.42° (NOAA 69.687 / 140.422) | [08](docs/08-backend-ingest-and-storage.md#solar-geometry) |
| ERA5 global | ARCO Zarr whole-chunk reads, flip + roll grid | fake: point 42N 105W h 2496 m | [08](docs/08-backend-ingest-and-storage.md#era5) |
| MRMS layers | nearest file per 10-min mark, block max thinning, ring of slots | refl max 63.1 dBZ at 13:10Z (fake) | [07](docs/07-observations-mrms-probsevere.md) |
| ProbSevere objects | v3 GeoJSON compaction, tracks by ID | object 1001: PS 99, hail 90, wind 51, tor 60, MESH 2.37 in | [07](docs/07-observations-mrms-probsevere.md) |
| Linked windows | BroadcastChannel hello/snap/state/source protocol | real captured messages in doc | [01](docs/01-client-core-and-state.md#linked-windows) |

## 6. Rebuild order

1. **Client core** (single HTML): helpers and constants → synthetic atmosphere → data-source abstraction → state store → map (Mercator, raster, basemap) → Skew-T → meteogram → wiring/scheduler. Verify with the synthetic source only.
2. **Map products**: derived fields cache, marching squares, standard products by level, legend.
3. **Backend**: settings → model registry → `.idx` planning + byte-range fetcher → ecCodes decode → unit conversion → nzthermo derive → Icechunk writer → API (`/catalog`, `/map`, `/point`). Build the fake NOAA bucket and the pipeline test at the same time.
4. **Compose**: SeaweedFS (Icechunk needs S3 conditional writes; MinIO no longer publishes images), nginx proxy, healthchecks.
5. **3D scene**: `wxState` first (testable without WebGL), then the renderer.
6. **ERA5 + solar + globe**: regular-grid handling in store/API (global bbox, native-res floor), torch_spa install script, globe module.
7. **MRMS + ProbSevere**: S3 listing, ring store, obs endpoints, client layers/overlay/card.
8. **Linked windows**: `data-view` names, link module, cache headers.

Per-step acceptance checks are listed in [docs/10](docs/10-build-deploy-test.md#acceptance-checks).

## 7. Decisions worth keeping

- **Two chunkings of the same data** (`m_` 1×1×256×256, `c_` 1×L×48×48): maps read one level over the domain, soundings read all levels at one point for every hour. One layout would make one of those reads touch hundreds of MB.
- **Profiles for nzthermo are rebuilt** as `[surface, levels above ground…, NaN padding]` and **grouped by depth** before calling nzthermo; NaN padding made nzthermo return 0 MU/ML CAPE.
- **Physical values across windows** (hPa, valid ms) so a window on another run still lands on the right level/hour.
- **Block maximum** when thinning MRMS (keeps storm cores); mean for precipitation rate.
- **Find MRMS files by listing**, never by guessing names (they carry the second the mosaic finished).
- **Regular lat/lon grids are never resampled finer than native** (nearest-neighbour stair-steps).
- **SeaweedFS, not MinIO**: Icechunk relies on conditional writes; MinIO stopped publishing images.
- **ERA5 as "runs"**: each UTC day is a run whose hours are analyses; client labels `ANL 12Z`.
- **Synthetic data is always labelled** as synthetic (footer, chips, ProbSevere card, METAR line "model-derived").

## 8. Known gaps and things to verify

- MRMS/ProbSevere bucket prefixes (`CONUS/{product}/{date}/`, `ProbSevere/{date}/`) were inferred; the sign convention of ProbSevere `MOTION_SOUTH` is read as southward-positive (`v = −MOTION_SOUTH`); MRMS PNG-packed GRIB2 needs ecCodes with PNG. See [07](docs/07-observations-mrms-probsevere.md#unverified).
- Not exercised against the live services from the build sandbox: ARCO-ERA5 on GCS, the real MRMS bucket, multi-monitor window placement, the Docker image build (CI builds it).
- CIGI enumerations follow CIGI 3.3 §4.1.12 as read; check against the target IG's ICD.
- nzthermo has open fixes (#27–#48) and torch_spa/torch_time packaging bugs worked around here. See [11](docs/11-external-projects.md).
- The page footer's "Live data" note still says MinIO; the stack uses SeaweedFS (cosmetic, `index.template.html` footer).
- Not built yet: satellite imagery, a forms/briefing view, observed precip on the meteogram.

## 9. History

| Commit | Date | Change |
|---|---|---|
| `1846639` | 27 Nov 2026 | Console: linked map, Skew-T, meteogram; synthetic atmosphere |
| `678a3df` | 27 Nov | GRIB backend: HRRR/RRFS ingest into Icechunk, nzthermo, FastAPI, compose |
| `f09d60d` | 28 Nov | Standard level products: jets/LLJ, isotherms, ω, PVA/NVA |
| `acb9d2e` | 28 Nov | 3D scene (Three.js), CIGI-style weather layers |
| `7fdb02a` | 29 Nov | ERA5, globe view, torch_spa solar geometry |
| `cd5a858` | 29 Nov | MRMS + ProbSevere |
| `542d745` | 29 Nov | Linked windows, pop-out, monitor layouts |

The same work exists as PRs #1–#6 on the old `leaver2000/wxcontrol` repository.
