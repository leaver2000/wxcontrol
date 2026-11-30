# 05 · 3D scene (Three.js) and the weather state

Source: `client/src/scene3d.js` (233 lines, inlined at build). Three.js 0.187 is loaded by dynamic `import()` from, in order: `<meta name="wx-three">`, `./vendor/three.module.js`, then the jsDelivr CDN. Back to [CONTEXT](../CONTEXT.md).

The scene is a first-person view from the selected point and height. Everything in it comes from one function, `wxState(col)`, which turns a model column into an image-generator-style weather state. The same state feeds the METAR string, the flight category and CIGI-like JSON.

## `wxState(col)` algorithm

Input: a column (surface + levels) and the parcel (server nzthermo when available, else the browser parcel). Heights are metres AGL unless noted.

1. **Profile** `L`: surface + above-ground levels. Vertical velocity from ω: `w = −ω·Rd·T/(p·g)`.
2. **Stratiform layers from RH.** Cloud fraction per level: `cloudF(rh) = clamp((rh−72)/26, 0, 1)^1.3`.
   - Consecutive levels with `cf ≥ 0.3` form a layer.
   - The base is the midpoint to the level below (the lowest layer gets half its height); the top is the midpoint to the first dry level.
   - Bases below the lifted condensation height `125·(T−Td)` m are raised to it.
   - Layers less than 300 m apart are merged.
3. **Type rules** (from base height, thickness, cf, precipitation rate `pr` in mm/h):
   - base < 2000: Ns if thick > 1500 and pr > 0.3; St if cf ≥ 0.85 and thick < 800; else Sc.
   - base < 6000 and T_base > −25: Ns if thick > 2500 and pr > 0.3; As if cf ≥ 0.7; else Ac.
   - higher: Cs if cf ≥ 0.7; Ci if cf < 0.35; else Cc.
4. **Convective cloud.** `cape = max(parcel CAPE, server MUCAPE)`. If `cape ≥ 100` and there is an LFC:
   - **Shape and type:** base = LCL height; top = EL height (or LCL + 2000). It is Cb when `cape ≥ 500`, depth ≥ 3000 and (`pr > 0.5` or `cape > 1500`); otherwise Cu, flagged TCU when depth ≥ 3000.
   - **Coverage:** Cb 0.4 (0.6 if pr > 1); Cu `clamp(0.15 + cape/3000, 0.15, 0.45)`.
   - **Updraft and severity:** updraft `min(40, ½√(2·CAPE))`. Severity for Cb is 3, 4 when CAPE > 2500, and 5 when CAPE > 4000.
   - **Embedding:** thin low layers that overlap the convective cloud are removed.
5. **Keep three layers**: the three largest by `cf × thickness`, then sorted by base.
6. **Precipitation type** when pr > 0.05:
   - snow if the model snow flag is set, or T_sfc ≤ 0.5 with no warm layer (> 0.5 °C below 3.5 km);
   - if T_sfc ≤ 0 under a warm nose: PL when the cold layer is deeper than 1 km, else FZRA;
   - otherwise RA, which becomes RA+GR under a Cb with CAPE > 2500 and pr > 5.
   - Intensity: snow −/ /+ at 1 and 2.5 mm/h; rain at 2.5 and 7.6 mm/h.
7. **Fog**: RH_sfc ≥ 97, wind < 3 m/s, no precipitation. Top = depth of RH ≥ 96 (≤ 400 m).
8. **Visibility** (m):
   - base value `40000·(1 − 0.75·clamp((RH−55)/45))`;
   - capped by precipitation: snow 3000/1200/400 by intensity, rain 9000/4000/1500;
   - fog caps it at 300.
9. **Observer** at the selected level (or 2 m AGL):
   - inside cloud when within a layer with cf ≥ 0.45 → visibility 150 m;
   - below the lowest base → surface visibility;
   - above it → clear-air `60000·(1 − 0.7·clamp((RH−60)/40))`.
10. **Aviation summary.**
    - Oktas: `round(cf·8)`; cover codes SKC ≤ 0, FEW ≤ 2, SCT ≤ 4, BKN ≤ 7, OVC.
    - Ceiling: lowest base with ≥ 5 oktas.
    - Category:
      - LIFR: ceiling < 500 ft or vis < 1 SM;
      - IFR: ceiling < 1000 ft or vis < 3 SM;
      - MVFR: ceiling ≤ 3000 ft or vis ≤ 5 SM;
      - otherwise VFR.
    - METAR string:
      - wind `dddffGggKT` (gust if ≥ speed + 10), visibility in SM;
      - weather `[−|+][TS]{RA|SN|PL|FZRA|RAGR}`, FG, or BR when vis < 7 SM;
      - sky groups with CB/TCU suffixes;
      - `TT/DD` with M for minus; altimeter `A` = MSLP·0.02953·100.
11. **Sun** from the server (`col.sun`, torch_spa) or `sunPos()` in the browser (NOAA approximation).

### Worked examples (synthetic model, captured from the running code)

