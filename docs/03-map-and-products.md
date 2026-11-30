# 03 · Map rendering and standard level products

Source: `client/src/index.template.html` sections "palettes", "MAP", "standard level products". Back to [CONTEXT](../CONTEXT.md).

## Projection and view

Web Mercator in degrees: `mY(lat) = ln(tan(π/4 + lat/2))` (in degrees), inverse `imY`. View `{clon, cy, k}` (centre lon, centre Mercator y, px per degree):

```
proj(lon,lat)   = [MW/2 + (lon − clon)·k,  MH/2 − (mY(lat) − cy)·k]
unproj(x,y)     = [clon + (x − MW/2)/k,  imY(cy − (y − MH/2)/k)]
fitView         k = max(MW/(0.82·Δlon), MH/(0.85·ΔmY))·0.98, centred on the domain
clampView       k ∈ [0.9·max(MW/Δlon, MH/ΔmY), 240]; centre kept inside the domain
Mercator limits latitude to ±82° (global domains)
zoomAt(f,mx,my) keeps the lon/lat under the cursor fixed
```

## Base field rasteriser

`rasterField(G, ctx, w, h, lonOf(i), latOf(j), bgA)` is shared by the map (Mercator, 1/3 resolution, upscaled with smoothing) and the globe (equirectangular texture). Per output pixel:

1. Fractional grid index `fx=(lon−lon0)/dlon, fy=(lat−lat0)/dlat`; wraps for global grids; outside → background `rgb(11,15,20)` with alpha `bgA` (255 map, 0 globe).
2. Bilinear interpolation of the layer band. NaN → background, except `nanLow` layers (model radar), where NaN with valid wind means "below threshold" → lowest colour.
3. Colour from a 256-entry LUT built once per layer by piecewise-linear interpolation of its stops over `[lo, hi]`. Precipitation uses `SNOWLUT` (to violet) where the snow flag is set.
4. Below-ground darkening: interpolated `BG` mask `m = 1 − 0.58·bg`.
5. When shaded products are on (`isotach`, or `vadv`/`omega` aloft), the base field is muted: each channel is mixed 65 % toward luminance (0.3R+0.59G+0.11B) and scaled by 0.5 (blue 0.55).

Layers (`LAYERS`, `f` = band):

| Key | Name | Band | Unit | Stops (value → colour) range |
|---|---|---|---|---|
| wind | Wind | S | kt (m/s stored) | 0–100 m/s, 17 stops |
| temp | Temperature | T | °C | −70 … 47 |
| rh | Humidity | RH | % | 0 … 100 |
| clouds | Clouds | CF | fraction | 0 … 1 |
| precip | Rain, snow | PR | mm/h | 0 … 12 (snow LUT where SN) |
| cape | CAPE (server) | CAPE | J/kg | 0 … 4500 |
| refc | Radar (model, server) | REFC | dBZ | 0 … 65, `nanLow` |
| mrms | Radar (MRMS) | OR | dBZ | same as refc (obs grid) |
| mesh | Hail size (MESH) | OM | mm | 0 … 75 (ticks 13/25/38/50 mm = 0.5/1/1.5/2 in) |
| rot | Rotation track | OZ | 10⁻³ s⁻¹ | 0 … 16 |

Observed layers draw from `obsGrid(t)` instead of the model grid (`fieldGridFor`), see [07](07-observations-mrms-probsevere.md).

## Contouring: marching squares

`contour(F, nx, ny, level, X, Y, out)` visits each cell `(i,j)`; skips cells with any NaN corner; builds a 4-bit case from corners `a(i,j) b(i+1,j) c(i+1,j+1) d(i,j+1)` above the level; for each edge whose ends straddle the level, linearly interpolates the crossing; emits 2 points (one segment) or 4 (saddle: two segments). Segments are produced in grid index space and cached per grid and level (`G._c[key@level]`), so pan/zoom only re-projects. Segments whose ends jump more than half the target width are dropped (dateline on global textures).

Labels: one candidate every `max(46, nx/3)` segments (an even stride, since the list holds endpoint pairs), kept inside the map (x > 30, y > 30, x < W−90, y < H−30), placed by priority (heights 0, isotherms 1, ω 2, isotachs 3) with 48×18 px collision avoidance, drawn with a dark halo.

## Standard products by level

"Standard" (default) picks overlays from the selected level like the usual analysis charts; toggling any overlay switches to a custom set.

```js
stdProducts(p):  surface      → heights(isobars), isotherms
                 p ≥ 800      → heights, isotherms, isotachs (LLJ mode)
                 600 ≤ p < 800 → heights, isotherms, vertical velocity
                 400 ≤ p < 600 → heights, vorticity advection
                 p < 400      → heights, isotachs (jet mode)
```

Captured from the running code: `sfc: hgt,temp · 925: hgt,temp,isotach · 850: hgt,temp,isotach · 700: hgt,temp,omega · 500: hgt,vadv · 300 and 250: hgt,isotach`.

