# 08 · Backend: ingest, thermodynamics and storage

Source: `server/wxserver/` — `models.py`, `idx.py`, `fetch.py`, `decode.py`, `ingest.py`, `thermo.py`, `store.py`, `era5.py`, `solar.py` (MRMS is in [07](07-observations-mrms-probsevere.md), the API in [09](09-api-reference.md)). Back to [CONTEXT](../CONTEXT.md).

One image runs both the API (`uvicorn wxserver.api:app`) and the worker (`python -m wxserver.ingest loop`). Everything is configured with `WX_` environment variables ([10](10-build-deploy-test.md#configuration)).

## Worker loop (`ingest.main_async`)

```
python -m wxserver.ingest {once|loop} [--model hrrr] [--run YYYYMMDDHH|latest] [--fhr 0-6|0,3,6]
for each model in WX_MODELS ("hrrr,rrfs,era5,mrms"):
   mrms  → mrms.ingest_window(end = now − latency)                       (07)
   era5  → era5.ingest_run(latest complete day)
   GRIB  → latest_run(): newest cycle ≤ lookback_hours (12) whose f00 .idx exists
           (cycles "synoptic" = 00/06/12/18, or "all")
           ingest_run(): every planned fhr not yet "done"; stop at the first one not published
after each pass: GC every 6 h (expire snapshots > 6 h old, garbage-collect); sleep poll_seconds (300)
"once" re-raises errors (tests); "loop" logs them and carries on
```

The forecast plan is `0 … min(WX_MAX_FHR=18, model max)`. The model max is 48 (HRRR) or 84 (RRFS) at synoptic cycles and 18 otherwise. Runs beyond `retain_runs` (2) are pruned when a new run starts.

## Model registry (`models.py`)

| Model | Base URL | Path | Level / surface product |
|---|---|---|---|
| hrrr | `noaa-hrrr-bdp-pds.s3.amazonaws.com` | `hrrr.{date}/conus/hrrr.t{cycle:02d}z.{product}f{fhr:02d}.grib2` | `wrfprs` / `wrfsfc` |
| rrfs | `noaa-rrfs-ops-pds.s3.amazonaws.com` | `rrfs.{date}/{cycle:02d}/rrfs.t{cycle:02d}z.{product}.3km.f{fhr:03d}.conus.grib2` | `prslev` / `2dfld` |

**Pressure-level variables:**
- HGT, TMP and UGRD/VGRD.
- Humidity: DPT if present on every level, else RH, else SPFH.
- VVEL is optional (ω, Pa/s).
- Levels default to `1000-100:25` (37 levels) and are intersected with what the `.idx` lists; at least 5 are required.

**Surface variables** (`.idx` level text; `*` means prefix):

| Key | GRIB names | Level |
|---|---|---|
| t2m, td2m, rh2m | TMP, DPT, RH | `2 m above ground` |
| u10, v10 | UGRD, VGRD | `10 m above ground` |
| psfc, hgt | PRES, HGT | `surface` |
| mslp | MSLMA, PRMSL or MSLET (first found) | `mean sea level` |
| gust, prate, csnow | GUST, PRATE, CSNOW | `surface` |
| tcc, refc | TCDC, REFC | `entire atmosphere*` |

Required: t2m, u10, v10, psfc. A surface field missing from the surface file is looked up in the level file.

## `.idx` planning and byte-range fetch (`idx.py`, `fetch.py`)

NOAA publishes a wgrib2 inventory next to every GRIB2 file. Each line is `n:offset:d=YYYYMMDDHH:VAR:LEVEL:FCST:`.

- **Parsing.** `parse` sorts lines by offset; message `k` ends at `offset(k+1) − 1`, and the last message runs to the end of the file.
- **Forecast filter.** `_fcst_ok` keeps `anl` or `0 …` at F000; at later hours it keeps `{fhr} …` or a range ending `-{fhr} …`.
- **Picking.** `pick(entries, names, level)` takes the first name that matches, preferring **instantaneous** messages over accumulations and averages.
- **Range merging.** `plan_ranges(entries, gap)` merges messages that are less than `merge_gap` (262 144 bytes) apart into one HTTP range. The bytes in between are downloaded and thrown away, which is cheaper than another request.

Example (the fixture in `tests/test_idx.py`):

```
1:0:d=2026112712:HGT:500 mb:anl:
2:100:d=2026112712:TMP:500 mb:anl:
3:250:d=2026112712:TMP:2 m above ground:anl:
4:400:d=2026112712:APCP:surface:0-1 hour acc fcst:
5:2000000:d=2026112712:PRATE:surface:1 hour fcst:
6:2100000:d=2026112712:TCDC:entire atmosphere (considered as a single layer):1 hour fcst:

parse → message 1 is bytes 0–99; message 6 runs to the end of the file (end None)
pick(("PRATE",), "surface")                     → 5
pick(("MSLMA","TCDC"), "entire atmosphere*")    → 6 (wildcard level, second name)
plan_ranges([1,2,5,6], gap=1000)                → (0–249: 1,2), (2000000–end: 5,6)
plan_ranges([1,2,5,6], gap=3_000_000)           → one range
```

`Fetcher`:
- uses `httpx.AsyncClient` with a semaphore (`http_concurrency` 8);
- `text`/`content` return `None` on 403/404 (not published yet);
- range GETs retry 4 times with backoff;
- a 200 response to a range request (the server ignored Range) is sliced locally;
- `messages()` splits each merged blob back into its messages.

## Decode (`decode.py`)

ecCodes `codes_new_from_message` per message:
- **Shape:** `Nx/Ny` (Lambert) or `Ni/Nj` (lat/lon).
- **Missing values:** bitmap-missing → NaN.
- **Grid:** lat/lon arrays (lon wrapped to ±180) are taken from the first message only. `grid_id` = SHA-1 of the grid type, the shape and a 7×7 subsample of the coordinates (first 12 hex characters), so a changed grid is detected.

`build_step` applies `WX_STRIDE` (1 = native 3 km) and converts units:
- **Temperatures:** K → °C.
- **Dewpoint:** derived from RH (`td_from_rh`) or q (`td_from_q`) when not present, then clipped to ≤ T.
- **Pressures:** Pa → hPa.
- **MSLP fallback** when absent: hypsometric `psfc·exp(h/(29.27·(T+273.15+0.0065h/2)))`.
- **Other fields:** PRATE ×3600 (kg m⁻² s⁻¹ → mm/h); TCC/100; REFC < −20 → NaN.

Moisture helpers (`thermo.py`, Bolton/Magnus):

```
esat(T)     = 6.112·exp(17.67T/(T+243.5))  hPa
td_from_e   = 243.5·a/(17.67 − a),  a = ln(e/6.112)
td_from_rh  = td_from_e(esat(T)·clip(RH,0.5,100)/100)
td_from_q   : w = q/(1−q),  e = w·p/(0.622+w)
rh_from_td  = clip(100·esat(Td)/esat(T), 0, 100)
```

## Thermodynamics with nzthermo

[nzthermo](https://github.com/leaver2000/nzthermo) (the user's own (N, Z) library, built from commit `3435f976…`) works on rectangular `(N, Z)` arrays in SI units (Pa, K). Terrain makes every column start at a different pressure, so `thermo.py` reshapes the data first.

**`surface_profiles(levels, t, td, psfc, t2m, td2m)`**:
- **Inputs:** levels (Z,) descending; t, td (N, Z) in °C; psfc, t2m, td2m (N,).
- **Steps:**
  - keep only the levels above ground (`p < psfc − 1`), shifted left so each row starts at its first above-ground level;
  - prepend the surface values (p = psfc, T = t2m, Td = min(td2m, t2m));
  - pad the top with NaN;
  - convert to Pa and K;
  - clip Td to ≤ T on every level.
- **Examples** (levels 1000, 925, 850, 700, 500):
  - psfc 1005 → `[1005, 1000, 925, 850, 700, 500]`
  - psfc 880 → `[880, 850, 700, 500, NaN, NaN]`

**`_by_depth(P, T, D, fn)`**: nzthermo needs NaN-free rows of equal length. Rows are grouped by the number of finite levels; each group is trimmed and `fn` is called once per group (groups with < 3 levels are skipped); the results are scattered back.

**Gridded indices** (`gridded_indices`, ingest; `derive()` computes on every `derive_stride`-th point (2) and expands back by repetition):
- `sbcape, sbcin = surface_based_cape_cin`
- `mucape = most_unstable_cape_cin[0]`
- `mlcape = mixed_layer_cape_cin[0]`
- `lcl = lcl(P0,T0,D0)[0]/100` (hPa)
- `li = T_env(500 hPa) − T_parcel(500 hPa)`, both interpolated linearly in log-p (`interp_logp`) from `parcel_profile`

The results are stored as surface fields `s_sbcape` … `s_li`. The map's CAPE layer uses `sbcape`.

**Sounding parcels** (`sounding_parcels`, `/api/point`, one profile per forecast hour):
- `parcel_profile_with_lcl` → the trace (pressure in hPa, temperature in °C, rounded), with the LCL inserted;
- SB/MU/ML CAPE and CIN; `lcl` (p, T);
- `lfc(which="bottom")`, `el(which="top")` (reported only when SBCAPE > 0);
- `downdraft_cape` (NaN if it fails on a shallow profile);
- LI as above.

Warnings and floating-point errors are silenced while nzthermo runs (`_quiet`).

Example (fake HRRR, run 2026112712, F003, 35.2N 97.4W → grid point 35.0275N 97.4552W, h 97 m):
- **Surface:** p 1000.79 hPa, T 23.58, Td 13.56, MSLP 1010.35, PR 0.716 mm/h, TCC 0.33, REFC 23.3.
- **Parcel:** SBCAPE 246, SBCIN −45, MLCAPE 0, LCL 863.2 hPa / 11.3 °C, LFC 713.3, EL 402.8, LI −1.4, DCAPE 770.
- **Trace:** 22 points.
- **Sun:** az 132.33, el 16.91.

nzthermo issues found while building this (#27–#35) and the fixes proposed (#36–#46) are listed in [11](11-external-projects.md).

## Icechunk layout

One [Icechunk](https://icechunk.io) repository (S3 via SeaweedFS, or local), branch `main`, Zarr v3:

```
/{model}                     attrs: name, kind (forecast|reanalysis), global, grid_id, grid_type, ny, nx, stride, bbox
/{model}/grid/lat, lon, hgt  (y, x) float32, chunks ≤ 512×512
/{model}/runs/{YYYYMMDDHH}   attrs: init, fhrs (planned), done (written), levels, derive_stride
    m_{z,t,td,u,v,w}  (fhr, level, y, x)  chunks (1, 1, 256, 256)   map planes
    c_{z,t,td,u,v,w}  (fhr, level, y, x)  chunks (1, L, 48, 48)     columns
    s_{t2m td2m u10 v10 psfc mslp gust prate csnow tcc refc sbcape sbcin mucape mlcape lcl li}
                      (fhr, y, x)         chunks (1, 256, 256)
/obs                         MRMS ring (07)
```

- **Why each pressure field is stored twice.** A map reads one level over the whole domain; a sounding or meteogram reads every level at one point for every hour. With one chunk shape, one of those reads would touch hundreds of MB. Storage roughly doubles, but both reads stay small:
  - a map plane touches about 24 chunks of 256²;
  - a point read touches one 48×48×L chunk per hour.
- **One commit per forecast hour** (`write_step`), with the message `hrrr 2026112712 f003`. Readers (`reader()`, a read-only session cached for 5 s) only ever see whole hours, and `done` lists them.
- **Grid changes.** When `ensure_model` sees a new `grid_id` or stride, it wipes the model group.
- **Global grids.** Grids with `regular_ll` and a longitude span (plus one step) ≥ 359.9° get bbox ±180/±90 and `global: true`. An earlier version stored cell centres, which left a gap at the dateline and poles.
- **Storage settings.** `s3_conditional_writes=false` disables conditional create/update for S3 servers without it. SeaweedFS supports it; the setting stays configurable.

## ERA5

ERA5 is read from ARCO-ERA5 on public GCS (`gs://gcp-public-data-arco-era5/ar/full_37-1h-0p25deg-chunk-1.zarr-v3`, anonymous), opened with `xarray.open_zarr(chunks=None)`.

- **Day as run.** A day is treated as a "run" whose hours are `era5_hours` (0, 6, 12, 18); kind `reanalysis`.
- **Latest day.** `latest_run` picks the last day whose final hour is ≤ `valid_time_stop_era5t` (the store's time axis runs past the data).
- **Layout.** `Layout(ds, stride)`:
  - applies `era5_stride` (2 → 0.5°);
  - reorders the native grid (latitude descending, longitude 0–360) to ascending latitude and longitude ±180 using `argsort` index maps;
  - names the grid `era5-ll-{res}deg-{ny}x{nx}`.
- **Reading a step** (`read_step`): one `isel(time, level)` per variable, run in threads (3 at a time), then converted to the GRIB-path units:
  - **Upper air:**
    - z = geopotential / g;
    - Td from q (`td_from_q`, q ≥ 1e-7, clipped to ≤ T);
    - w = `vertical_velocity` (Pa/s).
  - **Surface:**
    - `total_precipitation` (m in the hour) ×1000 → mm/h;
    - `precipitation_type` ∈ {5, 6} → `csnow`;
    - `total_cloud_cover` is already 0–1.
  - An all-NaN temperature means the time is not available yet (`StepNotAvailable`).
- **Surface height** from `geopotential_at_surface/g` (or `orography`).
- **Derived fields and storage** go through the same `derive()` and `write_step` as GRIB.
- **API resolution.** `/api/map` never resamples a global regular grid finer than native (`res ≥ 360/nx`), because nearest-neighbour upsampling looks blocky. Its default `res` is coarsened so the bbox fits `max_map_cells` (1.5 M); an earlier default overflowed the limit for a global bbox.

Example (fake ERA5, 2.5° test store): catalog name "ERA5 2.5° (ARCO)", bbox ±180/±90, `global` true, run 2026111900. A point at 42N 105W gives h 2495.7 m, 06Z surface p 741.19 hPa, T −10.19 °C, LI 2.5.

## Solar geometry

`solar.py` uses [torch_spa](https://github.com/leaver2000/torch_spa) (the user's PyTorch NOAA solar-position code) when importable, else a NumPy version of the same NOAA equations. `/api/health` reports `solar_engine`.

NumPy path (`_sun_terms`):
- **Time:** Julian century `jc` from the epoch.
- **Sun's position:** mean longitude `l0`, anomaly `m`, eccentricity `e`, equation of centre `c`, apparent longitude (with nutation `Ω`), obliquity `ε`, declination `δ = asin(sin ε·sin λ)`, equation of time `eot` (minutes).
- **Local angles:**
  - true solar time `tst = (frac_day·1440 + eot + 4·lon) mod 1440`;
  - hour angle `ha = tst/4 − 180`;
  - zenith from `sin φ sin δ + cos φ cos δ cos ha`;
  - elevation `90 − zen + refraction(el)`, using the NOAA piecewise refraction for > 85, > 5, > −0.575 and below;
  - azimuth from north, clockwise.
- **Subsolar point:** `(δ, −(frac_day·1440 + eot − 720)/4)`.

torch_spa path:
- `solar_position(datetime64[ns] array, lat tensor, lon tensor)` evaluates the whole grid in one vectorised call (meshgrid `ij`).
- Times must be `datetime64[ns]`: torch_time treats any datetime64 as nanoseconds, so microsecond pandas timestamps collapsed to 1970 (a fixed bug).

Examples:

| Case | NumPy | torch_spa | NOAA calculator |
|---|---|---|---|
| 40N 105W, 2010‑06‑21 00:06Z | az 280.365, el 25.164 | az 280.365, el 25.164 | — |
| 40N 105W, 2010‑06‑21 18:06Z | az 140.422, el 69.687 | az 140.423, el 69.687 | az 140.422, el 69.687 |
| `/api/solar` grid at res 10 (fake run valid time) | | subsolar −21.523, −2.926; el range ±86.03 | |

The browser has its own `sunPos()` (NOAA approximation) for synthetic mode and as a fallback ([05](05-3d-scene.md), [06](06-globe.md#day-and-night)).
