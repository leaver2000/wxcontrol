/* ================= OBSERVATIONS: MRMS mosaics + NOAA ProbSevere v3 =================
   Matched to the shared valid time (nearest sample within ±OBS_TOL minutes).
   Live: /api/obs/map, /api/probsevere, /api/probsevere/track (server samples noaa-mrms-pds).
   Offline: a synthetic stand-in (drifting convective cells over CONUS, fed by the synthetic model's rain),
   labelled as synthetic everywhere it shows. */
const OBS_TOL=20,MRMS_BOX={lon0:-130,lon1:-60,lat0:20,lat1:55},SYN_OBS_HOURS=24; // synthetic "observations" exist for the first 24 h
const OBS={grids:new Map(),ps:new Map(),pending:new Set(),tracks:new Map(),sel:null,on:true};
const obsLive=()=>SRC.mode!=='synthetic'&&SRC.obs&&SRC.obs.times&&SRC.obs.times.length;
const obsAvail=()=>SRC.mode==='synthetic'||!!obsLive();
const obsKey=t=>`${SRC.mode}|${SYNG}|${vt(t).getTime()}`;
const psColor=p=>p>=70?'#ff3cd2':p>=50?'#ff3b30':p>=30?'#ff9f0a':p>=10?'#ffd60a':'#9fb3c8';

/* ---------- synthetic MRMS + ProbSevere ---------- */
const SYN_CELL=1.6,SYN_MOTION=[0.26,0.07]; // seed spacing (deg); cell drift (deg/h east, north)
function hash2(i,j,k=0){let n=Math.imul(i,73856093)^Math.imul(j,19349663)^Math.imul(k,83492791);n=Math.imul(n^n>>>13,1274126177);return((n^n>>>16)>>>0)/4294967296}
function synSeeds(t){ // cells alive at hour t, from a jittered lattice that drifts with SYN_MOTION
  const out=[],G0=grid(0,t);if(!G0)return out;const dx=SYN_MOTION[0]*t,dy=SYN_MOTION[1]*t;
  for(let i=Math.floor((MRMS_BOX.lon0-dx)/SYN_CELL)-1;i<=Math.ceil((MRMS_BOX.lon1-dx)/SYN_CELL)+1;i++)for(let j=Math.floor((MRMS_BOX.lat0-dy)/SYN_CELL)-1;j<=Math.ceil((MRMS_BOX.lat1-dy)/SYN_CELL)+1;j++){
    const h=hash2(i,j),off=hash2(i,j,1)*18,life=3+hash2(i,j,2)*6,cyc=Math.floor((t-off)/18),birth=off+cyc*18;if(t>birth+life||h<0.35)continue; // one life per 18 h cycle
    const lon=i*SYN_CELL+(hash2(i,j,3)-.5)*SYN_CELL*.8+dx,lat=j*SYN_CELL+(hash2(i,j,4)-.5)*SYN_CELL*.8+dy;
    if(lon<MRMS_BOX.lon0||lon>MRMS_BOX.lon1||lat<MRMS_BOX.lat0||lat>MRMS_BOX.lat1)continue;
    const rain=sampleG(G0,G0.PR,lon,lat);if(!(rain>0.25))continue; // storms only where the model rains
    const ph=Math.sin(Math.PI*(t-birth)/life),dbz=(38+26*h)*Math.min(1,0.55+rain/4)*(0.75+0.25*ph);
    out.push({id:`S${(i+500)*1000+(j+500)}-${cyc}`,lon,lat,dbz,r:0.22+0.22*hash2(i,j,5),rot:h>0.86?0.004+0.012*ph*(h-0.86)/0.14:0,seed:[i,j]})}
  return out}
