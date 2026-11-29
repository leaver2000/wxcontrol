/* ================= GLOBE: a Three.js Earth that is also a controller =================
   The globe shows the map's field and products for the current level and time, wrapped on a sphere,
   with day and night from the sun-elevation grid (torch_spa on the server, or the same NOAA equations
   in the browser for the synthetic model). It drives the shared state directly:
     surface  click            -> Y X     (drag to rotate, wheel or pinch to zoom)
     stalk    drag the handle  -> Z       (a vertical level scale standing on the selected point)
     bezel    drag the ring    -> T       (forecast hours around the globe, days marked)
   Keys (globe focused): arrows rotate · + − zoom · PgUp PgDn level · [ ] time · Enter picks the centre · Home flies to the point. */
const glFig=document.getElementById('globeFig'),glMsg=document.getElementById('glMsg'),glBez=document.getElementById('glBezel'),glRead=document.getElementById('glRead'),glTag=document.getElementById('glTag'),glSun=document.getElementById('glSun');
const GL={ready:false,visible:true,clon:-95,clat:30,dist:3.1,vx:0,vy:0,fly:null,dirty:true,texKey:'',sunKey:'',hover:null,fov:32,drag:null};
const RE=6371000,EXAG=120,TW=2048,TH=1024; // exaggeration of the level stalk; texture size
const altR=z=>1+z/RE*EXAG;
let threeMod=null;const getThree=()=>threeMod||(threeMod=loadThree());
function llv(T,lat,lon,r=1){const a=lat*D2R,b=lon*D2R;return new T.Vector3(r*Math.cos(a)*Math.sin(b),r*Math.sin(a),r*Math.cos(a)*Math.cos(b))}
const vll=v=>{const r=v.length();return[Math.asin(v.y/r)/D2R,Math.atan2(v.x,v.z)/D2R]};
// sun elevation, deg, on a 1° grid (lat -89.5..89.5 rows, lon -179.5..179.5 cols) -> bytes for a texture
function sunGridLocal(date){const out=new Uint8Array(360*180);for(let j=0;j<180;j++)for(let i=0;i<360;i++)out[j*360+i]=clamp(Math.round((sunPos(date,-89.5+j,-179.5+i).el+90)/180*255),0,255);return out}
async function sunGridServer(date){const js=await getJSON(`${API}/solar?valid=${enc(date.toISOString())}&res=1&bands=el`,8000),el=b64f32(js.bands.el),out=new Uint8Array(el.length);
  for(let k=0;k<el.length;k++)out[k]=clamp(Math.round((el[k]+90)/180*255),0,255);return{bytes:out,engine:js.engine,sub:js.subsolar}}

