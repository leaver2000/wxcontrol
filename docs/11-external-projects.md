# 11 · External projects

Three of the user's own repositories are part of the platform, plus some third-party libraries whose versions matter. Back to [CONTEXT](../CONTEXT.md).

## nzthermo — `leaver2000/nzthermo`

An (N, Z) vectorised thermodynamics library: C++20 kernels exposed through Cython ufuncs, parallelised with OpenMP, with a MetPy-like API. The server uses:
- `surface_based_cape_cin`, `most_unstable_cape_cin`, `mixed_layer_cape_cin`;
- `lcl`, `parcel_profile`, `parcel_profile_with_lcl`;
- `lfc(which="bottom")`, `el(which="top")`;
- `downdraft_cape`.

See [08](08-backend-ingest-and-storage.md#thermodynamics-with-nzthermo).

**Pinned commit:** `3435f97683ec826ea1ee625cfc95c98ac38a8381`.

**Build:** Cython 3.0.11, `numpy>=2`, `setuptools_scm`, `pip wheel --no-build-isolation`; `libgomp1` at runtime.

**How the platform calls it:**
- inputs are in Pa and K;
- each row starts at the surface;
- rows are grouped by the number of above-ground levels, so no NaN reaches nzthermo (NaN padding gave 0 MU/ML CAPE).

Issues and pull requests opened while building this (all open as checked on 30 Nov 2026):

| # | Kind | Title |
|---|---|---|
| 27 | issue | CAPE is 0 when the parcel is still buoyant at the top of the profile (no EL) |
| 28 | issue | cape_cin: parcel virtual temperature uses environmental T/Td for the mixing ratio (CAPE ~5% low) |
| 29 | issue | where= masking moves existing NaNs to the bottom of the profile (broadcast_and_nanmask) |
| 30 | issue | functional.sort_nz truncates profiles to one level when nothing is masked |
| 31 | issue | parcel_profile_with_lcl returns non-monotonic pressure when the LCL is above the profile top |
| 32 | issue | mixed_layer_cape_cin ignores depth (and bottom) when building the mixed parcel |
| 33 | issue | CI workflow references a missing requirements.dev.txt and has never run |
| 34 | issue | Nested prange inside per-profile kernels adds per-profile OpenMP overhead |
| 35 | issue | Small correctness and hygiene fixes (calm wind direction, fixed_point, headers, exports) |
| 36 | PR | mixed_layer_cape_cin: forward depth and bottom to mixed_parcel (#32) |
| 37 | PR | functional.sort_nz: no truncation without masks, broadcast pressure, NaN ordering (#30) |
| 38 | PR | Mask existing NaNs in broadcast_and_nanmask so they stay at the top of the profile (#29) |
| 39 | PR | cape_cin: integrate to the profile top when there is no EL (#27) |
| 40 | PR | parcel_profile(_with_lcl): dry ascent when the LCL is above the profile top (#31) |
| 41 | PR | Use range instead of nested prange in per-profile kernels (#34) |
| 42 | PR | Small fixes: calm wind direction, fixed_point, headers, el_lfc export (#35) |
| 43 | PR | cape_cin: parcel virtual temperature from the parcel's own moisture (#28) |
| 44 | PR | Build with current Cython; stop patching numpy at import; bool ufuncs honour out/where (#26) |
| 45 | PR | CI: requirements.dev.txt, Python/NumPy matrix, coverage and pytest 9 fixes; require Python 3.11 (#33) |
| 46 | PR | Small correctness and hygiene fixes (… el_lfc export, DCAPE descent); overlaps #42 |
| 47 | issue | Nightly upstream check: build and test against the latest Cython, NumPy and Python |
| 48 | PR | Nightly upstream check with automatic issue reporting (#47) |

A weekly report-only scheduled task reviews the state of these; it reports and changes nothing.

**Rebuild guidance:** keep the pinned commit until the fixes merge. After upgrading, rerun `pytest` and compare the F003 sounding in [08](08-backend-ingest-and-storage.md#thermodynamics-with-nzthermo) (SBCAPE 246, LCL 863.2, LFC 713.3, EL 402.8). The virtual-temperature PR (#43) will raise CAPE by roughly 5 %, as its issue (#28) describes.

## torch_spa and torch_time — `leaver2000/torch_spa`, `leaver2000/torch_time`

torch_spa is the NOAA solar-position algorithm in PyTorch; torch_time handles its datetime conversion. `solar_position(times, lat, lon)` evaluates a grid in one vectorised call. The server uses it for `/api/solar` (globe day/night) and for the sun in `/api/point` (3D scene), and falls back to NumPy when torch is absent ([08](08-backend-ingest-and-storage.md#solar-geometry)).

Pinned commits: torch_time `32fbd5f96dd4f7b68caab4618a5d1cbf8a5c46d2`, torch_spa `fb9da6bfa351fc739ebd0116f067547f2d25211b`.

`server/scripts/build_torch_spa.sh OUTDIR` works around packaging bugs at those commits:

1. **Missing requirements files.** torch_spa's `pyproject.toml` reads its dependencies from a `requirements.txt` that is not in the repo (likewise `tests/` and `docs/` requirement files). The script creates empty files.
2. **Flat layout.** setuptools refuses torch_spa's flat layout because `assets/` looks like a second package. The script appends `[tool.setuptools] packages = ["torch_spa"]` (and the same for torch_time).
3. **Exact pins.** torch_time pins `torch==2.6.0` and `numpy==2.2.4` exactly, which would downgrade NumPy. The script builds with `--no-deps`; torch comes separately as the CPU wheel.
4. **No version.** There is no version tag, so the script sets `SETUPTOOLS_SCM_PRETEND_VERSION=0.0.0`.

Runtime gotchas:
- **Time units.** torch_time reads any `datetime64` array as nanoseconds. Pass `datetime64[ns]`; microsecond pandas-3 timestamps collapse to 1970.
- **Import path.** Import from the installed wheel, not a source checkout on `sys.path`; the unpatched source tree imports differently.

Check: at 40N 105W, 2010‑06‑21 18:06Z, torch_spa gives el 69.687°, az 140.423° (NumPy 140.422, NOAA calculator 140.422).

## CIGI 3.3 (image generator ICD)

The 3D scene's weather state is laid out like CIGI 3.3 Weather Control (§4.1.12) so it can drive an image generator:
- layer IDs 0–7 (ground fog, three cloud layers, rain, snow, sleet, hail);
- cloud type enumeration 0–10;
- coverage, base, thickness, transition band, visibility, wind and aerosol fields.

This ties in with the user's work on adopting CIGI environmental regions and weather control in an image generator. The enumerations are as read from the ICD; check them against the target IG ([05](05-3d-scene.md#cigi-style-json-cigijson)).

## Third-party versions that matter

| Package | Version | Why it matters |
|---|---|---|
| Three.js | 0.187.0 | dynamic import of `three.module.js` (+ `three.core.js`); `NoColorSpace` on the globe's canvas texture |
| Cython | 3.0.11 | nzthermo `bint` ufuncs |
| icechunk | ≥ 2.0 | `Repository.open_or_create`, sessions, `expire_snapshots` + `garbage_collect` |
| zarr | ≥ 3.0 | v3 arrays, `oindex` |
| eccodes / eccodeslib | ≥ 2.38 | GRIB2 decode incl. Lambert; PNG packing for MRMS (untested against real files) |
| SeaweedFS | `latest` (pin with `SEAWEEDFS_TAG`) | S3 with conditional writes |
| world-atlas / us-atlas | 2.x / 3.x | 50m and 110m basemaps, US states 10m |
