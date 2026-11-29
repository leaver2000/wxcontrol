// Builds the global basemap (110m coast + country borders) and a 1° land mask, writes data/world.json.
// Run from a directory where world-atlas, topojson-client and d3-geo are installed:
//   npm i world-atlas topojson-client d3-geo && node client/tools/world.js
const fs = require('fs');
const topo = require('topojson-client');
const d3 = require('d3-geo');
const W = require('world-atlas/countries-110m.json');
const L = require('world-atlas/land-110m.json');

function lines(geom, tol) {
  const out = [];
  const coords = geom.type === 'MultiLineString' ? geom.coordinates : [geom.coordinates];
  for (const line of coords) {
    let cur = [];
    for (const p of line) {
      const q = [Math.round(p[0] * 10), Math.round(p[1] * 10)];
      const last = cur[cur.length - 1];
      if (last && Math.abs(q[0] - last[0]) > 1800) { if (cur.length > 1) out.push(cur); cur = []; } // dateline jump
      else if (last && Math.hypot(q[0] - last[0], q[1] - last[1]) < tol) continue;
      cur.push(q);
    }
    if (cur.length > 1) out.push(cur);
  }
  return out;
}
const enc = ls => ls.map(l => { const r = [l[0][0], l[0][1]]; for (let i = 1; i < l.length; i++) r.push(l[i][0] - l[i - 1][0], l[i][1] - l[i - 1][1]); return r; });
const coast = topo.mesh(L, L.objects.land);
const borders = topo.mesh(W, W.objects.countries, (a, b) => a !== b);
const land = topo.feature(L, L.objects.land);
// land mask, 1° cells centred on integer degrees: lon -180..180 (361), lat -90..90 (181)
let mask = '';
for (let j = 0; j <= 180; j++) for (let i = 0; i <= 360; i++) mask += d3.geoContains(land, [Math.min(179.99, -180 + i), Math.max(-89.99, Math.min(89.99, -90 + j))]) ? '1' : '0';
const rle = []; let c = mask[0], n = 0;
for (const ch of mask) { if (ch === c) n++; else { rle.push(n); c = ch; n = 1; } }
rle.push(n);
const out = { c: enc(lines(coast, 4)), b: enc(lines(borders, 5)), m0: mask[0], m: rle };
const s = JSON.stringify(out);
fs.writeFileSync(require('path').join(__dirname, '..', 'data', 'world.json'), s);
console.log('bytes', s.length, 'coast', out.c.length, 'borders', out.b.length, 'mask 361x181');