async function initGlobe(){
  const T=await getThree();GL.T=T;
  const cv=document.getElementById('cGlobe'),R=new T.WebGLRenderer({canvas:cv,antialias:true,alpha:true});R.setPixelRatio(Math.min(devicePixelRatio||1,2));
  const scene=new T.Scene(),cam=new T.PerspectiveCamera(GL.fov,1,0.01,100);
  // textures: land mask (world, 1°), field + products (canvas), sun elevation (1°)
  const land=new Uint8Array(361*181);for(let k=0;k<land.length;k++)land[k]=LANDW[k]*255;
  const landTex=new T.DataTexture(land,361,181,T.RedFormat,T.UnsignedByteType);landTex.magFilter=landTex.minFilter=T.LinearFilter;landTex.needsUpdate=true;
  const fc=document.createElement('canvas');fc.width=TW;fc.height=TH;const fieldTex=new T.CanvasTexture(fc);fieldTex.generateMipmaps=false;fieldTex.minFilter=T.LinearFilter;fieldTex.colorSpace=T.NoColorSpace; // raw sRGB bytes straight through: this ShaderMaterial writes display values
  const sunTex=new T.DataTexture(new Uint8Array(360*180).fill(200),360,180,T.RedFormat,T.UnsignedByteType);sunTex.magFilter=sunTex.minFilter=T.LinearFilter;sunTex.needsUpdate=true;
  const U={landT:{value:landTex},fieldT:{value:fieldTex},sunT:{value:sunTex},night:{value:1}};
  const earth=new T.Mesh(new T.SphereGeometry(1,192,96),new T.ShaderMaterial({uniforms:U,
    vertexShader:'varying vec3 vP;varying vec3 vN;varying vec3 vV;void main(){vP=position;vec4 w=modelMatrix*vec4(position,1.);vN=normalize(mat3(modelMatrix)*normal);vV=normalize(cameraPosition-w.xyz);gl_Position=projectionMatrix*viewMatrix*w;}',
    fragmentShader:`uniform sampler2D landT,fieldT,sunT;uniform float night;varying vec3 vP;varying vec3 vN;varying vec3 vV;
      void main(){vec3 p=normalize(vP);float lat=asin(clamp(p.y,-1.,1.)),lon=atan(p.x,p.z);vec2 uv=vec2((lon+3.14159265)/6.2831853,(lat+1.5707963)/3.1415926);
        float l=texture2D(landT,uv).r;vec3 base=mix(vec3(.035,.07,.115),vec3(.16,.18,.16),smoothstep(.35,.65,l));
        vec4 f=texture2D(fieldT,vec2(uv.x,uv.y));vec3 c=mix(base,f.rgb,f.a);
        float el=texture2D(sunT,uv).r*180.-90.,day=smoothstep(-7.,1.,el);
        c*=mix(mix(1.,.6,night),1.,day);c=mix(c,c*vec3(.75,.82,1.1),(1.-day)*night*.6);
        c+=vec3(1.,.55,.25)*.045*night*(1.-abs(el)/7.)*step(abs(el),7.);
        float mu=max(dot(vN,vV),0.);c*=.82+.18*mu;gl_FragColor=vec4(c,1.);}`}));
  scene.add(earth);
  // atmosphere rim
  const halo=new T.Mesh(new T.SphereGeometry(1.045,96,48),new T.ShaderMaterial({side:T.BackSide,transparent:true,depthWrite:false,blending:T.AdditiveBlending,
    vertexShader:'varying vec3 vN;varying vec3 vV;void main(){vec4 w=modelMatrix*vec4(position,1.);vN=normalize(mat3(modelMatrix)*normal);vV=normalize(cameraPosition-w.xyz);gl_Position=projectionMatrix*viewMatrix*w;}',
    fragmentShader:'varying vec3 vN;varying vec3 vV;void main(){float r=pow(1.-abs(dot(vN,vV)),3.);gl_FragColor=vec4(vec3(.35,.6,1.)*r*1.3,r);}'}));
  scene.add(halo);
  {const r=rng(5),p=new Float32Array(1800*3);for(let i=0;i<1800;i++){const u=r()*2-1,a=r()*6.283,s=Math.sqrt(1-u*u);p.set([s*Math.cos(a)*40,u*40,s*Math.sin(a)*40],i*3)}
    const g=new T.BufferGeometry();g.setAttribute('position',new T.BufferAttribute(p,3));scene.add(new T.Points(g,new T.PointsMaterial({color:0x9fb3c8,size:1.2,sizeAttenuation:false})))}
  // basemap lines just above the surface
  const lineSet=(sets,color,opacity,r)=>{const pos=[];for(const ln of sets)for(let i=1;i<ln.length;i++){const a=ln[i-1],b=ln[i];if(Math.abs(a[0]-b[0])>90)continue;pos.push(...llv(T,a[1],a[0],r).toArray(),...llv(T,b[1],b[0],r).toArray())}
    const g=new T.BufferGeometry();g.setAttribute('position',new T.Float32BufferAttribute(pos,3));return new T.LineSegments(g,new T.LineBasicMaterial({color,transparent:true,opacity,depthWrite:false}))};
  scene.add(lineSet(decodedW[0],0xffffff,.55,1.0012),lineSet(decodedW[1],0xffffff,.22,1.0012),lineSet(decoded[2],0xffffff,.14,1.0012));
  const grat=[];for(let lo=-180;lo<180;lo+=30){const l=[];for(let la=-90;la<=90;la+=3)l.push([lo,la]);grat.push(l)}for(let la=-60;la<=60;la+=30){const l=[];for(let lo=-180;lo<=180;lo+=3)l.push([lo,la]);grat.push(l)}
  scene.add(lineSet(grat,0x8fb0cc,.08,1.0008));
  // selected point: surface dot, level stalk with ticks, draggable handle, domain outline
  const mk=new T.Group();scene.add(mk);
  const dot=new T.Mesh(new T.SphereGeometry(.009,16,12),new T.MeshBasicMaterial({color:0xff2e7e}));
  const stalkG=new T.BufferGeometry(),stalk=new T.Line(stalkG,new T.LineBasicMaterial({color:0xff8ab4,transparent:true,opacity:.9}));
  const tickG=new T.BufferGeometry(),ticks=new T.Points(tickG,new T.PointsMaterial({color:0xffd0e2,size:4,sizeAttenuation:false}));
  const handle=new T.Mesh(new T.SphereGeometry(.016,20,14),new T.MeshBasicMaterial({color:0xff2e7e}));
  const ring=new T.Mesh(new T.TorusGeometry(.032,.004,8,40),new T.MeshBasicMaterial({color:0xffffff,transparent:true,opacity:.85}));
  mk.add(dot,stalk,ticks,handle,ring);
  const domLine=new T.LineLoop(new T.BufferGeometry(),new T.LineBasicMaterial({color:0xffffff,transparent:true,opacity:.35}));scene.add(domLine);
  Object.assign(GL,{R,scene,cam,earth,U,fc,fieldTex,sunTex,mk,dot,stalk,stalkG,ticks,tickG,handle,ring,domLine,ray:new T.Raycaster(),ready:true});
  bindGlobe();new ResizeObserver(()=>{resizeGlobe();GL.dirty=true}).observe(glFig);
  new IntersectionObserver(en=>{GL.visible=en[0].isIntersecting;if(GL.visible){GL.dirty=true;kickGlobe()}}).observe(glFig);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden){GL.dirty=true;kickGlobe()}});
  resizeGlobe();glMsg.hidden=true;GL.clon=S.lon;GL.dist=DOM.lon1-DOM.lon0>300||GL.W<700?fitDist():Math.max(1.6,fitDist()*0.78);GL.clat=clamp(S.lat-VIEW_OFF*Math.min(1,GL.dist-1),-60,60);kickGlobe()}

