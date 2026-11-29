/* ================= 3D scene: procedural weather from the model column =================
   wxState() turns the column at X Y T into categorical weather, organised like CIGI 3.3 Weather
   Control (§4.1.12) layers: ground fog, up to three cloud layers, precipitation. The Three.js
   renderer draws only from that state, with the camera at the selected height Z. */
const CIGI_LAYER={0:'Ground Fog',1:'Cloud Layer 1',2:'Cloud Layer 2',3:'Cloud Layer 3',4:'Rain',5:'Snow',6:'Sleet',7:'Hail'};
const CIGI_CLOUD=['None','Altocumulus','Altostratus','Cirrocumulus','Cirrostratus','Cirrus','Cumulonimbus','Cumulus','Nimbostratus','Stratocumulus','Stratus'];
const CT={AC:1,AS:2,CC:3,CS:4,CI:5,CB:6,CU:7,NS:8,SC:9,ST:10};
function sunPos(date,lat,lon){ // solar elevation / azimuth (deg, azimuth from north, clockwise)
  const d=(date-Date.UTC(2000,0,1,12))/864e5,g=(357.529+0.98560028*d)*D2R,q=280.459+0.98564736*d,L=(q+1.915*Math.sin(g)+0.02*Math.sin(2*g))*D2R,e=(23.439-3.6e-7*d)*D2R;
  const ra=Math.atan2(Math.cos(e)*Math.sin(L),Math.cos(L)),dec=Math.asin(Math.sin(e)*Math.sin(L)),gmst=((18.697374558+24.06570982441908*d)%24+24)%24,ha=(gmst*15+lon)*D2R-ra,la=lat*D2R;
  const el=Math.asin(Math.sin(la)*Math.sin(dec)+Math.cos(la)*Math.cos(dec)*Math.cos(ha)),az=Math.atan2(-Math.sin(ha)*Math.cos(dec),Math.sin(dec)*Math.cos(la)-Math.cos(dec)*Math.sin(la)*Math.cos(ha));
  return{el:el/D2R,az:(az/D2R+360)%360}}
