# 06 · Globe

Source: `client/src/globe.js` (208 lines, inlined at build). Back to [CONTEXT](../CONTEXT.md).

The globe is a Three.js Earth that shows the same field and products as the map and is also a controller for all four state axes:

| Gesture | Axis |
|---|---|
| click the surface (drag rotates, wheel/pinch zooms, double-click flies in) | Y X |
| drag the handle on the level stalk | Z |
| drag the knob around the time bezel | T |
| keys: arrows rotate · `+`/`−` zoom · PgUp/PgDn level · `[`/`]` time (Shift ×6) · Enter picks the centre · Home flies to the point | all |

## Coordinates and constants

```js
llv(lat,lon,r) = (r·cosφ·sinλ, r·sinφ, r·cosφ·cosλ)      // y up, lon 0 facing +z
RE = 6371000, EXAG = 120                               // level stalk exaggeration
altR(z) = 1 + z/RE·EXAG                                // radius for height z (m)
zstd(p): standard-atmosphere height — p > 226.32: 44330.8·(1 − (p/1013.25)^0.190263)
                                     else 11000 + (Rd·216.65/g)·ln(226.32/p)
TW×TH = 2048×1024 equirectangular texture; fov 32°; camera distance clamp 1.12–8 radii
```

Examples: 500 hPa → `zstd` 5574 m → `altR` = 1.105 (the handle stands about a tenth of a radius above the surface); 100 hPa → 16 180 m → 1.305.

Camera framing:
- `fitDist(share=0.74)` gives the distance at which the globe's disc fills 74 % of the smaller viewport side, leaving room for the bezel: `x = share·min(W,H)/H·tan(fov/2)`, `dist = 1/sin(atan x)`.
- The CONUS domain opens at `max(1.6, 0.78·fitDist)`; the global domain or a narrow window opens at `fitDist()`.
- `VIEW_OFF = 9`: the camera centre sits 9° south of the point (scaled by `dist−1`), so the stalk stands up in perspective.
- Disc radius on screen: `discR = tan(asin(1/dist))/tan(fov/2)·H/2`.

## Surface shader

One `SphereGeometry(1,192,96)` with a `ShaderMaterial`. It samples three textures by `uv = ((λ+π)/2π, (φ+π/2)/π)`, computed from the fragment position so there is no seam:

1. **Land mask** (361×181, 1°): ocean `(.035,.07,.115)`, land `(.16,.18,.16)`, `smoothstep(.35,.65)`.
2. **Field canvas** (2048×1024) with `colorSpace = NoColorSpace`, so raw sRGB bytes pass through. Using `SRGBColorSpace` with a ShaderMaterial darkened everything (fixed bug). It is mixed by alpha over the base.
3. **Sun elevation** (360×180 bytes, `el = byte/255·180 − 90`):
   - `day = smoothstep(−7, 1, el)`; night colour ×0.6, with a blue tint;
   - an orange terminator glow where |el| < 7°;
   - limb darkening `0.82 + 0.18·(N·V)`.

Extras:
- an additive back-side halo sphere (r 1.045, rim `(1−|N·V|)^3`);
- 1800 background stars;
- coast, borders and states as line segments at r 1.0012 (segments crossing > 90° of longitude are dropped);
- a 30° graticule;
- the CONUS domain outline drawn as a line loop.

## Texture painting (`paintTexture`)

- **Shared projection.** It reuses the map's `rasterField`, `rasterFills` and `drawProducts` with the equirectangular projection `EQP = {proj:(lo,la)→[(lo+180)/360·TW, (90−la)/180·TH]}`. Anything added to the map's products appears on the globe without extra code.
- **Area painted.** Only the pixel window the grid covers is painted (CONUS is a small patch). Observed layers paint over the observation grid's own footprint. ProbSevere polygons are drawn when observations are on.
- **Repaint key.** `layer | overlays | z | t | source | obs flags | selected object`. Unchanged keys skip the repaint.
- **Global grids** wrap in longitude. Contour segments that jump more than half the texture width are dropped, so no line is drawn across the dateline. The synthetic global model uses whole zonal wavenumbers, so the field itself is continuous at ±180° (that seam was another fixed bug).

## Day and night

`updateSun()` runs once per valid time and source:
- **Server mode:** `GET /api/solar?valid=…&res=1&bands=el` returns a base64 float32 1° grid from torch_spa or NumPy ([08](08-backend-ingest-and-storage.md#solar-geometry)). The caption reads, e.g., "Day and night: torch_spa on the server · subsolar 21.52S 2.93W".
- **Synthetic mode, or when the server fails:** `sunGridLocal` uses the NOAA equations from `sunPos()` in the browser.

## Level stalk

`updateMarker()` builds the stalk:
- a line along the surface normal `n` from radius 1 to `altR(zstd(top level)·1.04)`;
- tick points at every model level;
- a handle sphere and a facing ring at the selected level (radius 1.003 for the surface).

Dragging the handle uses the closest approach between the pointer ray and the stalk line:

```
stalk P(s) = n + s·n,  ray Q(u) = o + u·d
w0 = n − o,  b = n·d,  dn = n·w0,  e = d·w0
s  = (b·e − dn)/(1 − b²)            // height above the surface in globe radii
alt = s·RE/EXAG  → nearest level by |zstd(p) − alt|;  below ½·zstd(1000) → surface
```

(An earlier sign error in this formula made the handle move opposite to the pointer.)

## Time bezel

The time bezel is an SVG ring around the disc:
- **Geometry:** radius `min(discR+30, min(W,H)/2 − 26)`; the arc runs from −150° to +150° clockwise from 12 o'clock, so the gap at the bottom separates the start from the end.
- **Hour mapping:** hour t sits at angle `−150 + 300·t/(NT−1)`.
- **Ticks and labels:** a tick every 1/3/6 h depending on NT; 00Z ticks are long and labelled `Fri 28`; the ends are labelled `F000` and the last hour.
- **Dragging:** pointer angle `atan2(px−cx, −(py−cy))` is clamped to the arc and rounded to an hour.
- **Accessibility:** ARIA `valuenow`, `valuemax` and `valuetext`.

Example: with NT = 49 (48 h), F024 is at angle 0 (12 o'clock), F000 at −150° (about 7 o'clock) and F048 at +150° (about 5 o'clock).

## Motion and render loop

- **Rotation:** dragging changes `clon` by `dx·degPerPx/cos(clat)` and `clat` by `dy·degPerPx`, clamped to ±85°. `degPerPx = 2·tan(fov/2)·(dist−1)/H` in degrees ×0.9. On release the velocity carries on as inertia, decaying by `0.04^dt`.
- **flyTo:** an ease-in-out over 700 ms in lat, lon (shortest way round) and distance.
- **Reduced motion:** with `prefers-reduced-motion`, flights jump and there is no inertia.
- **Render loop:** a single `requestAnimationFrame` chain started by `kickGlobe()` (multiple chains were a fixed bug). It renders only when visible, the tab is shown, and something is dirty: fly, inertia, a texture key change, or a state change.
- **Hover readout:** the value under the pointer from `grid(S.z,S.t)` (lat, lon, value, wind).
- **Picking:** a click outside the model domain flashes "That point is outside the model domain".