function synObsGrid(t){
  const g={lon0:MRMS_BOX.lon0+0.05,lat0:MRMS_BOX.lat0+0.05,dlon:0.1,dlat:0.1,nx:700,ny:350},N=g.nx*g.ny,OR=new Float32Array(N).fill(-30),OM=new Float32Array(N),OZ=new Float32Array(N),G0=grid(0,t);
  if(G0)for(let j=0;j<g.ny;j++){const lat=g.lat0+j*g.dlat;for(let i=0;i<g.nx;i++){const lon=g.lon0+i*g.dlon;
    const pr=sampleG(G0,G0.PR,lon-0.35,lat-0.15); // stratiform rain, displaced from the model's like a real phase error
    if(pr>0.05){const q=fbm((lon-SYN_MOTION[0]*t)*1.9,(lat-SYN_MOTION[1]*t)*1.9,77,4),n=0.2+1.9*q*q;OR[j*g.nx+i]=10*Math.log10(300*Math.pow(pr*n,1.4))}}}
  for(const c of synSeeds(t)){const rx=c.r/Math.cos(c.lat*D2R),i0=Math.max(0,Math.floor((c.lon-2.2*rx-g.lon0)/g.dlon)),i1=Math.min(g.nx-1,Math.ceil((c.lon+2.2*rx-g.lon0)/g.dlon)),j0=Math.max(0,Math.floor((c.lat-2.2*c.r-g.lat0)/g.dlat)),j1=Math.min(g.ny-1,Math.ceil((c.lat+2.2*c.r-g.lat0)/g.dlat));
    for(let j=j0;j<=j1;j++)for(let i=i0;i<=i1;i++){const d2=((g.lon0+i*g.dlon-c.lon)/rx)**2+((g.lat0+j*g.dlat-c.lat)/c.r)**2,v=c.dbz-12*d2,o=j*g.nx+i;
      if(v>OR[o])OR[o]=v;if(v>50)OM[o]=Math.max(OM[o],(v-50)*4);if(c.rot)OZ[o]=Math.max(OZ[o],1000*c.rot*Math.exp(-d2*5))}}
  return{g,OR,OM,OZ,BG:new Float32Array(N),U:OR,valid:vt(t),synthetic:true}}
function synPolygon(c){const pts=[],n=14;for(let k=0;k<=n;k++){const a=k/n*2*Math.PI,r=c.r*1.35*(0.8+0.4*hash2(c.seed[0],c.seed[1],10+k%n));pts.push([+(c.lon+r*Math.cos(a)/Math.cos(c.lat*D2R)).toFixed(3),+(c.lat+r*Math.sin(a)).toFixed(3)])}return pts}
function synPS(t){const G7=grid(PL.indexOf(700)+1||0,t);
  return{valid:vt(t).toISOString(),synthetic:true,features:synSeeds(t).filter(c=>c.dbz>=40).map(c=>{
    const mesh=Math.max(0,(c.dbz-50)*4),u=G7?sampleG(G7,G7.U,c.lon,c.lat):10,v=G7?sampleG(G7,G7.V,c.lon,c.lat):3;
    const ps=Math.round(clamp(4+(c.dbz-44)*4.2+mesh*1.2,1,99)),hail=Math.round(clamp((mesh-8)*3.4,0,99)),wind=Math.round(clamp((c.dbz-47)*3+Math.hypot(u,v)*0.8,0,99)),tor=Math.round(clamp(c.rot*5200-6,0,90));
    return{id:c.id,poly:synPolygon(c),ps,hail,wind,tor,u:u*0.8,v:v*0.8,lat:+c.lat.toFixed(3),lon:+c.lon.toFixed(3),compref:+c.dbz.toFixed(1),mesh_in:+(mesh/25.4).toFixed(2),maxllaz:+c.rot.toFixed(4),
      lines:[`ProbSevere: ${ps}% | Hail: ${hail}% | Wind: ${wind}% | Tor: ${tor}%`,`MaxComp: ${c.dbz.toFixed(0)} dBZ | MESH: ${(mesh/25.4).toFixed(2)} in.`]}})}}