const oktas=cf=>Math.round(clamp(cf,0,1)*8),coverCode=o=>o<=0?'SKC':o<=2?'FEW':o<=4?'SCT':o<=7?'BKN':'OVC';
function wxState(col){
  const s=col.sfc,h=col.h,pc=col.srv&&col.srv.trace&&col.srv.trace.length>2?srvParcel(col):parcel(col),env=pc.env;
  const L=[{p:s.p,z:h,T:s.T,Td:s.Td,rh:s.rh,u:s.u,v:s.v,w:0},...col.lev.filter(l=>!l.bg&&l.p<s.p-1)];
  const agl=z=>Math.max(0,z-h),wAt=l=>{const om=l.w;return om===om?-om*Rd*(l.T+273.15)/(l.p*100*g):0}; // ω (Pa/s) -> w (m/s)
  // ---- stratiform layers from the RH profile
  const raw=[];let cur=null;
  for(let i=1;i<L.length;i++){const l=L[i],cf=cloudF(l.rh);
    if(cf>=0.3){const zb=i===1?l.z-Math.min(l.z-h,(l.z-h)*0.5):(L[i-1].z+l.z)/2;if(!cur)cur={base:agl(zb),top:agl(l.z),cf,Ts:[l.T],ws:[wAt(l)],us:[l.u],vs:[l.v],rh:[l.rh]};else{cur.top=agl(l.z);cur.cf=Math.max(cur.cf,cf);cur.Ts.push(l.T);cur.ws.push(wAt(l));cur.us.push(l.u);cur.vs.push(l.v);cur.rh.push(l.rh)}}
    else if(cur){cur.top=agl((cur.top+h+l.z)/2);raw.push(cur);cur=null}}
  if(cur)raw.push(cur);
  const lclH=Math.max(0,125*(s.T-s.Td));for(const r of raw)if(r.base<lclH&&r.top>lclH+100)r.base=lclH;
  const strat=[];for(const r of raw){const prev=strat[strat.length-1];if(prev&&r.base-prev.top<300){prev.top=r.top;prev.cf=Math.max(prev.cf,r.cf);for(const k of['Ts','ws','us','vs','rh'])prev[k].push(...r[k])}else strat.push(r)}
  const mean=a=>a.reduce((x,y)=>x+y,0)/a.length,pr=s.pr||0;
  const layers=strat.map(r=>{const Tb=r.Ts[0],thick=Math.max(150,r.top-r.base);let type;
    if(r.base<2000)type=thick>1500&&pr>0.3?CT.NS:r.cf>=0.85&&thick<800?CT.ST:CT.SC;
    else if(r.base<6000&&Tb>-25)type=thick>2500&&pr>0.3?CT.NS:r.cf>=0.7?CT.AS:CT.AC;
    else type=r.cf>=0.7?CT.CS:r.cf<0.35?CT.CI:CT.CC;
    const[dd,ss]=dirSpd(mean(r.us),mean(r.vs));
    return{type,base:r.base,top:r.base+thick,cf:r.cf,T:mean(r.Ts),w:mean(r.ws),dir:dd,spd:ss,rh:mean(r.rh)}});
  // ---- convective cloud from the surface parcel
  const cape=Math.max(pc.cape||0,(col.srv&&col.srv.mucape)||0),lclZ=agl(env.f(pc.pl,'z')),elZ=pc.el?agl(env.f(pc.el,'z')):null;
  let conv=null;
  if(cape>=100&&pc.lfc){const top=elZ?elZ:lclZ+2000,depth=top-lclZ,cb=cape>=500&&depth>=3000&&(pr>0.5||cape>1500);
    const lv=L.reduce((a,l)=>Math.abs(l.z-h-(lclZ+top)/2)<Math.abs(a.z-h-(lclZ+top)/2)?l:a,L[0]),[dd,ss]=dirSpd(lv.u,lv.v);
    conv={type:cb?CT.CB:CT.CU,tcu:!cb&&depth>=3000,base:lclZ,top:Math.max(top,lclZ+600),cf:cb?(pr>1?0.6:0.4):clamp(0.15+cape/3000,0.15,0.45),T:lv.T,w:Math.min(40,Math.sqrt(2*cape)*0.5),dir:dd,spd:ss,rh:lv.rh,
      severity:cb?(cape>4000?5:cape>2500?4:3):1}}
  let clouds=layers.slice();
  if(conv){clouds=clouds.filter(l=>!(l.base<conv.top&&l.top>conv.base&&l.base<3000&&l.cf<0.5));conv.embedded=clouds.some(l=>l.base<conv.top&&l.top>conv.base&&l.cf>=0.5);clouds.push(conv)}
  clouds.sort((a,b)=>b.cf*(b.top-b.base)-a.cf*(a.top-a.base));clouds=clouds.slice(0,3).sort((a,b)=>a.base-b.base);
  // ---- precipitation: type from the surface temperature and any warm nose aloft
  let ptype=null;
  if(pr>0.05){const warm=L.some(l=>l.z-h<3500&&l.T>0.5),coldDepth=(()=>{let d=0;for(const l of L){if(l.T>0)break;d=l.z-h}return d})();
    if(s.snow||(s.T<=0.5&&!warm))ptype='SN';else if(s.T<=0&&warm)ptype=coldDepth>1000?'PL':'FZRA';else ptype='RA';
    if(conv&&conv.type===CT.CB&&cape>2500&&pr>5)ptype=ptype==='RA'?'RA+GR':ptype}
  const snowLike=ptype==='SN',intensity=!ptype?null:snowLike?(pr<1?'-':pr<2.5?'':'+'):(pr<2.5?'-':pr<7.6?'':'+');
  // ---- fog and visibility (m)
  const sfcSpd=Math.hypot(s.u,s.v);let fog=null;
  if(s.rh>=97&&sfcSpd<3&&!ptype){let top=30;for(const l of L){if(l.rh>=96)top=Math.max(top,l.z-h);else break}fog={top:Math.min(top,400)}}
  let vis=40000*(1-0.75*clamp((s.rh-55)/45,0,1));
  if(ptype)vis=Math.min(vis,snowLike?({'-':3000,'':1200,'+':400}[intensity]):({'-':9000,'':4000,'+':1500}[intensity]));
  if(fog)vis=Math.min(vis,300);
  const lightning=!!(conv&&conv.type===CT.CB&&(pr>1||cape>1500));
  // ---- observer at the selected height
  const lev=S.z?col.lev[S.z-1]:null,obs=lev&&!lev.bg?{agl:agl(lev.z),msl:lev.z,p:lev.p,T:lev.T,u:lev.u,v:lev.v,rh:lev.rh}:{agl:2,msl:h+2,p:s.p,T:s.T,u:s.u,v:s.v,surface:true};
  obs.inCloud=clouds.find(c=>obs.agl>=c.base&&obs.agl<=c.top&&c.cf>=0.45)||null;
  // visibility at the observer: surface value below the lowest base, clear air (RH-limited) above it
  const lowBase=clouds.length?clouds[0].base:Infinity,obsRH=lev&&!lev.bg?lev.rh:s.rh;
  obs.vis=obs.inCloud?150:obs.agl<=Math.max(fog?fog.top:0,Math.min(lowBase,ptype?3000:60))?vis:Math.max(vis,60000*(1-0.7*clamp((obsRH-60)/40,0,1)));
  // ---- aviation summary
  const ceil=clouds.filter(c=>oktas(c.cf)>=5).reduce((m,c)=>Math.min(m,c.base),Infinity),visSM=vis/1609.34;
  const cat=ceil<500*0.3048||visSM<1?'LIFR':ceil<1000*0.3048||visSM<3?'IFR':ceil<=3000*0.3048||visSM<=5?'MVFR':'VFR';
  const[sdd,sss]=dirSpd(s.u,s.v),gust=s.gust*KT,kt=Math.round(sss*KT);
  const wind=kt<3?'00000KT':`${pad(Math.round(sdd/10)*10%360||360,3)}${pad(kt)}${gust>=kt+10?'G'+pad(Math.round(gust)):''}KT`;
  const vstr=visSM>=10?'10SM':visSM>=1?`${Math.round(visSM)}SM`:visSM>=0.5?'1/2SM':'1/4SM';
  const pcode=!ptype?'':ptype==='RA+GR'?'RAGR':ptype,wx=[(intensity||'')+(lightning?'TS':'')+pcode,lightning&&!ptype?'TS':'',fog?'FG':!ptype&&visSM<7?'BR':''].filter(w=>w&&w!=='-'&&w!=='+').join(' ');
  const sky=clouds.length?clouds.map(c=>`${coverCode(oktas(c.cf))}${pad(Math.round(c.base*3.28084/100),3)}${c.type===CT.CB?'CB':c.tcu?'TCU':''}`).join(' '):'SKC';
  const tt=v=>(v<0?'M':'')+pad(Math.round(Math.abs(v)));
  const metar=`${wind} ${vstr}${wx?' '+wx:''} ${sky} ${tt(s.T)}/${tt(s.Td)} A${Math.round(col.mslp*0.0295300*100)}`;
  const sun=col.sun||sunPos(vt(S.t),S.lat,S.lon); // server: torch_spa via /api/point; synthetic: in the browser
  return{clouds,conv,ptype,intensity,pr,fog,vis,lightning,obs,sun,cat,ceil,metar,sfc:s,h,mslp:col.mslp,cape,snowCover:s.T<=0.5&&(ptype==='SN'||s.snow)}}
