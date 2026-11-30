# 01 · Client core: state, data access, rendering loop, linked windows

Source: `client/src/index.template.html` (core) and `client/src/link.js`. Back to [CONTEXT](../CONTEXT.md).

## Page structure

One HTML file. The `<script>` body is a single block `{ … }` so `const`/`let` stay local; module files are inlined at placeholders in this order: `/*OBS*/ /*SCENE3D*/ /*GLOBE*/ /*LINK*/` (all inside the block, after the core). Basemaps are inlined at `/*GEO*/` and `/*GEOW*/`. `client/tools/build.js` performs the replacement and throws if a placeholder is missing.

Every view is a named element (`data-view`): `map` (`section.map`), `globe` (`section.globe`), `skewt` and `meteogram` (two `article`s in `section.lower`), `scene` (`section.scene`).

Test hooks exposed on `window`: `__wx = {S, setState, column, grid, parcel, SRC, applySource}`, `__wx3d`, `__wxGlobe`, `__wxObs`, `__wxLink`. Function declarations inside the block (e.g. `parcel`, `indices`, `dField`, `wxState`) are also reachable globally through sloppy-mode block-function hoisting; tests rely on the explicit hooks.

## Constants and helpers

```
g=9.80665  Rd=287.04  Cp=1004.6  Lv=2.501e6  EPS=0.622  Ω=7.292e-5  KT=1.943844 (m/s→kt)
esat(T)   = 6.112·exp(17.67·T/(T+243.5))            hPa, T in °C (Bolton)
tdFromE(e)= 243.5·a/(17.67−a), a=ln(e/6.112)
rh(T,Td)  = 100·esat(Td)/esat(T)
wsat(p,T) = EPS·e/(p−e)
cloudF(rh)= clamp((rh−72)/26,0,1)^1.3                 cloud fraction from RH (also used server-side for level cf)
dirSpd(u,v)=[(atan2(−u,−v)°+360)%360, hypot(u,v)]   meteorological "from" direction
vt(t)     = INIT + STEPS[t]·3600 s
fT(t)     = 'F%03d' or, for reanalysis, 'ANL HHZ'
```

Example: 500 hPa wind at KOFF F000 (u=19.09, v=5.41 m/s) → `dirSpd` = 254°, 19.84 m/s = 39 kt.

Stations (`STN`): 14 CONUS sites (KOFF, KBLV, KBAD, KDMA, KORD, KDEN, KDFW, KATL, KMSP, KSEA, KBOS, KSLC, KMIA, CYYC) plus 16 worldwide (EGLL, ETAR, LIPA, OKAS, RJTY, RKSO, PGUA, PHIK, PAED, BGTL, FJDG, YSSY, SBGR, FAOR, VIDP, NZCM). The station menu shows only those inside the current domain.

## Shared state store

```js
const S={lat:41.12,lon:-95.91,z:13,t:0};          // starts at KOFF, 500 hPa, F000
function setState(patch,src){                      // the only writer
  for k in patch: clamp z∈[0,PL.length] (rounded), t∈[0,NT−1] (rounded),
                  lat∈[DOM.lat0+0.5,DOM.lat1−0.5], lon likewise
  if anything changed: for f of subs: f(changedKeys, src)
}
subscribe(f); onData(f)   // onData: remote data arrived (views that only redraw on state changes)
```

`src` names who changed it: `'map' | 'skewt' | 'meteogram' | 'globe' | 'link' | 'source'`. Rules that depend on it: the globe flies to a point chosen elsewhere (`src≠'globe'`), the link module never re-broadcasts `'link'` or `'source'` changes.

`applySource()` re-derives everything after a source/run switch: `PL`, `STEPS`, `NT`, `INIT`, `DOM`, clears caches, keeps the level by pressure (`oldP` → nearest index, else 500 hPa), clamps lat/lon/t, rebuilds the ladder, refits the map, then notifies subscribers with all keys and `src='source'`.

## Data source abstraction

```js
column(lon,lat,t) → synthColumn(...) | remoteColumn(...)   // remote: null until /api/point arrives
grid(li,t)        → synthGrid(...)   | remoteGrid(...)     // remote: null until /api/map arrives
```

Remote details:
- `remoteColumn` fetches **all hours at once** for a point (`/api/point`), cached by `model|run|lat|lon|nsteps` (30 entries). `pointToCols` turns it into per-hour column objects; `srv` carries the nzthermo parcel, `sun` the server sun position.
- `remoteGrid` requests only the bands the current layer/overlays need (`wantBands()`: always `u,v,iso,bg` plus layer band, `t` for isotherms, `w` for ω) at `res = max(0.03, domainWidth/720)`. Cache of 48 grids; the next hour is prefetched.
- `mapToGrid` converts cell-edge origin to cell centres (`lon0+dlon/2`), decodes base64 float32, computes speed `S`, replaces NaN `BG`/`SN` with 0.
- Catalog polling: `/api/catalog` at start (4 s timeout) and every 60 s. First success auto-selects the first model/run unless this window already joined a linked session. A growing run updates `STEPS` in place.

## Render scheduling

