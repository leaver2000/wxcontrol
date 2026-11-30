# 02 · Synthetic atmosphere

Source: `client/src/index.template.html`, sections "land mask & terrain" and "synthetic atmosphere". Back to [CONTEXT](../CONTEXT.md).

The synthetic model makes the client fully usable with no server. It is analytic: any column or grid at any time is a pure function of `(lon, lat, t)`, so it is deterministic and needs no storage. It is labelled as sample data everywhere it appears.

## Domains

| Mode | Domain | Spacing | Grid | Levels | Hours |
|---|---|---|---|---|---|
| CONUS (default) | 135W–55W, 15N–62N | 0.5° | 161 × 95 | 21: 1000…100 hPa (`PL_SYN`) | F000–F120, init Fri 27 Nov 2026 12Z |
| Global (`setSyn('global')`) | 180W–180E, 88S–88N | 2° | 181 × 89 (duplicate seam column) | same | same |

`PL_SYN = [1000,975,950,925,900,850,800,750,700,650,600,550,500,450,400,350,300,250,200,150,100]`.

## Land mask and terrain

- **Land mask**: run-length encoded strings in the basemaps. CONUS 0.5° mask (161×95) from Natural Earth 50m land (`tools/geo.js`); world 1° mask (361×181, cells centred on integer degrees) from 110m land (`tools/world.js`, `d3.geoContains`). `landAt()` samples bilinearly; in global mode the CONUS mask is used inside its box and the world mask elsewhere (longitude wrapped).
- **Terrain** (m), multiplied by `clamp(land·1.2,0,1)`:
  - Rockies ridge `2300·exp(−((lon−rx)/4.2)²)` with `rx = −106 − 0.95·max(0,lat−40) − 0.2·max(0,40−lat)`, limited to 29–63N
  - Colorado plateau / Great Basin `1300` box 120–104W, 33–47N
  - Sierra/Cascades `1500·exp(−((lon−(−119.8−0.22(lat−38)))/1.3)²)`, 35–50N
  - Mexican plateau `1700` box 107–97.5W, 17–29N
  - Appalachians `650·exp(−((lon−(−82+1.15(lat−37)))/2)²)`, 33.5–46N
  - High Plains ramp `1100·(1−σ((lon+101)/2.2))·σ((lon+117)/1.5)`, 28–54N
  - Global mode adds 15 Gaussian ranges `[height, lon, lat, σlon, σlat]` (e.g. Tibet `[4600,88,33,11,4.5]`, Alps `[1800,10,46,3.5,1.4]`, Greenland `[2600,−41,73,9,7]`, Ethiopia `[2100,39,10,4,4]`), the Andes `3600·exp(−((lon−(−70−0.12(lat+20)))/2.2)²)` for 54S–10N, and Antarctic ice `2800·σ((−72−lat)/2) + 700·σ((−62−lat)/2)`.

Helpers: `σ(x)=1/(1+e^−x)`, `box(x,a,b,w)=σ((x−a)/w)·σ((b−x)/w)`.

## Dynamics context: `ctx(lon,lat,t)`

All fields derive from one context object per point:

```
al   = |lat| in global mode, else lat            (hemispheric symmetry)
a1   = 1 + 0.35·sin(π·min(t,100)/100)             (wave amplification)
Wave 1 (long):  xT1 = −119 + hs + 0.34t, θ1 = 2π/λ1·(lon − xT1) + π, λ1 = 55° (CONUS) or 360/7 (global)
                G1 = exp(−((al−44)/11)²)
Wave 2 (short): xT2 = −101 + 0.6hs + 0.55t, λ2 = 26° or 360/14, G2 = exp(−((al−50+0.04t)/7)²)
hs = 71° in the southern hemisphere (global), so the hemispheres are not mirror images
Cyclone: centre (cx, cy) = (xT1 + 9 + 0.06t, 37 + 0.09t), amplitude ca = 25 + 70·sin(π·min(t,110)/110) m
Noise n: two sine products; whole wavenumbers in global mode (48 and 97) so fields are periodic at 180°
Weather W ∈ [0,1]: ascent ahead of wave 1 (sin^2.5) + cyclone warm conveyor (Gaussian) + wave 2, modulated by n
Moisture m ∈ [−1,1]: moist ahead of the trough, dry slot behind
Moisture source src: less over the ocean and the dry subtropics
Diurnal: solar hour sh = (t + 12 + lon/15) mod 24; dA = (0.25 + 0.75·land)·5.5·(1 − 0.65W)·sin(2π(sh−9)/24) K
Base climate: T0 = 297 − 0.72(lat−20) K (CONUS) or 301 − 45 sin²lat (global); tropopause ztp = max(8500, 16000 − 230(al−20)) m
```

## Thermodynamic structure