function cigiJSON(st){ // weather-control-style records; enumerations as in CIGI 3.3 §4.1.12
  const msl=v=>Math.round(v+st.h),out=[],wd=(d,s)=>({wind_direction_deg:Math.round(d),horizontal_wind_speed_mps:+s.toFixed(1)});
  if(st.fog)out.push({layer_id:0,layer:CIGI_LAYER[0],weather_enable:true,cloud_type:0,cloud_type_name:'None',scope:'Global',severity:1,coverage_pct:100,base_elevation_m:msl(0),thickness_m:Math.round(st.fog.top),visibility_range_m:300,air_temperature_c:+st.sfc.T.toFixed(1),humidity_pct:Math.round(st.sfc.rh),...wd(...dirSpd(st.sfc.u,st.sfc.v))});
  st.clouds.forEach((c,i)=>out.push({layer_id:i+1,layer:CIGI_LAYER[i+1],weather_enable:true,scud_enable:c.type===CT.ST||c.type===CT.NS,random_lightning_enable:c.type===CT.CB&&st.lightning,
    cloud_type:c.type,cloud_type_name:CIGI_CLOUD[c.type],scope:'Global',severity:c.severity||Math.min(5,1+Math.round(c.cf*3)),coverage_pct:Math.round(c.cf*100),
    base_elevation_m:msl(c.base),thickness_m:Math.round(c.top-c.base),transition_band_m:Math.round(Math.min(300,(c.top-c.base)*0.15)),air_temperature_c:+c.T.toFixed(1),humidity_pct:Math.round(c.rh),
    visibility_range_m:150,vertical_wind_speed_mps:+c.w.toFixed(2),...wd(c.dir,c.spd),aerosol_concentration_gm3:{6:1.0,7:0.5,8:0.4,10:0.25,9:0.3,1:0.2,2:0.2,3:0.05,4:0.03,5:0.02}[c.type]}));
  if(st.ptype){const id=st.ptype==='SN'?5:st.ptype==='PL'?6:st.ptype.includes('GR')?7:4,src=st.clouds.find(c=>c.type===CT.CB||c.type===CT.NS)||st.clouds[0];
    out.push({layer_id:id,layer:CIGI_LAYER[id],weather_enable:true,cloud_type:0,cloud_type_name:'None',scope:'Global',severity:{'-':2,'':3,'+':4}[st.intensity]+(id===7?1:0),coverage_pct:100,
      base_elevation_m:msl(0),thickness_m:Math.round(src?src.base:1500),visibility_range_m:Math.round(st.vis),air_temperature_c:+st.sfc.T.toFixed(1),freezing:st.ptype==='FZRA',
      precipitation_rate_mmh:+st.pr.toFixed(2),aerosol_concentration_gm3:+(st.ptype==='SN'?0.25*st.pr**0.9:0.072*st.pr**0.88).toFixed(3),...wd(...dirSpd(st.sfc.u,st.sfc.v))})}
  return{source:SRC.mode==='synthetic'?'synthetic model':`${SRC.model} ${SRC.run}`,valid:vt(S.t).toISOString(),lat:+S.lat.toFixed(3),lon:+S.lon.toFixed(3),
    terrain_elevation_m:Math.round(st.h),barometric_pressure_hpa:+st.mslp.toFixed(1),observer:{altitude_msl_m:Math.round(st.obs.msl),altitude_agl_m:Math.round(st.obs.agl),in_cloud:!!st.obs.inCloud},
    note:'Derived from a model column; layer fields modelled on CIGI 3.3 Weather Control (§4.1.12). Check enumerations against your ICD.',weather_control:out}}

/* ---------------- renderer ---------------- */
const scFig=document.getElementById('sceneFig'),scMsg=document.getElementById('scMsg'),reduceMotion=matchMedia('(prefers-reduced-motion: reduce)').matches;
const THREE_SRC=[(document.querySelector('meta[name=wx-three]')||{}).content,'./vendor/three.module.js','https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.module.js'].filter(Boolean);
const V={st:null,ready:false,visible:true,yaw:0,pitch:0.08,fov:60,dirty:true,clock:0,flash:0,nextFlash:3};
async function loadThree(){for(const u of THREE_SRC){try{return await import(new URL(u,location.href).href)}catch(e){console.warn('three.js load failed: '+u)}}throw new Error('Three.js could not be loaded')}
function rng(seed){let a=seed>>>0;return()=>{a=a+0x6D2B79F5|0;let t=Math.imul(a^a>>>15,1|a);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296}}
function vnoise(x,y,seed){const h=(i,j)=>{let n=Math.imul(i,374761393)+Math.imul(j,668265263)+Math.imul(seed,982451653);n=Math.imul(n^n>>>13,1274126177);return((n^n>>>16)>>>0)/4294967296};
  const xi=Math.floor(x),yi=Math.floor(y),xf=x-xi,yf=y-yi,u=xf*xf*(3-2*xf),v=yf*yf*(3-2*yf);return lerp(lerp(h(xi,yi),h(xi+1,yi),u),lerp(h(xi,yi+1),h(xi+1,yi+1),u),v)}
