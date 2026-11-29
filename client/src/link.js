/* ================= LINKED WINDOWS =================
   Several browser windows on one machine work as one console. Each window holds its own copy of the
   shared cursor (X Y Z T) and data source; changes go out on a BroadcastChannel and every linked window
   applies them. Level and time travel as physical values (hPa, valid time), not indices.
     ?view=map,skewt   show only those widgets, full window (a "pop-out")
     ?layer=mrms       start the map on a layer
     ?link=<group>     channel group (default "main"); windows in other groups ignore each other
   Pop-out: the ⧉ button on a widget opens it in its own window and hides it here; "Bring back" docks it.
   Layouts: presets or saved arrangements open windows on specific monitors (Window Management API,
   where the browser has it; otherwise windows are tiled on this screen).
   Data: each window fetches what it shows; API responses are HTTP-cacheable, so windows share them. */
const QS=new URLSearchParams(location.search);
const VIEWS={map:'Map',globe:'Globe',skewt:'Skew-T',meteogram:'Meteogram',scene:'3D scene'};
const WIN={id:Math.random().toString(36).slice(2,10),group:QS.get('link')||'main',views:(QS.get('view')||'').split(',').filter(v=>VIEWS[v]),
  linked:QS.get('linked')!=='0',popped:new Map(),peers:new Map(),ch:null,gotSnap:false,seq:0};
const LAYOUT_KEY='wxcontrol.layouts';

/* ---------- channel ---------- */
function linkPost(msg){if(!WIN.ch)return;msg.from=WIN.id;msg.seq=++WIN.seq;try{WIN.ch.postMessage(msg)}catch(e){}}
function linkState(){return{lat:S.lat,lon:S.lon,p:S.z?PL[S.z-1]:0,valid:vt(S.t).getTime()}}
function linkSource(){return{mode:SRC.mode,model:SRC.model,run:SRC.run,syn:SRC.syn||'conus'}}
let linkTimer=0;
function linkSend(){if(!WIN.linked||linkTimer)return;linkTimer=setTimeout(()=>{linkTimer=0;linkPost({t:'state',...linkState()})},16)} // coalesce drags to ~60/s
function applyLinkState(m){
  const patch={lat:m.lat,lon:m.lon};
  if(m.p===0)patch.z=0;else{const i=PL.indexOf(m.p);patch.z=i>=0?i+1:1+PL.reduce((b,p,k)=>Math.abs(p-m.p)<Math.abs(PL[b]-m.p)?k:b,0)}
  let best=0,bd=Infinity;for(let t=0;t<NT;t++){const d=Math.abs(vt(t).getTime()-m.valid);if(d<bd){bd=d;best=t}}patch.t=best;
  setState(patch,'link')}
function applyLinkSource(m,then){
  const same=m.mode===SRC.mode&&(m.mode==='synthetic'?(m.syn||'conus')===(SRC.syn||'conus'):m.model===SRC.model&&m.run===SRC.run);
  if(same){then&&then();return}
  if(m.mode==='synthetic'){SRC.mode='synthetic';SRC.model=null;SRC.syn=m.syn||'conus';selM.value=SRC.syn==='global'?'synthetic:global':'synthetic';fillRuns();applySource();then&&then();return}
  // remote: wait for this window's catalog (a fresh pop-out may still be loading it)
  let tries=0;const go=()=>{const mm=(SRC.cat||[]).find(x=>x.id===m.model);
    if(!mm){if(++tries<60)return setTimeout(go,250);setStatus(`Linked windows use ${m.model}, which this window can't find`);return}
    SRC.mode='remote';SRC.model=m.model;SRC.run=mm.runs.some(r=>r.run===m.run)?m.run:mm.runs[0].run;selM.value=SRC.model;fillRuns();selR.value=SRC.run;applySource();then&&then()};
  go()}
function linkReceive(m){if(!m||m.from===WIN.id)return;
  if(m.t!=='here')WIN.peers.set(m.from,{views:m.views||WIN.peers.get(m.from)?.views||[],seen:Date.now()});
  switch(m.t){
    case'hello':linkPost({t:'snap',to:m.from,views:WIN.views,state:linkState(),source:linkSource()});linkBadge();break;
    case'snap':if(m.to!==WIN.id||WIN.gotSnap||!WIN.linked)return;WIN.gotSnap=true;applyLinkSource(m.source,()=>applyLinkState(m.state));break;
    case'state':if(WIN.linked)applyLinkState(m);break;
    case'source':if(WIN.linked)applyLinkSource(m.source,()=>m.state&&applyLinkState(m.state));break;
    case'bye':WIN.peers.delete(m.from);for(const[v,id]of WIN.popped)if(id===m.from)dock(v,false);linkBadge();break;
    case'close':if(m.to===WIN.id)window.close();break;
    case'where':linkPost({t:'here',to:m.from,views:WIN.views.length?WIN.views:Object.keys(VIEWS).filter(v=>!WIN.popped.has(v)),layer,linked:WIN.linked,
      x:window.screenX,y:window.screenY,w:window.outerWidth,h:window.outerHeight});break;
    case'here':if(m.to===WIN.id&&WIN.collect)WIN.collect.push(m);break}}