function resizeGlobe(){if(!GL.ready)return;const r=glFig.getBoundingClientRect();GL.W=r.width;GL.H=r.height;GL.R.setSize(r.width,r.height,false);GL.cam.aspect=r.width/Math.max(1,r.height);GL.cam.updateProjectionMatrix();glBez.setAttribute('viewBox',`0 0 ${r.width} ${r.height}`)}
function placeCamera(){const T=GL.T,c=llv(T,GL.clat,GL.clon,GL.dist);GL.cam.position.copy(c);GL.cam.up.set(0,1,0);GL.cam.lookAt(0,0,0)}
// screen radius of the globe disk (px)
// camera distance that makes the globe's disk a given share of the smaller viewport side, leaving room for the bezel
const fitDist=(share=0.74)=>{const x=share*Math.min(GL.W,GL.H)/GL.H*Math.tan(GL.fov*D2R/2);return clamp(1/Math.sin(Math.atan(x)),1.12,8)};
const VIEW_OFF=9; // frame the selected point a little north of centre so its level stalk stands up in perspective
const discR=()=>Math.tan(Math.asin(1/GL.dist))/Math.tan(GL.fov*D2R/2)*GL.H/2;
const toScreen=v=>{const p=v.clone().project(GL.cam);return[(p.x+1)/2*GL.W,(1-p.y)/2*GL.H,p.z]};
function facing(lat,lon){return llv(GL.T,lat,lon).dot(GL.cam.position.clone().normalize())>0.12}