const fbm=(x,y,seed,o=4)=>{let s=0,a=0.5,f=1;for(let i=0;i<o;i++){s+=a*vnoise(x*f,y*f,seed+i*17);f*=2;a*=0.5}return s/(1-0.5**o)};
function puffTexture(T){const c=document.createElement('canvas');c.width=c.height=128;const x=c.getContext('2d'),r=rng(7);
  for(let i=0;i<26;i++){const px=64+(r()-.5)*44,py=64+(r()-.5)*44,rad=18+r()*30,gr=x.createRadialGradient(px,py,0,px,py,rad);gr.addColorStop(0,'rgba(255,255,255,.55)');gr.addColorStop(1,'rgba(255,255,255,0)');x.fillStyle=gr;x.beginPath();x.arc(px,py,rad,0,7);x.fill()}
  const t=new T.CanvasTexture(c);t.needsUpdate=true;return t}
async function initScene(){
  const T=await loadThree();V.T=T;
  const cv=document.getElementById('c3d'),R=new T.WebGLRenderer({canvas:cv,antialias:true,powerPreference:'high-performance'});R.setPixelRatio(Math.min(devicePixelRatio||1,2));
  const scene=new T.Scene(),cam=new T.PerspectiveCamera(V.fov,1,2,150000);cam.rotation.order='YXZ';
  const skyU={sunDir:{value:new T.Vector3(0,1,0)},night:{value:0},overcast:{value:0},flash:{value:0}};
  const sky=new T.Mesh(new T.SphereGeometry(140000,48,24),new T.ShaderMaterial({side:T.BackSide,depthWrite:false,uniforms:skyU,
    vertexShader:'varying vec3 vD;void main(){vD=normalize(position);gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',
    fragmentShader:`uniform vec3 sunDir;uniform float night,overcast,flash;varying vec3 vD;
      void main(){float h=max(vD.y,0.);vec3 zen=mix(vec3(.16,.38,.78),vec3(.01,.02,.06),night),hor=mix(vec3(.66,.8,.95),vec3(.04,.06,.12),night);
        float se=sunDir.y;vec3 warm=vec3(1.,.55,.25)*smoothstep(.35,-.05,se)*smoothstep(-.2,.02,se);hor=mix(hor,hor*.5+warm*.8,clamp(1.-abs(se)*3.,0.,1.)*(1.-overcast));
        vec3 c=mix(hor,zen,pow(h,.55));float g=max(dot(vD,sunDir),0.);c+=(1.-overcast)*(1.-night*.9)*(vec3(1.,.9,.7)*pow(g,350.)*6.+vec3(1.,.8,.55)*pow(g,8.)*.35);
        vec3 grey=mix(vec3(.62,.65,.7),vec3(.05,.06,.08),night)*(.75+.25*h);c=mix(c,grey,overcast);if(vD.y<0.)c=mix(c,hor*.6,clamp(-vD.y*8.,0.,1.));c+=flash*vec3(.6,.6,.75);gl_FragColor=vec4(c,1.);}`}));
  sky.renderOrder=-1;scene.add(sky);
  const stars=new T.Points(new T.BufferGeometry(),new T.PointsMaterial({color:0xffffff,size:1.6,sizeAttenuation:false,transparent:true,opacity:0,depthWrite:false,fog:false}));
  {const r=rng(3),p=new Float32Array(2400*3);for(let i=0;i<2400;i++){const u=r()*2-1,a=r()*6.283,y=Math.abs(u);p.set([Math.sqrt(1-y*y)*Math.cos(a)*130000,y*130000,Math.sqrt(1-y*y)*Math.sin(a)*130000],i*3)}stars.geometry.setAttribute('position',new T.BufferAttribute(p,3))}
  scene.add(stars);
  const sun=new T.DirectionalLight(0xffffff,2),hemi=new T.HemisphereLight(0xbfd7ff,0x40372c,0.8);scene.add(sun,hemi);
  scene.fog=new T.FogExp2(0xaabbcc,0.00005);
  const cloudU={tex:{value:puffTexture(T)},scale:{value:600},sunDir:skyU.sunDir,lit:{value:new T.Color(1,1,1)},shadow:{value:new T.Color(.45,.48,.55)},fogColor:{value:new T.Color()},fogDensity:{value:0},
    flash:skyU.flash,offset:{value:new T.Vector2()},span:{value:60000}};
  const cloudMat=new T.ShaderMaterial({uniforms:cloudU,transparent:true,depthWrite:false,
    vertexShader:`attribute float size,alpha,shade;attribute vec2 drift;uniform float scale,span;uniform vec2 offset;varying float vA,vS,vDist;varying vec3 vW;
      void main(){vec3 p=position;p.xz=mod(p.xz+offset*drift.x+span*.5,span)-span*.5;vec4 mv=modelViewMatrix*vec4(p,1.);vDist=-mv.z;vW=p;vA=alpha*smoothstep(span*.5,span*.38,length(p.xz));vS=shade;
        gl_PointSize=min(size*scale/max(vDist,1.),1024.);gl_Position=projectionMatrix*mv;}`,
    fragmentShader:`uniform sampler2D tex;uniform vec3 lit,shadow,fogColor,sunDir;uniform float fogDensity,flash;varying float vA,vS,vDist;varying vec3 vW;
      void main(){vec4 t=texture2D(tex,gl_PointCoord);float a=t.a*vA;if(a<.01)discard;vec3 vd=normalize(vW-cameraPosition);float fwd=pow(max(dot(vd,sunDir),0.),6.);
        vec3 c=mix(shadow,lit,vS)+lit*fwd*.35+flash*vec3(.8,.8,1.);float f=1.-exp(-pow(fogDensity*vDist,2.));gl_FragColor=vec4(mix(c,fogColor,f),a);}`});
  const fc=document.createElement('canvas');fc.width=fc.height=32;{const x=fc.getContext('2d'),gr=x.createRadialGradient(16,16,0,16,16,16);gr.addColorStop(0,'#fff');gr.addColorStop(.5,'rgba(255,255,255,.6)');gr.addColorStop(1,'rgba(255,255,255,0)');x.fillStyle=gr;x.fillRect(0,0,32,32)}
  Object.assign(V,{flake:new T.CanvasTexture(fc),R,scene,cam,sky,skyU,stars,sun,hemi,cloudU,cloudMat,clouds:[],ready:true});
  scFig.addEventListener('pointerdown',e=>{scFig.setPointerCapture(e.pointerId);V.drag=[e.clientX,e.clientY,V.yaw,V.pitch];scFig.style.cursor='grabbing'});
  scFig.addEventListener('pointermove',e=>{if(!V.drag)return;V.yaw=V.drag[2]+(e.clientX-V.drag[0])*0.005;V.pitch=clamp(V.drag[3]+(e.clientY-V.drag[1])*0.004,-1.2,1.4);V.dirty=true});
  scFig.addEventListener('pointerup',()=>{V.drag=null;scFig.style.cursor=''});
  scFig.addEventListener('wheel',e=>{e.preventDefault();V.fov=clamp(V.fov*Math.exp(e.deltaY*0.001),25,90);V.dirty=true},{passive:false});
  scFig.addEventListener('keydown',e=>{const k={ArrowLeft:[-.08,0],ArrowRight:[.08,0],ArrowUp:[0,.06],ArrowDown:[0,-.06]}[e.key];if(k){e.preventDefault();V.yaw+=k[0];V.pitch=clamp(V.pitch+k[1],-1.2,1.4);V.dirty=true}});
  new ResizeObserver(()=>{V.dirty=true;resize3d()}).observe(scFig);
  new IntersectionObserver(en=>{V.visible=en[0].isIntersecting;if(V.visible)requestAnimationFrame(frame3d)}).observe(scFig);
  resize3d();scMsg.hidden=true;buildScene();requestAnimationFrame(frame3d)}
