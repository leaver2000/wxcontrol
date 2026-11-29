// Inlines data/geo.json (CONUS), data/world.json (global) into src/index.template.html and writes the deployable index.html.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const tpl = fs.readFileSync(path.join(root, 'src', 'index.template.html'), 'utf8');
const geo = fs.readFileSync(path.join(root, 'data', 'geo.json'), 'utf8');
const world = fs.readFileSync(path.join(root, 'data', 'world.json'), 'utf8');
if (!tpl.includes('/*GEO*/')) throw new Error('template is missing the /*GEO*/ placeholder');
if (!tpl.includes('/*SCENE3D*/')) throw new Error('template is missing the /*SCENE3D*/ placeholder');
const scene = fs.readFileSync(path.join(root, 'src', 'scene3d.js'), 'utf8');
const globe = fs.readFileSync(path.join(root, 'src', 'globe.js'), 'utf8');
const obs = fs.readFileSync(path.join(root, 'src', 'obs.js'), 'utf8');
const link = fs.readFileSync(path.join(root, 'src', 'link.js'), 'utf8');
if (!tpl.includes('/*LINK*/')) throw new Error('template is missing the /*LINK*/ placeholder');
if (!tpl.includes('/*OBS*/')) throw new Error('template is missing the /*OBS*/ placeholder');
if (!tpl.includes('/*GLOBE*/')) throw new Error('template is missing the /*GLOBE*/ placeholder');
const out = tpl.replace('/*GEOW*/', () => world).replace('/*GEO*/', () => geo).replace('/*SCENE3D*/', () => scene).replace('/*GLOBE*/', () => globe).replace('/*OBS*/', () => obs).replace('/*LINK*/', () => link);
fs.writeFileSync(path.join(root, 'index.html'), out);
console.log(`index.html written (${out.length} bytes)`);