function linkStart(){
  if('BroadcastChannel' in window){WIN.ch=new BroadcastChannel('wxcontrol:'+WIN.group);WIN.ch.onmessage=e=>linkReceive(e.data)}
  else{ // fallback: storage events between windows of this origin
    WIN.ch={postMessage:m=>{try{localStorage.setItem('wxcontrol:link:'+WIN.group,JSON.stringify(m));localStorage.removeItem('wxcontrol:link:'+WIN.group)}catch(e){}}};
    addEventListener('storage',e=>{if(e.key==='wxcontrol:link:'+WIN.group&&e.newValue)linkReceive(JSON.parse(e.newValue))})}
  subscribe((ch,src)=>{if(src!=='link'&&src!=='source')linkSend()});
  selM.addEventListener('change',linkSourceChanged);selR.addEventListener('change',linkSourceChanged); // user changes only (programmatic ones fire no event)
  addEventListener('pagehide',()=>linkPost({t:'bye',views:WIN.views}));
  linkPost({t:'hello',views:WIN.views});
  setInterval(()=>{for(const[id,p]of WIN.peers)if(Date.now()-p.seen>120000)WIN.peers.delete(id);linkBadge()},30000)}
function linkSourceChanged(){if(WIN.linked)linkPost({t:'source',source:linkSource(),state:linkState()})}

/* ---------- views: solo windows, pop-out, dock ---------- */
const viewEls=v=>[...document.querySelectorAll(`[data-view="${v}"]`)];
function showViews(){
  const solo=WIN.views.length>0;document.body.classList.toggle('solo',solo);
  for(const v in VIEWS){const on=solo?WIN.views.includes(v):!WIN.popped.has(v);for(const el of viewEls(v))el.hidden=!on}
  const lower=document.querySelector('section.lower');lower.hidden=[...lower.children].every(c=>c.hidden);lower.classList.toggle('one',[...lower.children].filter(c=>!c.hidden).length===1);
  document.body.classList.toggle('solo-many',solo&&WIN.views.length>1);
  document.title=solo?`${WIN.views.map(v=>VIEWS[v]).join(' + ')} · Wx`:'Wx Analysis Console';
  poppedBar();const hdr=()=>document.body.style.setProperty('--hdr',(document.querySelector('header.top').offsetHeight+(document.getElementById('popped').hidden?0:document.getElementById('popped').offsetHeight))+'px');hdr();requestAnimationFrame(()=>{hdr();dispatchEvent(new Event('resize'))})}
function viewURL(views,extra={}){const q=new URLSearchParams({view:views.join(','),...(WIN.group!=='main'?{link:WIN.group}:{}),...extra});return location.pathname+'?'+q}
function popOut(v,feat){const w=window.open(viewURL([v],v==='map'?{layer}:{}),'wx-'+v+'-'+WIN.id,feat||`popup,width=${v==='map'?1280:900},height=${v==='map'?820:760}`);
  if(!w){setStatus('The browser blocked the new window. Allow pop-ups for this site and try again.');return null}
  WIN.popped.set(v,null);showViews();
  // the new window says hello with its views; remember its id so Bring back and its closing can find it
  const onHello=e=>{const m=e.data;if(m&&m.t==='hello'&&m.views&&m.views.length===1&&m.views[0]===v&&WIN.popped.get(v)===null){WIN.popped.set(v,m.from);WIN.ch.removeEventListener('message',onHello)}};
  if(WIN.ch.addEventListener)WIN.ch.addEventListener('message',onHello);
  const poll=setInterval(()=>{if(w.closed){clearInterval(poll);if(WIN.popped.has(v))dock(v,false)}},1000); // closed without saying bye
  return w}