function resize3d(){if(!V.ready)return;const r=scFig.getBoundingClientRect();V.R.setSize(r.width,r.height,false);V.cam.aspect=r.width/Math.max(1,r.height);V.cam.updateProjectionMatrix();V.cloudU.scale.value=r.height*Math.min(devicePixelRatio||1,2)/(2*Math.tan(V.fov*D2R/2))}
function disposeObj(o){if(!o)return;V.scene.remove(o);o.geometry&&o.geometry.dispose();if(o.material&&o.material!==V.cloudMat)o.material.dispose()}
function buildGround(st,seed){const T=V.T,size=160000,n=200,geo=new T.PlaneGeometry(size,size,n,n);geo.rotateX(-Math.PI/2);
  const pos=geo.attributes.position,col=new Float32Array(pos.count*3),amp=st.h>1200?900:st.h>500?260:90;
  const base=st.snowCover?[.93,.95,.98]:[.36,.42,.25],alt=st.snowCover?[.82,.86,.92]:[.46,.4,.27],lin=c=>c**2.2;
  for(let i=0;i<pos.count;i++){const x=pos.getX(i),z=pos.getZ(i),d=Math.hypot(x,z),nz=fbm(x/9000,z/9000,seed,5),y=(nz-0.45)*amp*Math.min(1,d/3000)*2;pos.setY(i,y-2);
    const m=clamp(fbm(x/2500,z/2500,seed+9,3)*1.4-0.2,0,1),hi=st.snowCover?0:clamp((y-amp*0.4)/(amp*.5),0,1)*(amp>300?1:0);
    for(let k=0;k<3;k++)col[i*3+k]=lin(lerp(lerp(base[k],alt[k],m),.9,hi))}
  geo.setAttribute('color',new T.BufferAttribute(col,3));geo.computeVertexNormals();return new T.Mesh(geo,new T.MeshLambertMaterial({vertexColors:true}))}