/* ---- texture: field + products painted with the map's own rasteriser, equirectangular ---- */
const EQP={proj:(lo,la)=>[(lo+180)/360*TW,(90-la)/180*TH],W:TW,H:TH};
function paintTexture(Gd){
  const x=GL.fc.getContext('2d');x.clearRect(0,0,TW,TH);const g=Gd.g;
  // only the pixels the grid covers (a CONUS grid is a small patch of the texture)
  const glob=g.dlon*g.nx>=359,i0=glob?0:Math.max(0,Math.floor((g.lon0+180)/360*TW)),i1=glob?TW:Math.min(TW,Math.ceil((g.lon0+(g.nx-1)*g.dlon+180)/360*TW));
  const j0=Math.max(0,Math.floor((90-(g.lat0+(g.ny-1)*g.dlat))/180*TH)),j1=Math.min(TH,Math.ceil((90-g.lat0)/180*TH));
  const w=i1-i0,h=j1-j0;if(w<=0||h<=0)return;
  const lonOf=i=>-180+(i0+i+.5)*360/TW,latOf=j=>90-(j0+j+.5)*180/TH;
  const keep=G;G=Gd;
  try{
    const Gf=fieldGridFor(Gd,S.t);
    if(Gf&&Gf!==Gd){ // observed layer: paint over the observation grid's own footprint
      const og=Gf.g,oi0=Math.max(0,Math.floor((og.lon0+180)/360*TW)),oi1=Math.min(TW,Math.ceil((og.lon0+(og.nx-1)*og.dlon+180)/360*TW)),oj0=Math.max(0,Math.floor((90-(og.lat0+(og.ny-1)*og.dlat))/180*TH)),oj1=Math.min(TH,Math.ceil((90-og.lat0)/180*TH));
      if(oi1>oi0&&oj1>oj0)x.putImageData(rasterField(Gf,x,oi1-oi0,oj1-oj0,i=>-180+(oi0+i+.5)*360/TW,j=>90-(oj0+j+.5)*180/TH,0),oi0,oj0)}
    else if(Gf)x.putImageData(rasterField(Gd,x,w,h,lonOf,latOf,0),i0,j0);
    const o=ov(),fills=rasterFills(Gd,x,o,w,h,lonOf,latOf);
    if(fills){const t=paintTexture.tmp||(paintTexture.tmp=document.createElement('canvas'));t.width=w;t.height=h;t.getContext('2d').putImageData(fills,0,0);x.drawImage(t,i0,j0)}
    x.save();x.lineJoin='round';drawProducts(x,o,EQP);x.restore();if(OBS.on)drawProbSevere(x,EQP);
  }finally{G=keep}
  GL.fieldTex.needsUpdate=true}

function updateMarker(){const T=GL.T,lat=S.lat,lon=S.lon,n=llv(T,lat,lon).normalize();
  const top=altR(zstd(PL[PL.length-1])*1.04),pts=[n.clone(),n.clone().multiplyScalar(top)];GL.stalkG.setFromPoints(pts);
  GL.tickG.setFromPoints(PL.map(p=>n.clone().multiplyScalar(altR(zstd(p)))));
  GL.dot.position.copy(n);const hr=S.z?altR(zstd(PL[S.z-1])):1.003;GL.handle.position.copy(n).multiplyScalar(hr);
  GL.ring.position.copy(GL.handle.position);GL.ring.lookAt(n.clone().multiplyScalar(5));
  const isG=DOM.lon1-DOM.lon0>300;GL.domLine.visible=!isG;
  if(!isG){const d=[],L0=DOM.lon0,L1=DOM.lon1,A0=DOM.lat0,A1=DOM.lat1;for(let lo=L0;lo<=L1;lo+=1)d.push(llv(T,A0,lo,1.001));for(let la=A0;la<=A1;la+=1)d.push(llv(T,la,L1,1.001));for(let lo=L1;lo>=L0;lo-=1)d.push(llv(T,A1,lo,1.001));for(let la=A1;la>=A0;la-=1)d.push(llv(T,la,L0,1.001));GL.domLine.geometry.setFromPoints(d)}}