Derived fields are computed once per grid and cached (`dField(G,'kt'|'omega'|'vadv')`), with smoothing passes scaled to grid spacing (`fine = dlon < 0.3°`, i.e. 3 km model output gets more smoothing than the 0.5° synthetic grid).

NaN-aware smoothing `smoothF`: 3×3 kernel with weights 4 (centre), 2 (edges), 1 (corners); NaN neighbours excluded and NaN centres kept NaN.

### Heights and isobars

Interval: 4 hPa at the surface; 30 m at ≥ 700 hPa; 60 m at 400–699; 120 m above. Labels in dam aloft (`round(z/10)`), hPa at the surface. White 1.2 px.

Example (synthetic F000, 500 hPa): heights 5183–5897 m → contours 5220 … 5880 every 60 m; the 5580 m contour alone is 198 segments; labels read `558`. Surface MSLP 1003.6–1020.4 hPa → isobars 1004 … 1020 every 4 hPa.

### Isotherms

Every 5 °C; 0 °C solid blue 2.2 px; below zero dashed light blue; above zero dashed salmon. Labels `−25°`. Example: 500 hPa F000 spans −41.4 to −7.1 °C → isotherms −40 … −10.

### Isotachs, jets and low-level jets

`jetMode(p)`: `llj` at the surface and p ≥ 800, `jet` for p ≤ 400, `mid` otherwise.

| Mode | Shaded thresholds (kt) | Contours | Core label |
|---|---|---|---|
| llj | 30 / 40 / 50 / 60 / 70 (yellow → violet) | from 30 every 10 | `LLJ nn` where ≥ 40 |
| jet | 70 / 90 / 110 / 130 / 150 (light blue → white) | from 50 every 20 | `J nn` where ≥ 70 |
| mid | 50 / 70 / 90 | from 30 every 20 | `J nn` where ≥ 50 |

Speed field: `S·KT`, smoothed 2 passes on fine grids. **Jet-core labels** (`jetMaxima`): split the grid into blocks of ~5° (`max(3, round(5/dlon))` cells); keep each block's maximum above the label threshold; label it only if no neighbouring block (8-connected) has a higher maximum. This yields one label per streak.

Examples (synthetic, F000 unless noted):
- 300 hPa: max 132.2 kt at 36N 124W (shaded ≥ 130 band, label `J 132`); 76.8 kt over KOFF (70–90 band).
- 250 hPa: max 139.1 kt at 36N 124.5W.
- 850 hPa: max 29.1 kt at F000 (below the 30 kt shading, nothing drawn). By F030 the southerly jet reaches 41.9 kt at 36N 97.5W → 40–50 kt shading, contours 30 and 40, label `LLJ 42`.

### Vertical velocity

`dField('omega') = ω·10` (Pa/s → μb/s), smoothed 6 passes on fine grids (1 on the synthetic grid). Contours: rising −20, −10, −5, −2 μb/s solid yellow 1.5 px; sinking 2, 5, 10 dashed light blue. Drawn for levels above the surface only. Mutes the base field.

Example (synthetic 700 hPa F000): −9.64 (strongest ascent) to +1.99 μb/s; −1.21 μb/s at KOFF (inside no contour; the −2 contour lies just ahead of the trough). Hover readout shows `ω −1.2 μb/s`.

### Absolute vorticity advection (PVA/NVA)

```
u,v smoothed (5 passes on fine grids, 1 on the synthetic grid)
ζ+f at interior points (centred differences on the sphere, Re = 6.371e6 m):
   η = ∂v/∂x − ∂u/∂y + u·tan(φ)/Re + 2Ω sin φ,  ∂x = 2·Re·cos φ·Δλ, ∂y = 2·Re·Δφ
advection = −(u ∂η/∂x + v ∂η/∂y) × 1e9           (positive = PVA)
then smoothed again (passes/2, at least 1)
```

Shaded by magnitude at ±2 / 5 / 10 / 20 ×10⁻⁹ s⁻² (red PVA, blue NVA, increasing opacity). Hover readout `PVA 3.1×10⁻⁹ s⁻²`.

Example (synthetic 500 hPa F000): range −5.22 to +9.77 ×10⁻⁹ s⁻²; strongest PVA 41.5N 107.5W (ahead of the trough over the Rockies, in the 5–10 band); +0.15 over KOFF (below the first threshold, unshaded).

## Map chrome

- Basemap lines: CONUS domains use the 50m set (coast, borders, US states); domains wider than 150° use the world 110m set. Dashed domain frame.
- Level ladder (left): every model level, major levels emphasised; highlights `S.z`.
- Legend: colour bar, ticks, and a products block listing what is drawn and the thresholds.
- Hover bubble at the pin: value, direction/speed, RH, height or MSLP, ω/PVA when shown.
- Stations: dots, labels when `k > 9`; clicks within 8 px snap to a station.
- ⧉ pop-out button (bottom right), observation stamp chip (bottom centre), ProbSevere card (top left).
