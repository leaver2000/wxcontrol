# 07 · Observations: MRMS and ProbSevere

Sources: `server/wxserver/mrms.py` (ingest and storage), `server/wxserver/api.py` (`/api/obs/*`, `/api/probsevere*`), `client/src/obs.js` (layers, overlay, card and synthetic observations). Back to [CONTEXT](../CONTEXT.md).

Observations are not a model. They have their own grid and their own times, and are matched to the model's valid time with a tolerance.

## Products

| Key | MRMS product | Units | Thinning | Client layer |
|---|---|---|---|---|
| refl | `MergedReflectivityQCComposite_00.50` | dBZ | block max | `mrms` Radar (MRMS), band OR |
| prate | `PrecipRate_00.00` | mm/h | block mean | (stored; not yet a layer) |
| mesh | `MESH_00.50` | mm | block max | `mesh` Hail size, band OM |
| rot | `RotationTrack60min_00.50` | 1/s (client ×1000) | block max | `rot` Rotation track, band OZ |

ProbSevere v3 GeoJSON supplies storm objects with probabilities of any severe weather, hail, wind and tornado, plus predictors.

## Ingest (`ingest_window`)

Runs inside the ingest loop when `mrms` is in `WX_MODELS`.

1. **Marks.** `marks(end)` gives multiples of `mrms_every_min` (10) covering `mrms_retain_hours` (6 h), where `end = now − latency (4 min)`. Example: `marks(13:07Z, every 10 min, retain 1 h)` → 12:10, 12:20 … 13:00.
2. **Skip.** Marks already stored (slot `times`) are skipped.
3. **Find files by listing, not guessing.** MRMS stamps files with the second the mosaic finished (e.g. `…_20261127-131038.grib2.gz`). `Catalog.nearest(kind, mark, ±5 min)`:
   - lists `CONUS/{product}/{YYYYMMDD}/` (and the neighbouring day near midnight) with S3 `ListObjectsV2`;
   - parses stamps with `(\d{8})[-_](\d{6})` (`stamp_of`);
   - picks the closest file within tolerance.

   ProbSevere tries `ProbSevere/{date}/`, then `ProbSevere/PROBSEVERE/{date}/`; the first that has files wins.
4. **Decode** (`decode_grib`):
   - gunzip if needed, then one ecCodes message;
   - read `Ni/Nj`, first point, increments and scan direction;
   - bitmap-missing → −999;
   - longitude normalised to ±180;
   - flipped to ascending latitude (MRMS scans north to south).
5. **Clean**: −999 (no coverage) → NaN; −99 (covered, no echo) → −30 dBZ for reflectivity, 0 for the others.
6. **Thin** by `mrms_stride` (2: 0.01° → 0.02°) with a NaN-aware block max (mean for precipitation rate). The new origin shifts by `(stride−1)/2` cells. Examples:
   - a 4×4 block max → `[[12.5, 61], [8, 55]]`, new grid `lat0 20.005, dlat 0.02`;
   - precipitation-rate mean → `[[4, 0.5], [0.5, 4.5]]`.
7. **Compact ProbSevere** (`compact_probsevere`):
   - **Per feature:** `id`, polygon rounded to 0.001°, `ps/hail/wind/tor`, and motion as `u = MOTION_EAST`, `v = −MOTION_SOUTH` (m/s).
   - **Predictors kept:** MESH → `mesh_in`, COMPREF, VIL, MLCAPE, MUCAPE, MLCIN, EBSHEAR, SRH01KM → `srh01`, MAXLLAZ, P98LLAZ, P98MLAZ, FLASH_RATE, MaxFED, EchoTop_50, PWAT, MLAT/MLON, SIZE.
   - **Product lines:** non-empty `models.probsevere.LINE*` strings.
   - **Older files** keep the probabilities under `models.*.PROB`.

   Examples: `MOTION_SOUTH −4.1` → `v 4.1`; an empty `LINE02` is dropped.
8. **Write one commit per mark**: all grids plus the ProbSevere JSON.

### Ring storage (`/obs` in the Icechunk repo)

```
attrs  grid {lat0 dlat ny lon0 dlon nx}, every_min, slots, products
times  (slots,)          int64 epoch seconds per slot (0 = empty)
nps    (slots,)          int32 ProbSevere object count (−1 = no file)
ps     (slots,)          str   compact ProbSevere JSON
{key}  (slots, ny, nx)   float32, chunks (1, 512, 512)
slot(t) = floor(epoch_minutes / every_min) mod slots      (6 h / 10 min = 36 slots)
```

Example: 13:10Z with 36 slots → slot 7. A changed grid, interval or product list recreates the group. Writing a slot overwrites all its products (missing ones with NaN), so an old time never mixes with a new one.

## API side

- **Catalog.** `/api/catalog` includes an `obs` block: `times` (ISO, sorted), per-time `probsevere` counts, the grid, and `res`. Example: 18 times from 12:10 to 15:00, `res 0.2`.
- **`/api/obs/map`** `?time=…&products=refl,mesh&res=…&lon0=…&lat0=…&lon1=…&lat1=…&tol=20`:
  - picks the nearest stored slot within `tol` minutes;
  - coarsens to `res` with the same block aggregation;
  - returns the [wire format](09-api-reference.md).

  Example (fake data, 13:10Z, res 1): 70×35 grid, refl max 63.1 dBZ, 5 % NaN (no coverage), 94 % no-echo; MESH max 52.3 mm.