function dock(v,closeIt=true){const id=WIN.popped.get(v);if(closeIt&&id)linkPost({t:'close',to:id});WIN.popped.delete(v);showViews()}
function poppedBar(){const el=document.getElementById('popped');if(!el)return;
  el.innerHTML=[...WIN.popped.keys()].map(v=>`<span class="pchip">${VIEWS[v]} is in another window <button class="btn sm" data-dock="${v}">Bring back</button></span>`).join('');el.hidden=!WIN.popped.size}
function linkBadge(){const b=document.getElementById('linkBtn');if(!b)return;const n=WIN.peers.size;
  b.setAttribute('aria-pressed',WIN.linked);b.textContent=WIN.linked?(n?`Linked · ${n+1} windows`:'Linked'):'Unlinked';
  b.title=WIN.linked?'This window follows and drives the shared X Y Z T and data source. Click to hold this window where it is.':'This window ignores the others. Click to link it again (it jumps to the shared state).'}

/* ---------- layouts (Window Management API) ---------- */
const PRESETS={
  'Map | Soundings':[{views:['map']},{views:['skewt','meteogram']}],
  'Ops: map, soundings, radar, globe':[{views:['map']},{views:['skewt','meteogram']},{views:['map'],layer:'mrms'},{views:['globe','scene']}],
  'Map | Globe + 3D':[{views:['map']},{views:['globe','scene']}],
};
const savedLayouts=()=>{try{return JSON.parse(localStorage.getItem(LAYOUT_KEY)||'{}')}catch(e){return{}}};
async function screensFor(n){ // screen rectangles to place n windows on, left to right
  if('getScreenDetails' in window){try{const d=await window.getScreenDetails();const sc=[...d.screens].sort((a,b)=>a.availLeft-b.availLeft||a.availTop-b.availTop);
    return Array.from({length:n},(_,i)=>{const s=sc[i%sc.length],k=Math.floor(i/sc.length),split=Math.ceil(n/sc.length);return{x:s.availLeft+k*s.availWidth/split,y:s.availTop,w:s.availWidth/split,h:s.availHeight,multi:sc.length>1}})}catch(e){}}
  const W=screen.availWidth,H=screen.availHeight,x0=screen.availLeft||0,y0=screen.availTop||0,cols=Math.min(n,2),rows=Math.ceil(n/cols); // one screen: tile it
  return Array.from({length:n},(_,i)=>({x:x0+(i%cols)*W/cols,y:y0+Math.floor(i/cols)*H/rows,w:W/cols,h:H/rows,multi:false}))}
async function openLayout(slots,absolute){
  const rects=absolute?slots.map(s=>({x:s.x,y:s.y,w:s.w,h:s.h})):await screensFor(slots.length),blocked=[];
  for(const[i,s]of slots.entries()){
    if(i===0&&!absolute){WIN.views=s.views.slice();history.replaceState(null,'',viewURL(WIN.views));showViews();if(s.layer)document.querySelector(`[data-l="${s.layer}"]`)?.click();continue} // this window takes the first slot
    const r=rects[i],feat=`popup,left=${Math.round(r.x)},top=${Math.round(r.y)},width=${Math.round(r.w)},height=${Math.round(r.h)}`,url=viewURL(s.views,s.layer?{layer:s.layer}:{});
    const w=window.open(url,'wx-layout-'+i+'-'+WIN.id,feat);if(!w)blocked.push({url,feat,label:s.views.map(v=>VIEWS[v]).join(' + ')+(s.layer?` (${LAYERS[s.layer]?.name||s.layer})`:'')})}
  layoutMenu(false);
  if(blocked.length){const el=document.getElementById('popped');el.hidden=false;
    el.innerHTML='<span class="pchip">The browser allowed only some windows. Open the rest:</span>'+blocked.map((b,k)=>`<button class="btn sm" data-open="${k}">${b.label}</button>`).join('');
    el.querySelectorAll('[data-open]').forEach(btn=>btn.onclick=()=>{const b=blocked[+btn.dataset.open];if(window.open(b.url,'_blank',b.feat))btn.remove()})}}
async function saveLayout(){const name=prompt('Name this layout');if(!name)return;
  WIN.collect=[];linkPost({t:'where'});await new Promise(r=>setTimeout(r,400));
  const me={views:WIN.views.length?WIN.views:Object.keys(VIEWS).filter(v=>!WIN.popped.has(v)),layer,x:screenX,y:screenY,w:outerWidth,h:outerHeight};
  const all=[me,...WIN.collect.map(m=>({views:m.views,layer:m.layer,x:m.x,y:m.y,w:m.w,h:m.h}))];WIN.collect=null;
  const L=savedLayouts();L[name]=all;localStorage.setItem(LAYOUT_KEY,JSON.stringify(L));setStatus(`Saved layout "${name}" (${all.length} windows)`);layoutMenu(false)}