function cloudPoints(st,seed){ // puff clouds for every layer; each puff: position, size, alpha, shade, drift (layer wind)
  const T=V.T,r=rng(seed),P=[],S=[],A=[],Sh=[],D=[],span=60000,half=span/2,addPuff=(x,y,z,sz,al,sh,k)=>{P.push(x,y,z);S.push(sz);A.push(al);Sh.push(clamp(sh,0,1));D.push(k,0)};
  for(const c of st.clouds){const thick=c.top-c.base,cov=c.cf,k=c.spd;
    if(c.type===CT.CU||c.type===CT.CB){ // convective cells: flat base at the LCL, rounded tops, Cb with an anvil spread downwind
      const cb=c.type===CT.CB,nCl=cb?Math.round(2+cov*5):Math.max(3,Math.round(span*span*cov/6e7));
      for(let q=0;q<nCl;q++){ // the first Cb sits ~4 km ahead of the observer, so it is in view and the camera is under its rain
        const cx=cb&&q===0?0:(r()-.5)*span,cz=cb&&q===0?-4500:(r()-.5)*span,rad=cb?3000+r()*2500:700+r()*1300,
          top=cb?c.top:c.base+Math.min(thick,c.tcu?thick:rad*(1.6+r()*1.6))*(0.55+r()*0.45),h=top-c.base,npf=cb?1400:Math.round(60+h*rad/1.5e5);
        for(let i=0;i<npf;i++){const f=Math.pow(r(),cb?0.8:1.1),y=c.base+f*h,
            w=rad*(cb?0.75+0.25*Math.sin(f*3):Math.min(1,0.75+f*1.2)*Math.sqrt(Math.max(0.05,1-f*f))),a=r()*6.283,d=Math.sqrt(r())*w,ps=rad*(cb?0.42:0.85)*(0.6+r()*0.5);
          addPuff(cx+Math.cos(a)*d,y+ps*0.28,cz+Math.sin(a)*d,ps,cb?0.6:0.7,0.12+Math.pow(f,0.7)*0.9,k)}
        if(cb){const ang=(c.dir+180)*D2R;for(let i=0;i<900;i++){const a=r()*6.283,d=Math.sqrt(r())*14000,ox=Math.sin(ang)*d*0.6,oz=-Math.cos(ang)*d*0.6;
            addPuff(cx+Math.cos(a)*d*0.8+ox,c.top-r()*1200,cz+Math.sin(a)*d*0.5+oz,3000,0.4,0.8,k)}
          if(st.pr>0.3)for(let i=0;i<500;i++){const a=r()*6.283,d=Math.sqrt(r())*rad*0.75;addPuff(cx+Math.cos(a)*d,r()*c.base,cz+Math.sin(a)*d,1100,0.2,0.04,k)}}}} // precipitation shaft
    else{ // stratiform sheets: cellular coverage from noise
      const hiCl=c.type===CT.CI||c.type===CT.CS||c.type===CT.CC,sp=c.type===CT.ST||c.type===CT.NS?650:hiCl?900:c.type===CT.AC||c.type===CT.SC?550:700,freq=c.type===CT.AC||c.type===CT.SC||c.type===CT.CC?2600:7000;
      const thr=1-cov,layersN=Math.max(1,Math.min(4,Math.round(thick/350)));
      for(let x=-half;x<half;x+=sp)for(let z=-half;z<half;z+=sp){const jx=x+(r()-.5)*sp,jz=z+(r()-.5)*sp,nv=c.type===CT.CI?fbm(jx/12000+jz/40000,jz/2500,seed+31,3):fbm(jx/freq,jz/freq,seed+c.type*11,4);
        if(nv<thr*0.9+0.05)continue;for(let l=0;l<layersN;l++){const f=(l+r())/layersN;
          addPuff(jx+(r()-.5)*sp*.6,c.base+f*thick,jz+(r()-.5)*sp*.6,sp*(hiCl?2.4:2.1),hiCl?0.18:c.type===CT.ST||c.type===CT.NS?0.5:0.4,(c.type===CT.NS?0.1:0.3)+f*0.6,k)}}}}
  if(st.fog)for(let i=0;i<2500;i++){const a=r()*6.283,d=Math.sqrt(r())*8000;addPuff(Math.cos(a)*d,r()*st.fog.top,Math.sin(a)*d,500,0.35,0.7,0)}
  const g=new T.BufferGeometry(),n=S.length,cam=new T.Vector3(0,st.obs.agl,0),order=[...Array(n).keys()].sort((a,b)=>Math.hypot(P[b*3],P[b*3+1]-cam.y,P[b*3+2])-Math.hypot(P[a*3],P[a*3+1]-cam.y,P[a*3+2]));
  const pick=(arr,w)=>{const o=new Float32Array(n*w);order.forEach((s,i)=>{for(let k=0;k<w;k++)o[i*w+k]=arr[s*w+k]});return o};
  g.setAttribute('position',new T.BufferAttribute(pick(P,3),3));g.setAttribute('size',new T.BufferAttribute(pick(S,1),1));g.setAttribute('alpha',new T.BufferAttribute(pick(A,1),1));
  g.setAttribute('shade',new T.BufferAttribute(pick(Sh,1),1));g.setAttribute('drift',new T.BufferAttribute(pick(D,2),2));return n?new T.Points(g,V.cloudMat):null}
function buildPrecip(st){const T=V.T;if(!st.ptype||(st.obs.agl>(st.clouds[0]?st.clouds[0].base:3000)&&!st.obs.inCloud))return null;
  const snow=st.ptype==='SN',n=Math.round(snow?2500+clamp(st.pr,0,5)*2500:800+clamp(st.pr,0,15)*500),box=snow?[90,60,90]:[220,140,220],p=new Float32Array(n*(snow?3:6)),r=rng(11);
  for(let i=0;i<n;i++){const x=(r()-.5)*box[0],y=r()*box[1],z=(r()-.5)*box[2];if(snow)p.set([x,y,z],i*3);else p.set([x,y,z,x,y-1.2,z],i*6)}
  const g=new T.BufferGeometry();g.setAttribute('position',new T.BufferAttribute(p,3));
  const o=snow?new T.Points(g,new T.PointsMaterial({color:0xffffff,size:0.3,map:V.flake,alphaTest:0.02,transparent:true,opacity:0.95,depthWrite:false})):new T.LineSegments(g,new T.LineBasicMaterial({color:0xc8d2dc,transparent:true,opacity:0.45,depthWrite:false}));
  o.userData={snow,box,n};o.frustumCulled=false;return o}