/* ---------- access (cached; remote fetches redraw when they land) ---------- */
function obsSampleTime(t){if(!obsLive())return null;const want=vt(t).getTime();let best=null;for(const s of SRC.obs.times){const d=Math.abs(Date.parse(s)-want);if(d<=OBS_TOL*6e4&&(!best||d<best.d))best={s,d}}return best&&best.s}
function obsGrid(t){if(!obsAvail())return null;const k=obsKey(t);if(OBS.grids.has(k))return OBS.grids.get(k);
  if(SRC.mode==='synthetic'){if(STEPS[t]>SYN_OBS_HOURS||!inMRMS())return null;const G=synObsGrid(t);OBS.grids.set(k,G);if(OBS.grids.size>12)OBS.grids.delete(OBS.grids.keys().next().value);return G}
  const ts=obsSampleTime(t);if(!ts){OBS.grids.set(k,null);return null}
  if(!OBS.pending.has('g'+k)){OBS.pending.add('g'+k);const b=SRC.obs.bbox,lon0=Math.max(b[0],DOM.lon0),lon1=Math.min(b[2],DOM.lon1),lat0=Math.max(b[1],DOM.lat0),lat1=Math.min(b[3],DOM.lat1),res=Math.max(SRC.obs.res,(lon1-lon0)/800);
    getJSON(`${API}/obs/map?time=${enc(ts)}&products=refl,mesh,rot&tol=${OBS_TOL}&lon0=${lon0}&lon1=${lon1}&lat0=${lat0}&lat1=${lat1}&res=${res.toFixed(4)}`,20000)
      .then(js=>{const g={lon0:js.lon0,lat0:js.lat0,dlon:js.dlon,dlat:js.dlat,nx:js.nx,ny:js.ny},get=b=>js.bands[b]?b64f32(js.bands[b]):new Float32Array(js.nx*js.ny).fill(NaN),OZ=get('rot');for(let q=0;q<OZ.length;q++)OZ[q]*=1000;
        OBS.grids.set(k,{g,OR:get('refl'),OM:get('mesh'),OZ,BG:new Float32Array(js.nx*js.ny),U:get('refl'),valid:new Date(js.valid)})})
      .catch(e=>{OBS.grids.set(k,null);setStatus('MRMS: '+(e.message||e))})
      .finally(()=>{OBS.pending.delete('g'+k);if(OBS.grids.size>12)OBS.grids.delete(OBS.grids.keys().next().value);obsRedraw()})}
  return undefined} // loading
function psAt(t){if(!obsAvail()||!OBS.on)return null;const k=obsKey(t);if(OBS.ps.has(k))return OBS.ps.get(k);
  if(SRC.mode==='synthetic'){const d=STEPS[t]<=SYN_OBS_HOURS&&inMRMS()?synPS(t):null;OBS.ps.set(k,d);return d}
  const ts=obsSampleTime(t),i=ts?SRC.obs.times.indexOf(ts):-1;if(!ts||SRC.obs.probsevere[i]<0){OBS.ps.set(k,null);return null}
  if(!OBS.pending.has('p'+k)){OBS.pending.add('p'+k);getJSON(`${API}/probsevere?time=${enc(ts)}&tol=${OBS_TOL}`).then(js=>OBS.ps.set(k,js)).catch(()=>OBS.ps.set(k,null)).finally(()=>{OBS.pending.delete('p'+k);obsRedraw()})}
  return undefined}
const inMRMS=()=>DOM.lon1>MRMS_BOX.lon0&&DOM.lon0<MRMS_BOX.lon1&&DOM.lat1>MRMS_BOX.lat0&&DOM.lat0<MRMS_BOX.lat1;
function obsRedraw(){mapDirty.field=1;mapDirty.lines=1;sched();if(window.__wxGlobe)window.__wxGlobe.GL.texKey='';for(const f of dataSubs)f('obs');if(OBS.sel)psCardUpdate()}
function obsReset(){OBS.grids.clear();OBS.ps.clear();OBS.tracks.clear();psClose()}

/* the map/globe field grid: the observation grid for observed layers, else the model grid */
function fieldGridFor(Gd,t){return LAYERS[layer].obs?obsGrid(t):Gd}
function obsStatus(t){if(!LAYERS[layer].obs&&!OBS.on)return'';if(!obsAvail())return'No observation feed on this server';
  const G=LAYERS[layer].obs?obsGrid(t):null,ps=psAt(t);if(G===undefined||ps===undefined)return'Loading MRMS…';
  const v=(G&&G.valid)||(ps&&ps.valid&&new Date(ps.valid));if(!v)return SRC.mode==='synthetic'&&STEPS[t]>SYN_OBS_HOURS?'No observations yet for this time (synthetic: first 24 h only)':`No MRMS within ${OBS_TOL} min of this time`;
  const dm=Math.round((v-vt(t))/6e4),src=SRC.mode==='synthetic'?'Synthetic MRMS':'MRMS';
  return`${src} ${pad(v.getUTCHours())}:${pad(v.getUTCMinutes())}Z${dm?` (${dm>0?'+':'−'}${Math.abs(dm)} min)`:''}${ps&&ps.features?` · ProbSevere: ${ps.features.length} objects`:''}`}