async function updateSun(){const date=vt(S.t),key=date.getTime()+'|'+SRC.mode;if(key===GL.sunKey)return;GL.sunKey=key;
  let bytes=null,label='Day and night: sun computed in the browser (NOAA equations)';
  if(SRC.mode!=='synthetic'){try{const r=await sunGridServer(date);if(GL.sunKey!==key)return;bytes=r.bytes;label=`Day and night: ${r.engine==='torch_spa'?'torch_spa':'NumPy'} on the server · subsolar ${fmtLL(r.sub.lat,r.sub.lon)}`}catch(e){}}
  if(!bytes)bytes=sunGridLocal(date);
  GL.sunTex.image.data.set(bytes);GL.sunTex.needsUpdate=true;glSun.textContent=label;GL.dirty=true}

/* ---- the time bezel (SVG over the canvas) ---- */
const BEZ_A0=-150,BEZ_A1=150; // degrees clockwise from 12 o'clock
function bezelGeom(){const cx=GL.W/2,cy=GL.H/2,r=Math.min(discR()+30,Math.min(GL.W,GL.H)/2-26);return{cx,cy,r}}
const tAng=t=>BEZ_A0+(BEZ_A1-BEZ_A0)*(NT>1?t/(NT-1):0);
const polar=(cx,cy,r,a)=>[cx+r*Math.sin(a*D2R),cy-r*Math.cos(a*D2R)];
function drawBezel(){const{cx,cy,r}=bezelGeom();GL.bez={cx,cy,r};
  const arc=(a0,a1,rr)=>{const[x0,y0]=polar(cx,cy,rr,a0),[x1,y1]=polar(cx,cy,rr,a1);return`M${x0.toFixed(1)} ${y0.toFixed(1)}A${rr} ${rr} 0 ${a1-a0>180?1:0} 1 ${x1.toFixed(1)} ${y1.toFixed(1)}`};
  let s=`<path d="${arc(BEZ_A0,BEZ_A1,r)}" class="track"/><path d="${arc(BEZ_A0,Math.max(BEZ_A0+0.01,tAng(S.t)),r)}" class="done"/>`;
  const every=NT>60?6:NT>24?3:1;
  for(let t=0;t<NT;t++){const d=vt(t),day=d.getUTCHours()===0;if(!day&&t%every&&t!==NT-1)continue;const a=tAng(t),[x0,y0]=polar(cx,cy,r-(day?9:5),a),[x1,y1]=polar(cx,cy,r+(day?9:5),a);
    s+=`<line x1="${x0.toFixed(1)}" y1="${y0.toFixed(1)}" x2="${x1.toFixed(1)}" y2="${y1.toFixed(1)}" class="${day?'tk day':'tk'}"/>`;
    if(day){const[lx,ly]=polar(cx,cy,r+20,a);s+=`<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" class="dl">${DOW[d.getUTCDay()]} ${d.getUTCDate()}</text>`}}
  const[kx,ky]=polar(cx,cy,r,tAng(S.t));
  s+=`<circle cx="${kx.toFixed(1)}" cy="${ky.toFixed(1)}" r="9" class="knob"/>`;
  const[sx,sy]=polar(cx,cy,r,BEZ_A0-9),[ex,ey]=polar(cx,cy,r,BEZ_A1+9);
  s+=`<text x="${sx.toFixed(1)}" y="${sy.toFixed(1)}" class="end">${fT(0)}</text><text x="${ex.toFixed(1)}" y="${ey.toFixed(1)}" class="end">${fT(NT-1)}</text>`;
  if(s!==GL.bezS){glBez.innerHTML=s;GL.bezS=s}
  glBez.setAttribute('aria-valuenow',S.t);glBez.setAttribute('aria-valuemax',NT-1);glBez.setAttribute('aria-valuetext',`${fmtT(S.t)}, ${fT(S.t)}`)}
function bezelT(px,py){const{cx,cy}=GL.bez;let a=Math.atan2(px-cx,-(py-cy))/D2R;a=clamp(a,BEZ_A0,BEZ_A1);return Math.round((a-BEZ_A0)/(BEZ_A1-BEZ_A0)*(NT-1))}

