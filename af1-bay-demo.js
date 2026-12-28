// Isolated inspection renderer. Never reads or writes player state.
window.AF1Bay=async function(){
 const el=id=>document.getElementById(id),box=el('bayBox'),info=el('bayInfo');
 const seek=el('baySeek'),play=el('bayPlay'),cut=el('bayCut'),rate=el('baySpeed');
 const T=window.THREE,M=window.AF1Motion;
 function video(){
  const v=document.createElement('video');
  v.playsInline=v.muted=v.controls=v.loop=true;
  v.src=window.bayVideoUrl?.()||'./game-assets/pit/bay07-reference.mp4';
  box.style.background='#111d35';box.style.height='auto';box.style.minHeight='0';box.style.aspectRatio='16/9';
  box.replaceChildren(v);
  el('bayTools').hidden=true;
  el('bayHint').textContent='当前使用设计部的动作参考视频。可拖动视频进度条查看，比赛可选择 2D 战术图。';
  return {start(){v.play().catch(()=>{})},pause(){v.pause()},suspend(){v.pause()}};
 }
 let renderer,bay,craft;
 try{
  if(!T||!window.DecompressionStream&&location.protocol==='file:')return video();
  renderer=new T.WebGLRenderer({antialias:true,alpha:true});
  [bay,craft]=await Promise.all([AF1AssetEngine.loadGLB('./game-assets/pit/AF1-Bay07.glb'),AF1AutoLOD.loadLodTemplate('Ion','Full')]);
  bay=bay.clone(true);craft=craft.clone(true);
 }catch(e){renderer?.dispose();return video()}
 renderer.outputEncoding=T.sRGBEncoding;
 renderer.setPixelRatio(Math.min(1.5,devicePixelRatio||1));
 const scene=new T.Scene(),camera=new T.PerspectiveCamera(38,1,.05,120);
 scene.add(bay,craft,new T.HemisphereLight(0xffffff,0xb6c9e0,.87));
 const sun=new T.DirectionalLight(0xfff1dd,1.15);sun.position.set(-4,10,4);scene.add(sun);
 const edge=new T.DirectionalLight(0xb5d6ff,.54);edge.position.set(6,1,-7);scene.add(edge);
 const pick=n=>bay.getObjectByName(n);
 const station={lift:pick('BATTERY_LIFT'),arms:['FL','FR','RL','RR'].map(p=>{
   const arm={};
   for(const j of ['Shoulder','Elbow','Wrist','Tool']){
    const k=j.toLowerCase(),o=pick(p+'_'+j);arm[k]=o;
    if(o)arm[k+(k==='tool'?'RestY':'RestX')]=k==='tool'?o.rotation.y:o.rotation.x;
   }
   return arm;
 })};
 const center=pick('LANDING_ANCHOR').getWorldPosition(new T.Vector3()).y+.21;
 const cell=craft.getObjectByName('Battery'),pack={node:cell,y:cell.position.y};
 const rotors=[],shell=[];
 craft.traverse(o=>{if(o.userData.spin||o.userData.spinX)rotors.push(o)});
 bay.traverse(o=>{if(o.isMesh){let q=o;while(q&&q!==station.lift)q=q.parent;if(!q)shell.push(o)}});
 craft.scale.setScalar(.34);craft.rotation.y=Math.PI/2;
 box.append(renderer.domElement);info.hidden=true;el('bayTools').hidden=false;
 let t=0,speed=.5,last=0,playing=false,angle=.62,active=false,frame=0,drag=null,section=false;
 const render=()=>{
   if(!active)return;
   const w=box.clientWidth,h=box.clientHeight;
   if(!w||!h)return;
   if(camera.aspect!==w/h||renderer.domElement.clientHeight!==h||renderer.domElement.width!==Math.floor(w*renderer.getPixelRatio())){
    renderer.setSize(w,h,false);camera.aspect=w/h;camera.updateProjectionMatrix();
   }
   const u=Math.max(0,Math.min(1,(t-2)/2.2));
   const approach=1-M.smooth(t,0,2),exit=M.smooth(t,6.65,8);
   const dy=4.2*approach+M.hover(Math.max(0,t-4.2))*(1-exit)+4.2*exit;
   craft.position.set(0,center+dy,(approach+exit)*2.1);
   craft.rotation.y=M.approachYaw(-Math.PI/2,t/2);
   M.place(station,pack,u);
   for(const n of rotors)n.rotation[n.userData.spin?'y':'x']=t*10*(n.userData.spin||1);
   const wide=Math.min(1,dy/4.2),theta=angle+.12*Math.sin(t*.8);
   const z=(section?3.6:5.7+wide*5.4)*Math.max(1,.99/camera.aspect),aim=section?center+dy-.36:center+dy*.65;
   camera.position.set(Math.sin(theta)*z,aim+(section?-.05:3.3+wide),Math.cos(theta)*z);
   camera.lookAt(0,aim,craft.position.z*.45);
   renderer.render(scene,camera);
   seek.value=t;
   el('bayPhase').textContent=t<2?'转向入位':t<2.506?'机械臂就位':t<2.946?'卸下电池':t<3.254?'电池交接':t<3.694?'新电池回升':t<4.2?'收回机械臂':t<5.7?'起飞':t<6.65?'悬停等待':'放飞离场';
   el('bayRead').textContent=t.toFixed(2)+' / 8.00 s';
 };
 function loop(now){
  if(!playing||!active)return;
  if(now-last>=32){
   t=(t+Math.min(.15,(now-last)/1000)*speed)%8;last=now;render();
  }
  frame=requestAnimationFrame(loop);
 }
 function pause(){playing=false;cancelAnimationFrame(frame);play.textContent='播放'}
 function run(){pause();playing=true;last=performance.now();play.textContent='暂停';frame=requestAnimationFrame(loop)}
 play.onclick=()=>playing?pause():run();
 rate.onclick=()=>{speed=speed===.5?1:speed===1?.25:.5;rate.textContent=speed+'×'};
 seek.oninput=()=>{pause();t=Number(seek.value);render()};
 el('bayStep').onclick=()=>{pause();t=3.1;render()};
 cut.onclick=()=>{
   section=!section;cut.textContent=section?'看全景':'看升降台';cut.setAttribute('aria-pressed',String(section));
   shell.forEach(o=>o.visible=!section);if(section){pause();t=3.1}render();
 };
 const c=renderer.domElement;
 c.onpointerdown=e=>{c.setPointerCapture(e.pointerId);drag=e.clientX};
 c.onpointermove=e=>{if(drag!==null){angle+=(drag-e.clientX)*.012;drag=e.clientX;render()}};
 c.onpointercancel=c.onlostpointercapture=c.onpointerup=()=>drag=null;
 window.addEventListener('resize',render);
 c.addEventListener('webglcontextlost',e=>{e.preventDefault();pause();info.hidden=false;info.textContent='等待 3D 恢复，可返回选择 2D 比赛。'});
 c.addEventListener('webglcontextrestored',()=>{info.hidden=true;render()});
 return {suspend:pause,start(){active=true;render();run()},pause(){active=false;pause()}};
};