/* ---------- ProbSevere drawing (map and globe texture) ---------- */
function drawProbSevere(x,P=MAPP){const d=psAt(S.t);if(!d||!d.features)return;const zoomed=P===MAPP&&view.k>MW/30;
  x.save();x.lineJoin='round';x.font=`600 11px ${FONT}`;x.textAlign='center';x.textBaseline='bottom';
  for(const f of d.features){const pts=f.poly.map(([lo,la])=>P.proj(lo,la));if(pts.some((p,i)=>i&&Math.abs(p[0]-pts[i-1][0])>P.W/2))continue;
    const sel=OBS.sel&&OBS.sel.id===f.id,col=psColor(f.ps||0);
    x.beginPath();pts.forEach(([a,b],i)=>i?x.lineTo(a,b):x.moveTo(a,b));x.closePath();
    if(sel){x.strokeStyle='rgba(255,255,255,.95)';x.lineWidth=5;x.stroke()}x.strokeStyle=col;x.lineWidth=sel?2.6:1.8;x.stroke();
    if(f.u!=null&&f.lat!=null){const[c0,c1]=P.proj(f.lon,f.lat),[e0,e1]=P.proj(f.lon+f.u*1800/(111200*Math.cos(f.lat*D2R)),f.lat+f.v*1800/111200);
      if(Math.hypot(e0-c0,e1-c1)>4){x.strokeStyle=col;x.lineWidth=1.4;x.beginPath();x.moveTo(c0,c1);x.lineTo(e0,e1);x.stroke();const a=Math.atan2(e1-c1,e0-c0);x.beginPath();x.moveTo(e0,e1);x.lineTo(e0-6*Math.cos(a-.45),e1-6*Math.sin(a-.45));x.lineTo(e0-6*Math.cos(a+.45),e1-6*Math.sin(a+.45));x.closePath();x.fillStyle=col;x.fill()}}
    const top=pts.reduce((m,p)=>p[1]<m[1]?p:m,pts[0]),lab=zoomed?`${Math.round(f.ps)}%  H${Math.round(f.hail||0)} W${Math.round(f.wind||0)} T${Math.round(f.tor||0)}`:`${Math.round(f.ps)}`;
    x.lineWidth=3;x.strokeStyle='rgba(10,14,20,.85)';x.strokeText(lab,top[0],top[1]-3);x.fillStyle=col;x.fillText(lab,top[0],top[1]-3)}
  x.restore()}
function psHit(px,py){const d=psAt(S.t);if(!d||!d.features)return null;let hit=null;
  for(const f of d.features){const pts=f.poly.map(([lo,la])=>proj(lo,la));let inside=false;for(let i=0,j=pts.length-1;i<pts.length;j=i++){const[xi,yi]=pts[i],[xj,yj]=pts[j];if((yi>py)!==(yj>py)&&px<(xj-xi)*(py-yi)/(yj-yi)+xi)inside=!inside}
    if(inside&&(!hit||(f.ps||0)>(hit.ps||0)))hit=f}return hit}

/* ---------- object card: probabilities, predictors, history ---------- */
const psCard=document.getElementById('psCard');
function psOpen(f){OBS.sel={id:f.id};psCardUpdate();psCard.hidden=false;psCard.focus({preventScroll:true});mapDirty.lines=1;sched()}
function psClose(){OBS.sel=null;if(psCard)psCard.hidden=true;mapDirty.lines=1;sched()}
function psTrack(id){if(OBS.tracks.has(id))return OBS.tracks.get(id);
  if(SRC.mode==='synthetic'){const rows=[];for(let t=Math.max(0,S.t-6);t<=Math.min(NT-1,S.t+6)&&STEPS[t]<=SYN_OBS_HOURS;t++){const d=synPS(t),f=d.features.find(q=>q.id===id);if(f)rows.push({valid:vt(t).toISOString(),...f})}OBS.tracks.set(id,rows);return rows}
  OBS.tracks.set(id,undefined);getJSON(`${API}/probsevere/track?id=${enc(id)}`).then(js=>OBS.tracks.set(id,js.track)).catch(()=>OBS.tracks.set(id,[])).finally(()=>psCardUpdate());return undefined}