All drawing goes through one `requestAnimationFrame` (`sched()`), guarded by dirty flags: `mapDirty.{all,grid,field,lines}`, `sk.{base,over}`, `mt.{base,over}`. Base layers (Skew-T diagram background, meteogram series) redraw only when the point or source changes; overlays (cursor lines, tags) on every state change. A `ResizeObserver` on map, Skew-T and meteogram figures refits canvases (`fitCanvas` caps DPR at 2). Hidden views do not draw (size guard), which matters in pop-out windows.

Particles (map): `clamp(MW·MH/190, 800, 5000)` particles advected by `(u,v)·0.055` px per frame, life 40–110 frames, trails faded with `destination-in` alpha 0.9. Off when `prefers-reduced-motion`.

## Linked windows

`client/src/link.js`. Any number of same-origin windows act as one console.

URL parameters: `?view=map,skewt` (show only those views, full window, compact header), `?layer=mrms` (start the map on a layer), `?link=<group>` (channel group, default `main`), `?linked=0` (start unlinked).

**Transport**: `BroadcastChannel('wxcontrol:'+group)`; fallback for old browsers: `localStorage` set/remove on key `wxcontrol:link:<group>` and the `storage` event.

**Messages** (every message has `from` = 8-char window id and `seq`):

| `t` | Payload | Receiver action |
|---|---|---|
| `hello` | `views` | every peer replies `snap` to it |
| `snap` | `to, views, state, source` | addressee applies the first one only (source, then state) |
| `state` | `lat, lon, p, valid` | `applyLinkState` (if linked) |
| `source` | `source:{mode,model,run,syn}, state` | `applyLinkSource` then state |
| `bye` | `views` | forget peer; un-hide views it had popped out |
| `close` | `to` | addressee calls `window.close()` |
| `where` / `here` | — / `views, layer, linked, x, y, w, h` | layout saving collects positions for 400 ms |

Captured from three real windows (main, `?view=skewt`, `?view=globe`) when the globe window opened, then the map moved, then the source switched to Synthetic · Global:

```json
{"t":"hello","views":["globe"],"from":"qbtgf7mk","seq":1}
{"t":"snap","to":"qbtgf7mk","views":["skewt"],"state":{"lat":41.12,"lon":-95.91,"p":500,"valid":1795780800000},"source":{"mode":"synthetic","model":null,"run":null,"syn":"conus"},"from":"gat2xwty","seq":2}
{"t":"snap","to":"qbtgf7mk","views":[],"state":{"lat":41.12,"lon":-95.91,"p":500,"valid":1795780800000},"source":{"mode":"synthetic","model":null,"run":null,"syn":"conus"},"from":"91gmnyw2","seq":3}
{"t":"state","lat":35.22,"lon":-97.44,"p":500,"valid":1795802400000,"from":"91gmnyw2","seq":4}
{"t":"source","source":{"mode":"synthetic","model":null,"run":null,"syn":"global"},"state":{"lat":35.22,"lon":-97.44,"p":500,"valid":1795802400000},"from":"91gmnyw2","seq":5}
```

**Applying state** (physical → indices): `p=0` → `z=0`; else `z = PL.indexOf(p)+1`, or the nearest pressure if absent. `t` = index whose `vt(t)` is nearest to `valid`. Then `setState(patch,'link')`.

**Sending**: a subscriber posts `state` for any change whose `src` is not `link` or `source`, coalesced with a 16 ms timer (a 30-step drag burst arrives as its final value). User changes of the model/run selects post `source` (programmatic changes fire no `change` event, so no echo).

**Joining**: a new window sends `hello`; the first `snap` addressed to it sets source and state. A remote source waits (polls every 250 ms, up to 15 s) for this window's own catalog. The first catalog load does not override an adopted source (`WIN.gotSnap`).

**Unlink**: the header **Linked** button toggles `WIN.linked`; an unlinked window ignores `state`/`source`/`snap` and sends nothing. Relinking sends `hello` and adopts the shared state.

**Pop-out / dock**: the ⧉ button opens `?view=<v>` (`popup,width=1280,height=820` for the map, `900×760` otherwise; the map carries its current `layer`). The opener hides that view and records the child's id from its `hello`. Docking: **Bring back** posts `close` to the child; a child's `bye` (or `w.closed` polled each second) re-shows the view.

**Layouts** (header **Windows** menu):

```js
PRESETS = {
 'Map | Soundings':                  [{views:['map']},{views:['skewt','meteogram']}],
 'Ops: map, soundings, radar, globe':[{views:['map']},{views:['skewt','meteogram']},{views:['map'],layer:'mrms'},{views:['globe','scene']}],
 'Map | Globe + 3D':                 [{views:['map']},{views:['globe','scene']}],
}
```

Slot 0 is the current window (its views change in place, URL rewritten with `history.replaceState`). Other slots open as popups with `left/top/width/height` from `window.getScreenDetails()` (Window Management API: screens sorted left→right, slot i on screen `i % nScreens`, split horizontally if more slots than screens). Without the API, slots tile the current screen in 2 columns. Popups the browser blocks are offered as buttons. **Save** collects every linked window's views, layer and `screenX/Y/outerWidth/Height` into `localStorage['wxcontrol.layouts']`; restoring uses those absolute rectangles.

**Shared fetches**: the server marks data responses `Cache-Control: public, max-age=60` (`WX_CACHE_SECONDS`); windows asking for the same URL share one fetch through the HTTP cache. Catalog and health are `no-store`.