/* ---- picking ---- */
function pickSphere(px,py){const T=GL.T,m=new T.Vector2(px/GL.W*2-1,-(py/GL.H)*2+1);GL.ray.setFromCamera(m,GL.cam);const hit=GL.ray.intersectObject(GL.earth,false)[0];return hit?vll(hit.point):null}
function nearHandle(px,py){if(!GL.mk.visible)return false;const[hx,hy,hz]=toScreen(GL.handle.position);return hz<1&&Math.hypot(px-hx,py-hy)<18&&facing(S.lat,S.lon)}
function stalkZ(px,py){ // closest point on the stalk to the pointer ray -> altitude -> nearest level
  const T=GL.T,m=new T.Vector2(px/GL.W*2-1,-(py/GL.H)*2+1);GL.ray.setFromCamera(m,GL.cam);const o=GL.ray.ray.origin,d=GL.ray.ray.direction,n=llv(T,S.lat,S.lon).normalize();
  // stalk P(s)=n+s·n, ray Q(u)=o+u·d; closest approach: s=(b·e−dn)/(1−b²) with w0=n−o, b=n·d, dn=n·w0, e=d·w0
  const w0=n.clone().sub(o),b=n.dot(d),dn=n.dot(w0),e=d.dot(w0),den=1-b*b;if(Math.abs(den)<1e-6)return S.z;
  const s=(b*e-dn)/den,alt=s*RE/EXAG; // s: height above the surface in globe radii
  if(alt<zstd(PL[0])*0.5)return 0;let best=1,bd=Infinity;PL.forEach((p,i)=>{const q=Math.abs(zstd(p)-alt);if(q<bd){bd=q;best=i+1}});return best}
function readout(ll){if(!ll){glRead.hidden=true;return}const[lat,lon]=ll,Gd=grid(S.z,S.t);let v='';
  if(Gd){const tv=sampleG(Gd,Gd.T,lon,lat),u=sampleG(Gd,Gd.U,lon,lat),vv=sampleG(Gd,Gd.V,lon,lat);if(tv===tv){const[d,sp]=dirSpd(u,vv);v=` · ${tv.toFixed(1)} °C · ${pad(Math.round(d/10)*10%360||360,3)}° ${Math.round(sp*KT)} kt`}}
  glRead.hidden=false;glRead.textContent=`${fmtLL(lat,lon)}${v}${inDom(lat,lon)?'':' · outside the model domain'}`}