function spark(rows){if(!rows||rows.length<2)return'<p class="pslow">History needs two or more stored times.</p>';
  const W=260,H=70,t0=Date.parse(rows[0].valid),t1=Date.parse(rows[rows.length-1].valid)||t0+1,X=t=>6+(Date.parse(t)-t0)/(t1-t0||1)*(W-12),Y=v=>H-6-(v||0)/100*(H-14);
  const line=(k,c)=>`<polyline fill="none" stroke="${c}" stroke-width="${k==='ps'?2.2:1.4}" points="${rows.map(r=>`${X(r.valid).toFixed(1)},${Y(r[k]).toFixed(1)}`).join(' ')}"/>`;
  const now=rows.findIndex(r=>Math.abs(Date.parse(r.valid)-vt(S.t))<OBS_TOL*6e4);
  return`<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="Probability history for this storm object">
    <line x1="6" x2="${W-6}" y1="${Y(50)}" y2="${Y(50)}" stroke="rgba(255,255,255,.15)" stroke-dasharray="3 3"/>${line('tor','#c084fc')}${line('wind','#60a5fa')}${line('hail','#34d399')}${line('ps','#ff4d8d')}
    ${now>=0?`<line x1="${X(rows[now].valid)}" x2="${X(rows[now].valid)}" y1="4" y2="${H-4}" stroke="#fff" stroke-width="1"/>`:''}</svg>
    <div class="pskey"><span style="--c:#ff4d8d">Any</span><span style="--c:#34d399">Hail</span><span style="--c:#60a5fa">Wind</span><span style="--c:#c084fc">Tor</span><span>${new Date(rows[0].valid).toISOString().slice(11,16)}–${new Date(rows[rows.length-1].valid).toISOString().slice(11,16)}Z</span></div>`}
function psCardUpdate(){if(!OBS.sel||!psCard)return;const d=psAt(S.t),f=d&&d.features?d.features.find(q=>q.id===OBS.sel.id):null,esc=s=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  const bar=(lab,v,c)=>`<div class="psbar"><span>${lab}</span><i><b style="width:${clamp(v||0,0,100)}%;background:${c}"></b></i><em>${v==null?'—':Math.round(v)+'%'}</em></div>`;
  let body;
  if(!f)body=`<p class="pslow">Object ${esc(OBS.sel.id)} is not in the ProbSevere file for this time.</p>`;
  else{const[md,ms]=f.u!=null?dirSpd(f.u,f.v):[NaN,NaN],fact=(k,v)=>v==null||v!==v?'':`<div><dt>${k}</dt><dd>${v}</dd></div>`;
    body=bar('Any severe',f.ps,psColor(f.ps||0))+bar('Hail',f.hail,'#34d399')+bar('Wind',f.wind,'#60a5fa')+bar('Tornado',f.tor,'#c084fc')+
      `<dl class="psfacts">${fact('MESH',f.mesh_in!=null?f.mesh_in.toFixed(2)+' in':null)}${fact('Max comp. refl.',f.compref!=null?Math.round(f.compref)+' dBZ':null)}${fact('Max 0–2 km AzShear',f.maxllaz!=null?(f.maxllaz*1000).toFixed(1)+'×10⁻³ s⁻¹':null)}
        ${fact('MLCAPE',f.mlcape!=null?Math.round(f.mlcape)+' J/kg':null)}${fact('Eff. bulk shear',f.ebshear!=null?Math.round(f.ebshear)+' kt':null)}${fact('0–1 km SRH',f.srh01!=null?Math.round(f.srh01)+' m²/s²':null)}
        ${fact('Flash rate',f.flash_rate!=null?Math.round(f.flash_rate)+' /min':null)}${fact('Motion',ms===ms?`${pad(Math.round(md/10)*10%360||360,3)}° ${Math.round(ms*KT)} kt`:null)}${fact('Centre',f.lat!=null?fmtLL(f.lat,f.lon):null)}</dl>`+
      (f.lines&&f.lines.length?`<details><summary>Product lines</summary><pre>${f.lines.map(esc).join('\n')}</pre></details>`:'')}
  const tr=psTrack(OBS.sel.id),src=SRC.mode==='synthetic'?'Synthetic ProbSevere (demo)':'NOAA ProbSevere v3';
  psCard.innerHTML=`<div class="psh"><b>${esc(src)} · object ${esc(OBS.sel.id)}</b><button class="psx" aria-label="Close">×</button></div>${body}<div class="pssub">History${tr===undefined?' (loading…)':''}</div>${tr===undefined?'':spark(tr)}<p class="psnote">Probabilities of severe weather in the next 60 minutes.</p>`;
  psCard.querySelector('.psx').onclick=psClose}
psCard.addEventListener('keydown',e=>{if(e.key==='Escape'){e.stopPropagation();psClose()}});
subscribe(ch=>{if(ch.t&&OBS.sel)psCardUpdate()});
window.__wxObs={OBS,psAt,obsGrid,obsStatus,proj:(lo,la)=>proj(lo,la)}; // for tests