```
zstd(p)      ISA height: 44330.8(1−(p/1013.25)^0.190263) below 226.32 hPa, isothermal stratosphere above
Hb(p)        30 + 650·exp(−(ln(p/250)/0.8)²)          meridional height drop, peaks at 250 hPa
Az(p)        35 + 190(1−p/1000), ×√(p/250) above 250     wave height amplitude
zPert        Az·a1·cos(θ1 + 0.75s)·G1 + 0.4Az·cos(θ2 + 0.525s)·G2 − ca(1−0.45s)·exp(−r²)   (s = 1−p/1000, westward tilt with height)
zTot(c,p)    zstd(p) − Hb(p)·tanh((al−38)/12) + zPert
MSLP         1013.25 + (zTot(1000) − zstd(1000))/8.3
Tbase(z)     T0 − 6.2 K/km below ztp, +1.2 K/km above
Tp(c,p)      thermal wave: AT(p)·(−sin(θ1 + 0.375s))·G1·a1 (+ wave 2) − 5.5·max(0,m)·exp(−((p−520)/170)²)
             AT(p) interpolated in ln p: 1000:6, 850:7, 700:7, 500:5.5, 400:4, 300:1, 250:−1, 200:−3, 100:−1 K
Dd           dewpoint depression: 4 + 22(1−p/1000)^1.3, scaled by moisture, source (below 700), weather, +25 K above the tropopause
ω(c,p)       (−1.1W + 0.45·dn)·sin(π·clamp((1000−p)/850)) Pa/s   (ascent in weather, subsidence behind the trough)
```

Surface: `T = Tbase(h) + Tp(ps) + dA`; `Td = min(T − Dd, T)`; precip `pr = 3.2·W^2.2·clamp(1 − Dd850/7)` mm/h (0 if < 0.08); snow if `pr > 0`, T850 < −1 °C and T < 1.5 °C; gust = speed·(1.35 + 0.3·max(0,dA)/5.5). `ps = MSLP·exp(−h/8200)`.

Levels: `lvl(c,p,ps)` gives `z, zagl, T (with diurnal decay exp(−zagl/1000) by day, exp(−zagl/220) by night), Td, rh, cf, bg = p > ps`.

## Winds

Geostrophic from centred height differences (d = 0.5° for columns, grid spacing for grids):

```
f = 2Ω·sin(max(lat,16°))                         (CONUS)
f = 2Ω·sin(sign(lat)·max(|lat|,12°))             (global: correct sign in the southern hemisphere)
ug = −g/f · ∂z/∂y,  vg = g/f · ∂z/∂x  (∂x uses 111195·cos(lat) m per degree)
```

Friction below 1200 m AGL: speed factor from 0.5 (land) / 0.68 (sea) to 1, turned to lower pressure by 32° (land) / 18° (sea), both decreasing linearly to zero at 1200 m. Speeds capped at 90 m/s. In global mode the east/west neighbours wrap across the seam.

## Outputs

`synthColumn(lon,lat,t)` (cached, 6000 entries): `{lon,lat,t,h,ps,mslp,sfc,lev[21],sh}` with `lev[i].w` = ω. Total cloud `tcc = max(cf)·0.7 + 0.3·(1−Π(1−cf))`.

`synthGrid(li,t)` (cached, 40 grids): bands `T,RH,U,V,S,CF,PR,SN,ISO,BG,W` on the domain grid. Surface: `ISO` = MSLP, `CF` = total cloud from 925/850/700/500/400/300.

## Examples (from the running code)

KOFF (41.12N 95.91W), F000 (Fri 27 Nov 12Z):

| Quantity | Value |
|---|---|
| Terrain h | 102.2 m |
| Surface p / MSLP | 1002.0 / 1014.6 hPa |
| Surface T / Td / RH | 7.26 / 7.26 °C / 100 % (saturated, calm: fog-like) |
| 10 m wind | u 0.51, v 2.34 m/s |
| 500 hPa | z 5608 m, T −24.53 °C, Td −34.84 °C, RH 38 %, u 19.09 v 5.41 m/s (254° 39 kt), ω −0.139 Pa/s (−1.39 μb/s, rising), cf 0 |

CONUS grid statistics at F000:

| Field | Range |
|---|---|
| MSLP | 1003.6 – 1020.4 hPa |
| 2 m T | −23.2 – 27.2 °C |
| 500 hPa height | 5183 – 5897 m |
| 500 hPa T | −41.4 – −7.1 °C |
| 850 hPa max wind | 29.1 kt at F000 → 41.9 kt at F030 (36N 97.5W, southerly low-level jet ahead of the cyclone) |

Global mode: the wind difference across the 180° seam is 0.00 m/s (whole wavenumbers), verified when the seam bug was fixed.