function buildScene(){
  if(!V.ready)return;const col=column(S.lon,S.lat,S.t);
  if(!col){scMsg.hidden=false;scMsg.textContent=pointError()||'Loading the column…';return}
  scMsg.hidden=true;const st=wxState(col),seed=Math.round((S.lat+90)*100)*36001+Math.round((S.lon+180)*100);V.st=st;
  for(const o of V.clouds)disposeObj(o);V.clouds=[];
  if(!V.ground||V.groundKey!==seed+'|'+st.snowCover+'|'+Math.round(st.h/300)){disposeObj(V.ground);V.ground=buildGround(st,seed&0xffff);V.groundKey=seed+'|'+st.snowCover+'|'+Math.round(st.h/300);V.scene.add(V.ground)}
  const cp=cloudPoints(st,seed);if(cp){V.scene.add(cp);V.clouds.push(cp)}
  const pp=buildPrecip(st);if(pp){V.scene.add(pp);V.clouds.push(pp)}
  // light, sky, fog from the state
  const T=V.T,se=st.sun.el*D2R,sa=st.sun.az*D2R,sd=new T.Vector3(Math.sin(sa)*Math.cos(se),Math.sin(se),-Math.cos(sa)*Math.cos(se));V.skyU.sunDir.value.copy(sd);
  const cover=st.clouds.reduce((m,c)=>Math.max(m,c.top>st.obs.agl?c.cf:0),0),over=st.obs.inCloud?1:clamp((cover-0.35)/0.5,0,1)*0.92,night=clamp((-st.sun.el+2)/10,0,1);
  V.skyU.overcast.value=over;V.skyU.night.value=night;V.stars.material.opacity=night*clamp(1-cover*1.6,0,1)*(1-over);
  const day=clamp((st.sun.el+4)/20,0,1),low=clamp(1-st.sun.el/25,0,1);V.sun.position.copy(sd).multiplyScalar(1e4);V.sun.intensity=2.4*day*(1-over*0.75);
  V.sun.color.setRGB(1,lerp(1,.75,low*day),lerp(1,.55,low*day));V.hemi.intensity=0.15+0.85*day*(1-over*0.3);
  const litK=0.2+0.8*day;V.cloudU.lit.value.setRGB(litK*lerp(1,1,low),litK*lerp(1,.86,low*(1-over)),litK*lerp(1,.75,low*(1-over)));
  V.cloudU.shadow.value.setRGB(litK*.42,litK*.45,litK*.52);if(st.lightning)V.cloudU.shadow.value.multiplyScalar(0.7);
  for(const o of V.clouds)if(o.userData.box)o.material.color.setScalar(0.25+0.75*day);
  const vis=st.obs.vis,fd=1.73/vis,fc=new T.Color().setRGB(...(night>0.6?[.04,.05,.08]:over>0.5?[.6,.63,.68]:[.68,.78,.9]).map(v=>v*(0.25+0.75*day)),T.SRGBColorSpace);
  V.scene.fog.color.copy(fc);V.scene.fog.density=fd;V.cloudU.fogColor.value.copy(fc);V.cloudU.fogDensity.value=fd*0.55;
  V.cam.position.set(0,Math.max(2,st.obs.agl),0);
  if(V.lastPoint!==seed){V.lastPoint=seed;const ref=st.clouds.find(c=>c.type===CT.CB)||null;V.yaw=ref?0:-(Math.atan2(-st.obs.u,-st.obs.v)||0);V.pitch=st.obs.agl>3000?-0.12:0.08} // face upwind
  hud3d(st);statePanel(st);V.dirty=true}
function hud3d(st){const el=document.getElementById('hud'),o=st.obs,hdg=((-V.yaw/D2R)%360+360)%360;
  const lines=[`<b>${o.surface?'Surface observer':levName(S.z)}</b> · ${Math.round(o.msl).toLocaleString()} m MSL · ${Math.round(o.agl).toLocaleString()} m AGL`,
    `Heading ${pad(Math.round(hdg),3)}° · sun ${st.sun.el.toFixed(0)}° elev, ${pad(Math.round(st.sun.az),3)}° az`,o.inCloud?`<span class="warn">In cloud: ${CIGI_CLOUD[o.inCloud.type]}</span>`:''];
  el.innerHTML=lines.filter(Boolean).map(l=>`<div>${l}</div>`).join('')}