function closeOthers(){for(const id of WIN.peers.keys())linkPost({t:'close',to:id});WIN.popped.clear();WIN.views=[];history.replaceState(null,'',location.pathname);showViews();layoutMenu(false)}
function layoutMenu(open){const m=document.getElementById('layoutMenu'),b=document.getElementById('layoutBtn');open=open??m.hidden;m.hidden=!open;b.setAttribute('aria-expanded',open);if(!open)return;
  const saved=savedLayouts(),wm='getScreenDetails' in window;
  m.innerHTML=`<div class="lmh">Presets</div>${Object.keys(PRESETS).map(k=>`<button data-preset="${k}">${k}</button>`).join('')}
    ${Object.keys(saved).length?`<div class="lmh">Saved</div>${Object.keys(saved).map(k=>`<div class="lmrow"><button data-saved="${k.replace(/"/g,'&quot;')}">${k.replace(/</g,'&lt;')}</button><button class="lmx" data-del="${k.replace(/"/g,'&quot;')}" aria-label="Delete ${k.replace(/"/g,'&quot;')}">×</button></div>`).join('')}`:''}
    <div class="lmh">This arrangement</div><button data-act="save">Save current windows as a layout…</button><button data-act="close">Close the other windows</button>
    <p class="lmnote">${wm?'Windows open on separate monitors when the browser grants window management.':'This browser can’t place windows on other monitors, so layouts tile this screen.'}</p>`;
  m.querySelectorAll('[data-preset]').forEach(x=>x.onclick=()=>openLayout(PRESETS[x.dataset.preset],false));
  m.querySelectorAll('[data-saved]').forEach(x=>x.onclick=()=>{const L=savedLayouts()[x.dataset.saved];WIN.views=L[0].views.slice();showViews();openLayout(L,true)});
  m.querySelectorAll('[data-del]').forEach(x=>x.onclick=()=>{const L=savedLayouts();delete L[x.dataset.del];localStorage.setItem(LAYOUT_KEY,JSON.stringify(L));layoutMenu(true)});
  m.querySelector('[data-act=save]').onclick=saveLayout;m.querySelector('[data-act=close]').onclick=closeOthers}

/* ---------- wiring ---------- */
for(const v in VIEWS)for(const el of viewEls(v)){const host=el.querySelector('.ch .ctl')||el.querySelector('.ch')||el;
  const b=document.createElement('button');b.className='btn sm popbtn';b.type='button';b.dataset.pop=v;b.title=`Open the ${VIEWS[v]} in its own window`;b.setAttribute('aria-label',b.title);b.textContent='⧉';
  if(v==='map'){b.classList.add('ov','mappop');el.appendChild(b)}else{let c=el.querySelector('.ch .ctl');if(!c){c=document.createElement('div');c.className='ctl';el.querySelector('.ch').appendChild(c)}c.appendChild(b)}}
document.addEventListener('click',e=>{const p=e.target.closest('[data-pop]');if(p){e.preventDefault();e.stopPropagation();if(WIN.views.length)return;popOut(p.dataset.pop);return}
  const d=e.target.closest('[data-dock]');if(d){dock(d.dataset.dock);return}
  if(e.target.closest('#linkBtn')){WIN.linked=!WIN.linked;linkBadge();if(WIN.linked){WIN.gotSnap=false;linkPost({t:'hello',views:WIN.views})}return}
  if(e.target.closest('#layoutBtn')){layoutMenu();return}
  if(e.target.closest('#dockSelf')){linkPost({t:'bye',views:WIN.views});window.close();return}
  if(!e.target.closest('#layoutMenu'))layoutMenu(false)},true);
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!document.getElementById('layoutMenu').hidden){layoutMenu(false);document.getElementById('layoutBtn').focus()}});
document.getElementById('dockSelf').hidden=!(WIN.views.length&&window.opener);
if(QS.get('layer')&&LAYERS[QS.get('layer')])requestAnimationFrame(()=>document.querySelector(`[data-l="${QS.get('layer')}"]`)?.click());
showViews();linkStart();linkBadge();
addEventListener('resize',()=>{if(WIN.views.length)document.body.style.setProperty('--hdr',document.querySelector('header.top').offsetHeight+'px')});
window.__wxLink={WIN,popOut,dock,openLayout,PRESETS,linkState};
