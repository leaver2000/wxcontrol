# 04 · Skew-T and meteogram

Source: `client/src/index.template.html` sections "SKEW-T" and "METEOGRAM". Both read `column(S.lon, S.lat, t)` ([01](01-client-core-and-state.md)). Back to [CONTEXT](../CONTEXT.md).

## Skew-T geometry

```
SK = {TL:-40, TR:45, PT:100, PB:1050}                    // bottom-axis °C range, pressure range
plot box  x0=40, x1=W−58, y0=10, y1=H−24
yP(p)     = y0 + (ln p − ln 100)/(ln 1050 − ln 100)·(y1−y0)        // log-p, 1050 at the bottom
xT(T,p)   = x0 + (T − TL)·(x1−x0)/(TR−TL) + (y1 − yP(p))·0.9         // 0.9 px of skew per px of height
```

Background (`drawSkewBase`, cached until resize): isotherms every 10 °C (0 °C blue); dry adiabats θ = 240…470 K every 10 K, `T = θ(p/1000)^0.2857`; moist adiabats for θw = −16…36 °C every 4 °C; mixing-ratio lines 0.4, 1, 2, 4, 7, 10, 16, 24 g/kg from 1050 to 600 hPa, labelled at 650 hPa; isobars every 100 hPa.

Constants: `Rd=287.04, Cp=1004.6, Lv=2.501e6, EPS=0.622, g=9.80665`; `esat` is Bolton (6.112·exp(17.67T/(T+243.5)) hPa); `wsat(p,T)=EPS·e/(p−e)`.

### Moist adiabat (RK2)

```js
dT/dp = (Rd·T + Lv·ws) / (p·(Cp + Lv²·ws·EPS/(Rd·T²)))     // pseudo-adiabatic lapse in p
moistStep(T,p,dp): k1 = f(T,p); k2 = f(T + k1·dp, p + dp); return T + (k1+k2)/2·dp   // Heun, dp = ±5 hPa
```

### Browser parcel (surface-based)

1. LCL temperature (Bolton 1980 eq. 15): `Tl = 1/(1/(Td−56) + ln(T/Td)/800) + 56`; `pl = p_s·(Tl/T)^3.5`.
2. Dry ascent every 5 hPa from `p_s` to `pl` along `T·(p/p_s)^0.2857`; then moist ascent from `(pl, Tl)` to 100 hPa.
3. Environment `env(p)`: surface + above-ground levels, linear in ln p.
4. Integrate `Rd·ΔT·Δln p` with the trapezoid rule. Positive area above the LCL = CAPE, recording the LFC (first positive crossing) and EL (last positive level). Negative area before the LFC = CIN. CAPE < 1 → 0, no LFC/EL.

When the server supplies `col.srv` with a trace of more than two points, `srvParcel` uses the nzthermo results instead ([08](08-backend-ingest-and-storage.md#thermodynamics-with-nzthermo)).

### Indices (`indices(col, pc)`)

| Index | Formula |
|---|---|
| SBCAPE, SBCIN | from the parcel (server adds MUCAPE, MLCAPE, DCAPE) |
| Lifted index | `T_env(500) − T_parcel(500)` (server: `li`) |
| LCL | `pl` hPa and height AGL in ft, rounded to 100 |
| LFC, EL | hPa |
| K index | `(T850 − T500) + Td850 − (T700 − Td700)` (only if 850 hPa above ground) |
| Total totals | `T850 + Td850 − 2·T500` |
| Precipitable water | `Σ ½(w(a)+w(b))·Δp·100/g` over above-ground layers, mm and in |
| Freezing level | first T crossing of 0 °C going up, interpolated in height, ft MSL |
| 0–6 km shear | `|V(h+6000 m) − V_sfc|` in kt |

**Example (synthetic F000, KOFF 35.43N 97.39W, browser parcel):** SBCAPE 0, LI 5.8, LCL 1002 hPa, K 19, TT 50, PW 15.1 mm (0.59 in), FZL 6400 ft MSL, 0–6 km shear 42 kt; the parcel trace has 182 points (dry plus moist, 5 hPa steps).

**Example (server HRRR F003 at 35.2N 97.4W, nzthermo parcel):** SBCAPE 246, SBCIN −45, MLCAPE 0, LCL 863.2 hPa / 11.3 °C, LFC 713.3, EL 402.8, LI −1.4, DCAPE 770; the trace is 22 points (model levels plus the LCL).

### Drawing and interaction

- CAPE shading: red trapezoids where the parcel is warmer than the environment. CIN: blue, only below the LFC and only when CAPE > 0.
- Parcel: orange dashed. T: red 2.4 px. Td: green 2.4 px.
- Ground: brown band below `p_s`.
- Selected level: magenta line with T/Td dots and the tag `850 hPa · 14.2° / 9.8°`, or "below ground".
- Right edge:
  - markers for LCL, LFC and EL;
  - wind barbs at every level (every 50 hPa on dense level sets) plus the surface.
- Hodograph inset: rings at 20 kt, segments coloured by mean height AGL (0–3 km red, 3–6 green, 6–9 gold, above that blue), clamped at 80 kt.
- Clicking or dragging on the plot sets `S.z` to the nearest above-ground level in ln p (within 12 hPa of the surface selects the surface). ↑/↓ keys step the level.

## Meteogram

`series()` returns `column(lon, lat, t)` for every `t ∈ [0, NT)`. While any hour is missing, the meteogram shows "Loading meteogram…".

Panel stack, by fraction of the height:

| Panel | Share | Contents |
|---|---|---|
| th | 0.40 | Time–height cross-section: RH fills at ≥ 70/80/90/97 % (light → dark green), isotherms every 5 °C (0 °C solid blue, labelled at t=15 and 75), barbs at standard levels, ground from `p_s`, SFC band |
| tt | 0.16 | 2 m T (red) / Td (green); left axis °C, right °F; 0 °C dashed line |
| wd | 0.15 | 10 m wind (solid) and gust (dashed violet), kt; barbs every 6 h |
| sl | 0.12 | MSLP, hPa (axis rounded to 4) |
| pc | 0.17 | Precipitation mm/h bars (blue rain, violet snow) and total cloud % (grey) |

All panels:
- share the time axis `xt(t) = x0 + t/(NT−1)·(x1−x0)`;
- shade night hours, where local solar hour `sh < 6.5` or `≥ 17.5`;
- draw a vertical line every 6 h, with darker lines at 12Z.

The time-height panel contours T with the same `contour()` on an `NT × levels` grid; Y maps fractional level index to log-p.

Interaction: clicking or dragging anywhere sets `S.t`. In the time-height panel it also sets `S.z`. A cursor line and the selected time are drawn on the overlay canvas.

**Example (synthetic model, KOFF 35.43N 97.39W, F000–F120, NT = 121 hourly steps):**
- MSLP falls from 1016.4 hPa at F000 to a minimum of 1008.8 hPa at F034 as the cyclone passes, then recovers to 1017.0 hPa around F130.
- Rain bars run from about F009 to F051 and peak at 1.4 mm/h at F030. Around F027–F030 the time–height panel shows RH ≥ 90 % on two or three levels between 850 and 400 hPa.
- 2 m temperature swings between 2.9 and 19.5 °C over the period, with afternoon maxima near F009, F033, F057 …; night shading marks the minima.