| Case | Point, hour | METAR | Cat | Notes |
|---|---|---|---|---|
| Thunderstorm | 37N 101W, t=6 | `18010KT 6SM -RA SCT016CB 12/08 A2989` | VFR | Cb base 497 m, top 6642 m AGL, cf 0.4, updraft 17.95 m/s; CAPE 644; vis 9000 m; sun 31.3° |
| Stratiform rain | 38.5N 102.5W, t=6 | `17009KT 2SM RA FEW007TCU BKN007 04/03 A2983` | IFR | ceiling 711 ft; Cu 206–5271 m with Ns 217–3209 m cf 0.8; pr 2.88 mm/h |
| Night snow | 32.5N 111.5W, t=0 | `24010KT 2SM -SN BKN003 M02/M02 A2995` | LIFR | Sc 85–449 m; sun −26.3° (stars, dark sky) |
| Fair cumulus | 25N 78W, t=2 | `24003KT 10SM FEW012TCU 20/17 A3010` | VFR | vis 21.5 km |
| Aloft | thunderstorm point at 500 hPa | — | — | observer 4618 m AGL, clear air, vis 54 km |
| In cloud | stratiform point at 700 hPa | — | — | inside the Ns, vis 150 m, sky overcast-white |

### CIGI-style JSON (`cigiJSON`)

The JSON has one record per layer, with layer IDs following CIGI 3.3 §4.1.12:
- **Layer IDs:** 0 ground fog, 1–3 cloud layers, 4 rain, 5 snow, 6 sleet, 7 hail.
- **Cloud enumeration:** None, Altocumulus, Altostratus, Cirrocumulus, Cirrostratus, Cirrus, Cumulonimbus, Cumulus, Nimbostratus, Stratocumulus, Stratus.
- **Fields:** coverage %, base elevation (m MSL), thickness, transition band (≤ 300 m, 15 % of thickness), air T, humidity, visibility, vertical wind, wind direction/speed, aerosol concentration (g/m³, from a per-type table), scud and lightning flags, and precipitation rate.

Thunderstorm example (abridged):

```json
{"terrain_elevation_m":1028,"barometric_pressure_hpa":1012.3,
 "weather_control":[
  {"layer_id":1,"layer":"Cloud Layer 1","cloud_type":6,"cloud_type_name":"Cumulonimbus","severity":3,
   "coverage_pct":40,"base_elevation_m":1525,"thickness_m":6146,"transition_band_m":300,
   "vertical_wind_speed_mps":17.95,"wind_direction_deg":235,"horizontal_wind_speed_mps":23,
   "aerosol_concentration_gm3":1},
  {"layer_id":4,"layer":"Rain","severity":2,"thickness_m":497,"visibility_range_m":9000,
   "precipitation_rate_mmh":0.55,"aerosol_concentration_gm3":0.042}]}
```

Rain aerosol is `0.072·pr^0.88` and snow `0.25·pr^0.9`. The panel notes that the enumerations should be checked against the user's ICD.

## Renderer

- **Scene setup.** One `WebGLRenderer`, an exponential-fog scene and a sky dome shader with uniforms `sunDir`, `overcast` and `night`. Stars, a hemisphere light and a directional sun.
- **Ground** (`buildGround`). A 160 km plane with 200×200 segments, displaced by fBm value noise:
  - amplitude 900/260/90 m by terrain height (> 1200 / > 500 / lower);
  - vertex colours green-brown, or white when `snowCover`;
  - the ground mesh is rebuilt only when the point, the snow state or the terrain band changes.
- **Clouds** (`cloudPoints`). Every cloud is a billboard puff point with attributes `position`, `size`, `alpha`, `shade` and `drift` (layer wind speed). Puffs are sorted back-to-front from the observer and drawn with a custom shader:
  - **Cu/Cb:** cells with flat bases at the LCL and rounded tops. The first Cb sits 4.5 km ahead of the camera. Cb also gets 1400 puffs per cell, a 900-puff anvil spread downwind, and a rain shaft when pr > 0.3.
  - **Stratiform:** a jittered lattice (550–900 m spacing), with a puff wherever fBm noise > `0.9·(1−cf)+0.05`. Up to 4 sub-layers by thickness. Cirrus uses stretched noise.
  - **Fog:** 2500 low puffs within 8 km.
- **Precipitation** (`buildPrecip`). Drawn only when the observer is below the lowest base, or in cloud:
  - snow: up to 15000 points in a 90×60×90 m box;
  - rain: line segments in a 220×140×220 m box;
  - both scroll with the wind each frame.
- **Lighting from the state:**
  - `day = clamp((el+4)/20)` and `night = clamp((−el+2)/10)`;
  - overcast from the highest cover above the observer;
  - sun intensity `2.4·day·(1−0.75·over)`, warmed at low sun;
  - fog density `1.73/visibility`;
  - cloud lit/shadow colours scale with daylight and darken under lightning.
- **Camera.** Placed at `max(2, observer AGL)`. On a new point it faces the Cb if there is one, otherwise upwind. Pitch is −0.12 rad above 3 km AGL.
- **Controls.** Drag or arrow keys to look (pitch −1.2…1.4 rad); the wheel zooms the field of view (25–90°). The level is changed from the other views or the ladder. When `lightning` is set, a bolt and a sky flash fire every 2–8 s behind or beside the view.
- **Animation.** Clouds drift with the lowest layer's wind as a ×10 time-lapse (shader offset). Precipitation falls around the camera (rain 8.5 m/s, snow 1.1 m/s with sway) and is blown by the surface wind when the observer is below 300 m AGL.
- **Panels.** The HUD shows heading, observer height, T and wind. The state panel shows a category chip (VFR green, MVFR blue, IFR red, LIFR magenta), the METAR, the layer table and the JSON.
- **Rendering policy.** Renders only when visible and not `document.hidden`. `prefers-reduced-motion` stops drift, falling precipitation and lightning. The view rebuilds through the `onData` hook when remote columns arrive.