function bindGlobe(){
  const fig=glFig,pts=new Map();
  const local=e=>{const r=fig.getBoundingClientRect();return[e.clientX-r.left,e.clientY-r.top]};
  fig.addEventListener('pointerdown',e=>{fig.focus({preventScroll:true});fig.setPointerCapture(e.pointerId);pts.set(e.pointerId,local(e));const[px,py]=local(e);GL.fly=null;GL.vx=GL.vy=0;
    if(pts.size===2){const v=[...pts.values()];GL.drag={mode:'pinch',d0:Math.hypot(v[0][0]-v[1][0],v[0][1]-v[1][1]),dist0:GL.dist};return}
    const rb=GL.bez?Math.hypot(px-GL.bez.cx,py-GL.bez.cy):0;
    if(nearHandle(px,py))GL.drag={mode:'z'};
    else if(GL.bez&&Math.abs(rb-GL.bez.r)<16){GL.drag={mode:'t'};setState({t:bezelT(px,py)},'globe')}
    else GL.drag={mode:'rot',x:px,y:py,lx:px,ly:py,t:performance.now(),moved:false};
    fig.classList.toggle('grab',GL.drag.mode==='rot')});
  fig.addEventListener('pointermove',e=>{const[px,py]=local(e);if(pts.has(e.pointerId))pts.set(e.pointerId,[px,py]);const d=GL.drag;
    if(!d){const h=nearHandle(px,py),rb=GL.bez?Math.abs(Math.hypot(px-GL.bez.cx,py-GL.bez.cy)-GL.bez.r)<16:false;fig.style.cursor=h?'move':rb?'pointer':'grab';readout(pickSphere(px,py));return}
    if(d.mode==='pinch'&&pts.size===2){const v=[...pts.values()];GL.dist=clamp(d.dist0*d.d0/Math.max(1,Math.hypot(v[0][0]-v[1][0],v[0][1]-v[1][1])),1.12,8);GL.dirty=true;return}
    if(d.mode==='z'){const z=stalkZ(px,py);if(z!==S.z)setState({z},'globe');return}
    if(d.mode==='t'){setState({t:bezelT(px,py)},'globe');return}
    if(d.mode==='rot'){const k=degPerPx();if(!d.moved&&Math.hypot(px-d.x,py-d.y)<5)return;d.moved=true;
      const dx=px-d.lx,dy=py-d.ly,now=performance.now(),dt=Math.max(1,now-d.t);GL.clon-=dx*k/Math.max(.25,Math.cos(GL.clat*D2R));GL.clat=clamp(GL.clat+dy*k,-85,85);
      GL.vx=-dx*k/dt;GL.vy=dy*k/dt;d.lx=px;d.ly=py;d.t=now;GL.dirty=true}});
  const end=e=>{const d=GL.drag;pts.delete(e.pointerId);fig.classList.remove('grab');if(!d)return;
    if(d.mode==='rot'&&!d.moved&&e.type==='pointerup'){const ll=pickSphere(...local(e));if(ll){if(inDom(ll[0],ll[1]))setState({lat:+ll[0].toFixed(2),lon:+ll[1].toFixed(2)},'globe');else glFlash('That point is outside the model domain')}}
    if(d.mode==='rot'&&d.moved&&performance.now()-d.t>80)GL.vx=GL.vy=0;
    if(!pts.size)GL.drag=null;GL.dirty=true};
  fig.addEventListener('pointerup',end);fig.addEventListener('pointercancel',end);
  fig.addEventListener('pointerleave',()=>{if(!GL.drag)readout(null)});
  fig.addEventListener('wheel',e=>{e.preventDefault();GL.dist=clamp(GL.dist*Math.exp(e.deltaY*0.0012),1.12,8);GL.fly=null;GL.dirty=true},{passive:false});
  fig.addEventListener('dblclick',e=>{const ll=pickSphere(...local(e));if(ll)flyTo(ll[0],ll[1],Math.max(1.35,GL.dist*0.6))});
  fig.addEventListener('keydown',e=>{let used=true;const st=clamp(degPerPx()*40,0.5,15);
    switch(e.key){case'ArrowLeft':GL.clon-=st;break;case'ArrowRight':GL.clon+=st;break;case'ArrowUp':GL.clat=clamp(GL.clat+st,-85,85);break;case'ArrowDown':GL.clat=clamp(GL.clat-st,-85,85);break;
      case'+':case'=':GL.dist=clamp(GL.dist/1.15,1.12,8);break;case'-':case'_':GL.dist=clamp(GL.dist*1.15,1.12,8);break;
      case'PageUp':setState({z:S.z+1},'globe');break;case'PageDown':setState({z:S.z-1},'globe');break;
      case']':case'.':setState({t:S.t+(e.shiftKey?6:1)},'globe');break;case'[':case',':setState({t:S.t-(e.shiftKey?6:1)},'globe');break;
      case'Enter':{const ll=[GL.clat,((GL.clon+540)%360)-180];if(inDom(ll[0],ll[1]))setState({lat:+ll[0].toFixed(2),lon:+ll[1].toFixed(2)},'globe');else glFlash('The centre is outside the model domain');break}
      case'Home':flyTo(S.lat,S.lon);break;default:used=false}
    if(used){e.preventDefault();GL.fly=null;GL.dirty=true}});
  // the bezel is also usable on its own (keyboard focus lands on the globe; the SVG is for pointer and screen readers)
}
function degPerPx(){return (2*Math.tan(GL.fov*D2R/2)*(GL.dist-1))/GL.H/D2R*0.9}
function glFlash(msg){glTag.textContent=msg;glTag.classList.add('show');clearTimeout(glFlash.t);glFlash.t=setTimeout(()=>glTag.classList.remove('show'),1800)}
function flyTo(lat,lon,dist){const to={lat:clamp(lat-VIEW_OFF*Math.min(1,(dist??GL.dist)-1),-80,80),lon,dist:dist??GL.dist};if(reduceMotion){GL.clat=to.lat;GL.clon=to.lon;GL.dist=to.dist;GL.dirty=true;return}
  let dl=((to.lon-GL.clon)%360+540)%360-180;GL.fly={from:{lat:GL.clat,lon:GL.clon,dist:GL.dist},dl,to,t0:performance.now()};GL.dirty=true;kickGlobe()}