- **`/api/obs/point`** `?lat&lon&radius_km=5`: the maximum within the radius for every stored time. Example at 35.3N 99.0W, r 10 km: refl −30, 9.27, 24.83, 40.14 … as a storm approaches.
- **`/api/probsevere`** `?time=…`: the stored compact JSON plus `valid` and `file`. Example: file `MRMS_PROBSEVERE_20261127_131046.json`, object 1001: PS 99, hail 90, wind 51, tor 60, motion u 15 v 5 m/s, MESH 2.37 in, COMPREF 65.1, MLCAPE 2150, MUCAPE 2900, EBSHEAR 45, SRH01 180, MAXLLAZ 0.012, 13-point polygon.
- **`/api/probsevere/track`** `?id=1001`: the object at every stored time, in order. Example: 12:10 PS 70 / hail 54 / wind 33 / tor 24 → 12:40 PS 85 …

`time` values must be URL-encoded. A raw `+00:00` becomes a space, so clients send `…Z`.

## Client

- **Matching.** `obsSampleTime(t)` picks the stored time nearest the model valid time within `OBS_TOL = 20` min. Grids and ProbSevere are cached per key; a fetch redraws the map and the globe texture when it lands.
- **Layers.** Observed layers (`LAYERS[k].obs`) draw from `obsGrid(t)`. The layer buttons hide when there is no feed.
- **ProbSevere overlay** (`drawProbSevere`, map and globe):
  - polygon outline coloured by PS: ≥ 70 magenta, ≥ 50 red, ≥ 30 orange, ≥ 10 yellow, else grey-blue;
  - a 30-minute motion arrow from the centre (`u·1800 s`, `v·1800 s`);
  - a label of PS, or `PS%  Hhail Wwind Ttor` when zoomed in;
  - a white halo when selected.
- **Hit test.** Even-odd point-in-polygon. Among overlapping objects, the highest PS wins.
- **Card** (`psCardUpdate`):
  - probability bars (Any, Hail, Wind, Tornado);
  - facts: MESH in, max reflectivity, 0–2 km AzShear ×10⁻³, MLCAPE, effective shear kt, 0–1 km SRH, flash rate, motion `ddd° kt`, centre;
  - product lines in `<details>`;
  - an SVG sparkline history with a marker at the current time.

  The card follows `S.t`. Escape closes it.
- **Status chip** (`obsStatus`), examples:
  - "MRMS 13:10Z (−2 min) · ProbSevere: 7 objects"
  - "No MRMS within 20 min of this time"
  - "No observation feed on this server"

## Synthetic observations (no server)

So that the synthetic model has something to show, `obs.js` makes radar and storm objects for the first 24 h (`SYN_OBS_HOURS`), within `MRMS_BOX` 130–60W, 20–55N:

- **Seeds.** A lattice every `SYN_CELL = 1.6°`, jittered by hashes and drifting `SYN_MOTION = (0.26, 0.07)` °/h east/north.
  - **Lifecycle:** each seed has one life per 18 h cycle, starting at a hashed offset and lasting 3–9 h.
  - **Survival:** seeds survive when `hash ≥ 0.35` and the model rains there (> 0.25 mm/h).
  - **Cells:** reflectivity `(38+26h)·min(1, 0.55+rain/4)·(0.75+0.25·sin(π·age/life))`; radius 0.22–0.44°; rotation when h > 0.86.
- **Grid.** 0.1°, 700×350 (`lon0 −129.95, lat0 20.05`).
  - **Stratiform echo:** `10·log10(300·(pr·n)^1.4)` (Marshall-Palmer Z–R) from the model rain, displaced 0.35° W and 0.15° S as a phase error and modulated by drifting fBm noise.
  - **Cells:** elliptical cores, `dbz − 12·d²`; MESH `(v−50)·4` mm above 50 dBZ; rotation as a Gaussian.
- **Objects.** Cells ≥ 40 dBZ become objects with a 14-point hashed polygon. Motion is 0.8 × the 700 hPa wind.
  - `ps = clamp(4 + 4.2(dbz−44) + 1.2·mesh, 1, 99)`
  - `hail = clamp(3.4(mesh−8))`
  - `wind = clamp(3(dbz−47) + 0.8|V700|)`
  - `tor = clamp(5200·rot − 6, 0, 90)`
- **Tracks.** Rebuilt by regenerating ±6 h and matching IDs.

Example at t=9 (21:00Z): max 48.3 dBZ, 10 objects, the strongest `S433528-0` with PS 23, wind 11, compref 48.4; chip "Synthetic MRMS 21:00Z · ProbSevere: 10 objects". At t=30: "No observations yet for this time (synthetic: first 24 h only)".

## Unverified

These were built against fakes (`server/tests/fakemrms.py`), not the live bucket:

- **Bucket prefixes** `CONUS/{product}/{date}/` and `ProbSevere/{date}/` (with the `ProbSevere/PROBSEVERE/` fallback) were inferred from documentation. Listing makes exact filenames unnecessary, but a wrong prefix means no files. Check with `aws s3 ls --no-sign-request s3://noaa-mrms-pds/CONUS/`.
- **`MOTION_SOUTH`** is assumed southward-positive, so `v = −MOTION_SOUTH`. If arrows point the wrong way, flip the sign in `compact_probsevere`.
- **PNG packing.** MRMS GRIB2 uses PNG packing; ecCodes must be built with PNG support. The image uses the PyPI `eccodes` + `eccodeslib` binary wheels; their PNG support has not been tested against a real MRMS file.
- **Product names and levels** (`_00.50`, `_00.00`) and the −999/−99 conventions follow MRMS documentation.
- **ProbSevere field names**: v3 property names (`ProbSevere`, `ProbHail`, `MESH`, `MAXLLAZ`, …) as documented; the fallback to `models.*.PROB` covers older files.