function statePanel(st){const el=document.getElementById('wxState'),c=cigiJSON(st),catCol={VFR:'#1f9d55',MVFR:'#2563eb',IFR:'#dc2626',LIFR:'#c026d3'}[st.cat];
  const esc=t=>String(t).replace(/[&<>"']/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
  const rows=c.weather_control.map(l=>`<tr><td>${esc(l.layer_id)}</td><td>${esc(l.layer)}<small>${esc(l.cloud_type?l.cloud_type_name:(l.freezing?'freezing':''))}</small></td><td class="num">${l.cloud_type?esc(l.coverage_pct)+'%':'—'}</td><td class="num">${esc(l.base_elevation_m.toLocaleString())}</td><td class="num">${esc(l.thickness_m.toLocaleString())}</td></tr>`).join('');
  el.innerHTML=`<div class="cat"><span class="pill" style="background:${catCol}">${st.cat}</span><span>ceiling ${st.ceil===Infinity?'none':Math.round(st.ceil*3.28084/100)*100+' ft'} · vis ${(st.vis/1609.34>=10?'10+':(st.vis/1609.34).toFixed(1))} SM</span></div>
   <div class="metar"><small>Model-derived METAR-style summary (not an observation)</small><code>${esc(st.metar)}</code></div>
   <table class="wxt"><thead><tr><th>ID</th><th>Layer</th><th class="num">Cov</th><th class="num">Base m MSL</th><th class="num">Thick m</th></tr></thead><tbody>${rows||'<tr><td colspan="5">Clear: no weather layers</td></tr>'}</tbody></table>
   <div class="facts"><span>SBCAPE ${Math.round(st.cape)} J/kg</span><span>${st.lightning?'Lightning':'No lightning'}</span><span>Sfc ${st.sfc.T.toFixed(1)} / ${st.sfc.Td.toFixed(1)} °C</span></div>`;
  V.json=JSON.stringify(c,null,2)}
let lastT=0;
function frame3d(now){if(!V.ready||!V.visible||document.hidden)return;const dt=Math.min(0.1,(now-(lastT||now))/1000);lastT=now;V.clock+=dt;const st=V.st;
  if(st){const T=V.T;V.cam.rotation.set(V.pitch,V.yaw,0);if(V.cam.fov!==V.fov){V.cam.fov=V.fov;V.cam.updateProjectionMatrix();resize3d()}
    if(!reduceMotion){ // clouds drift with their layer wind (time-lapse ×10); precipitation falls around the camera
      const wdir=(st.clouds[0]?st.clouds[0].dir:270)*D2R;V.cloudU.offset.value.set(-Math.sin(wdir)*V.clock*10,Math.cos(wdir)*V.clock*10);
      for(const o of V.clouds){if(!o.userData.box)continue;const{snow,box,n}=o.userData,a=o.geometry.attributes.position.array,[ws,wx,wz]=[st.obs.agl<300?1:0,st.sfc.u,-st.sfc.v],fall=snow?1.1:8.5,dy=fall*dt;
        for(let i=0;i<n;i++){const s=snow?3:6;for(let e=0;e<(snow?1:2);e++){const b=i*s+e*3;a[b]+=(wx*ws*0.4+(snow?Math.sin(V.clock*2+i)*0.3:0))*dt;a[b+1]-=dy;a[b+2]+=wz*ws*0.4*dt}
          if(a[i*s+1]<-box[1]*0.3){const y0=box[1]*0.7;if(snow)a[i*s+1]+=box[1];else{a[i*s+1]+=box[1];a[i*s+4]=a[i*s+1]-1.2-Math.min(3,st.pr*0.15)}}
          for(const ax of[0,2]){const lim=box[ax]/2;for(let e=0;e<(snow?1:2);e++){const b=i*s+e*3+ax;if(a[b]>lim)a[b]-=box[ax];else if(a[b]<-lim)a[b]+=box[ax]}}}
        o.position.set(0,st.obs.agl-box[1]*0.35,0);o.geometry.attributes.position.needsUpdate=true}
      if(st.lightning){V.nextFlash-=dt;if(V.nextFlash<=0){V.flash=1;V.nextFlash=2+Math.random()*6;bolt(st)}}
      if(V.flash>0){V.flash=Math.max(0,V.flash-dt*7);V.skyU.flash.value=V.flash*0.5;if(V.flash===0&&V.boltObj){disposeObj(V.boltObj);V.boltObj=null}}}
    V.R.render(V.scene,V.cam);document.getElementById('hud').firstChild&&V.drag&&hud3d(st)}
  requestAnimationFrame(frame3d)}
function bolt(st){const T=V.T,cb=st.clouds.find(c=>c.type===CT.CB);if(!cb)return;const r=Math.random,a=V.yaw+Math.PI+(r()-.5)*1.2,d=3000+r()*6000,x0=-Math.sin(a)*d,z0=-Math.cos(a)*d,pts=[];
  let x=x0,y=cb.base,z=z0;while(y>0){pts.push(new T.Vector3(x,y,z));y-=80+r()*160;x+=(r()-.5)*240;z+=(r()-.5)*240}pts.push(new T.Vector3(x,0,z));
  if(V.boltObj)disposeObj(V.boltObj);V.boltObj=new T.Line(new T.BufferGeometry().setFromPoints(pts),new T.LineBasicMaterial({color:0xf4f0ff,fog:false}));V.scene.add(V.boltObj)}
document.getElementById('scCopy').addEventListener('click',async e=>{const b=e.currentTarget;try{await navigator.clipboard.writeText(V.json||'');b.textContent='Copied'}catch(err){const ta=document.getElementById('scJson');ta.hidden=false;ta.value=V.json||'';ta.select();b.textContent='Select and copy below'}setTimeout(()=>b.textContent='Copy CIGI JSON',1800)});
let sc3T=0;const scene3dUpdate=()=>{clearTimeout(sc3T);sc3T=setTimeout(buildScene,120)};
subscribe(()=>scene3dUpdate());onData(()=>scene3dUpdate());
initScene().catch(e=>{scMsg.hidden=false;scMsg.textContent='3D view unavailable: '+(e.message||e)});
window.__wx3d={V,wxState,cigiJSON}; // for tests