let glLast=0;
const kickGlobe=()=>{if(!GL.raf&&GL.ready&&GL.visible)GL.raf=requestAnimationFrame(frameGlobe)};
function frameGlobe(now){GL.raf=0;if(!GL.ready||!GL.visible||document.hidden)return;const dt=Math.min(.1,(now-(glLast||now))/1000);glLast=now;
  let anim=false;
  if(GL.fly){const f=GL.fly,k=clamp((now-f.t0)/700,0,1),e=k<.5?2*k*k:1-(-2*k+2)**2/2;GL.clat=lerp(f.from.lat,f.to.lat,e);GL.clon=f.from.lon+f.dl*e;GL.dist=lerp(f.from.dist,f.to.dist,e);if(k>=1)GL.fly=null;anim=true;GL.dirty=true}
  else if(!GL.drag&&(Math.abs(GL.vx)+Math.abs(GL.vy))>1e-4&&!reduceMotion){GL.clon+=GL.vx*dt*1000/Math.max(.25,Math.cos(GL.clat*D2R));GL.clat=clamp(GL.clat+GL.vy*dt*1000,-85,85);GL.vx*=Math.pow(.04,dt);GL.vy*=Math.pow(.04,dt);anim=true;GL.dirty=true}
  // texture follows the shared grid, layer and products
  const Gd=grid(S.z,S.t),Go=LAYERS[layer].obs?obsGrid(S.t):null,Po=OBS.on?psAt(S.t):null,tk=Gd?[layer,JSON.stringify(ov()),S.z,S.t,SRC.mode,SRC.model,SRC.run,SYNG,!!Go,!!Po,OBS.on,OBS.sel&&OBS.sel.id].join('|'):'';
  if(Gd&&(tk!==GL.texKey||Gd!==GL.texG)){GL.texKey=tk;GL.texG=Gd;paintTexture(Gd);GL.dirty=true}
  if(GL.dirty){placeCamera();updateMarker();GL.U.night.value=1;GL.R.render(GL.scene,GL.cam);drawBezel();glTagUpdate();GL.dirty=false}
  kickGlobe()}
function glTagUpdate(){const el=document.getElementById('glState');const s=`${levName(S.z)} · ${fmtT(S.t)} · ${fT(S.t)}`;if(el.textContent!==s)el.textContent=s;
  const hp=toScreen(GL.handle.position),lab=document.getElementById('glLev');if(facing(S.lat,S.lon)&&hp[2]<1){lab.hidden=false;lab.style.transform=`translate(${(hp[0]+18).toFixed(0)}px,${(hp[1]-10).toFixed(0)}px)`;lab.textContent=S.z?`${PL[S.z-1]} hPa`:'Surface'}else lab.hidden=true}
subscribe((ch,src)=>{if(!GL.ready)return;GL.dirty=true;
  if(ch.t||ch.lat||ch.lon)updateSun();
  if((ch.lat||ch.lon)&&src!=='globe'&&src!=='source'){const n=llv(GL.T,S.lat,S.lon),c=GL.cam.position.clone().normalize();if(n.dot(c)<0.8)flyTo(S.lat,S.lon)}
  if(src==='source'){GL.texKey='';GL.sunKey='';updateSun();flyTo(S.lat,S.lon,DOM.lon1-DOM.lon0>300||GL.W<700?fitDist():Math.max(1.6,fitDist()*0.78))}});
initGlobe().then(updateSun).catch(e=>{glMsg.hidden=false;glMsg.textContent='Globe unavailable: '+(e.message||e)});
window.__wxGlobe={GL,toScreen:v=>toScreen(v),pick:(x,y)=>pickSphere(x,y),fitDist};
