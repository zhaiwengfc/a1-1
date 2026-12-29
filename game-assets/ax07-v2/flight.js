/* AF1 CDO 2.0.1 · optional integration adapter, v178
 * Use with THREE r128, AF1Graphics.binary, AF1AutoLOD.createFlightLOD and AX07V2.stats.
 * GLB reader excerpt from AF1 v178 ax07-auto-lod.js (6db8df2).
 */
(function(g){
'use strict';
  function parseGlbScene(buf, T) {
    const dv = new DataView(buf);
    const jsonLen = dv.getUint32(12, true);
    const jsonText = new TextDecoder().decode(new Uint8Array(buf, 20, jsonLen));
    const g = JSON.parse(jsonText);
    const binOffset = 28 + jsonLen;

    const getTypedArray = (accessorIdx) => {
      const a = g.accessors[accessorIdx];
      const bv = g.bufferViews[a.bufferView];
      const byteOff = binOffset + (bv.byteOffset || 0) + (a.byteOffset || 0);
      const compCount = a.type === 'VEC4' ? 4 : a.type === 'VEC3' ? 3 : a.type === 'VEC2' ? 2 : 1;
      const len = a.count * compCount;
      let Ctor = Float32Array;
      if (a.componentType === 5121) Ctor = Uint8Array;
      else if (a.componentType === 5123) Ctor = Uint16Array;
      else if (a.componentType === 5125) Ctor = Uint32Array;
      else if (a.componentType === 5126) Ctor = Float32Array;
      const arr = new Ctor(buf, byteOff, len);
      return { arr, compCount, count: a.count, normalized: Boolean(a.normalized), componentType: a.componentType };
    };

    const readAttribute = (accessorIdx, forceVec3Color) => {
      const { arr, compCount, count, normalized, componentType } = getTypedArray(accessorIdx);
      if (forceVec3Color && compCount === 4) {
        const out = new Float32Array(count * 3);
        const scale = (normalized && componentType === 5121) ? (1 / 255) : 1;
        for (let i = 0; i < count; i++) {
          out[i * 3]     = arr[i * 4] * scale;
          out[i * 3 + 1] = arr[i * 4 + 1] * scale;
          out[i * 3 + 2] = arr[i * 4 + 2] * scale;
        }
        return new T.BufferAttribute(out, 3);
      }
      if (normalized && componentType === 5121) {
        const out = new Float32Array(arr.length);
        for (let i = 0; i < arr.length; i++) out[i] = arr[i] / 255;
        return new T.BufferAttribute(out, compCount);
      }
      return new T.BufferAttribute(arr.slice ? arr.slice() : arr, compCount);
    };

    const materials = (g.materials || []).map((m) => {
      const p = m.pbrMetallicRoughness || {};
      const bc = p.baseColorFactor || [0.85, 0.85, 0.85, 1];
      const em = m.emissiveFactor || [0, 0, 0];
      const matName = String(m.name || '').toLowerCase();
      const isCanopy = matName.includes('canopy') || matName.includes('glass');
      const isLight = matName.includes('light') || matName.includes('position');
      const hasEmissive = Boolean(em[0] || em[1] || em[2]);
      return new T.MeshStandardMaterial({
        color: new T.Color(bc[0], bc[1], bc[2]),
        metalness: typeof p.metallicFactor === 'number' ? Math.min(0.84, p.metallicFactor) : 0.28,
        roughness: typeof p.roughnessFactor === 'number' ? Math.max(0.16, p.roughnessFactor) : 0.42,
        emissive: hasEmissive ? new T.Color(em[0], em[1], em[2]) : (isLight ? new T.Color(bc[0], bc[1], bc[2]) : new T.Color(0, 0, 0)),
        emissiveIntensity: hasEmissive ? 1.15 : (isLight ? 0.75 : 0),
        side: T.DoubleSide,
        transparent: isCanopy || bc[3] < 0.99,
        opacity: isCanopy ? 0.78 : (typeof bc[3] === 'number' ? bc[3] : 1)
      });
    });

    const buildNode = (nodeIdx) => {
      const nodeDef = g.nodes[nodeIdx];
      const group = new T.Group();
      group.name = nodeDef.name || `node_${nodeIdx}`;
      if (Array.isArray(nodeDef.translation)) group.position.fromArray(nodeDef.translation);
      if (Array.isArray(nodeDef.rotation)) group.quaternion.fromArray(nodeDef.rotation);
      if (Array.isArray(nodeDef.scale)) group.scale.fromArray(nodeDef.scale);
      if (nodeDef.extras && typeof nodeDef.extras === 'object') {
        group.userData = Object.assign({}, nodeDef.extras);
      }

      if (typeof nodeDef.mesh === 'number') {
        const meshDef = g.meshes[nodeDef.mesh];
        for (const pr of meshDef.primitives) {
          const geo = new T.BufferGeometry();
          if (typeof pr.attributes.POSITION === 'number') {
            geo.setAttribute('position', readAttribute(pr.attributes.POSITION, false));
          }
          if (typeof pr.attributes.NORMAL === 'number') {
            geo.setAttribute('normal', readAttribute(pr.attributes.NORMAL, false));
          }
          const hasColor = typeof pr.attributes.COLOR_0 === 'number';
          if (hasColor) {
            geo.setAttribute('color', readAttribute(pr.attributes.COLOR_0, true));
          }
          if (typeof pr.indices === 'number') {
            geo.setIndex(readAttribute(pr.indices, false));
          }
          const baseMat = (typeof pr.material === 'number' && materials[pr.material])
            ? materials[pr.material]
            : new T.MeshStandardMaterial({ color: 0xCBD5E1, metalness: 0.3, roughness: 0.42 });
          const finalMat = hasColor ? baseMat.clone() : baseMat;
          if (hasColor) finalMat.vertexColors = true;
          const mesh = new T.Mesh(geo, finalMat);
          mesh.castShadow = false;
          mesh.receiveShadow = false;
          group.add(mesh);
        }
      }

      if (Array.isArray(nodeDef.children)) {
        for (const childIdx of nodeDef.children) {
          group.add(buildNode(childIdx));
        }
      }
      return group;
    };

    const root = new T.Group();
    const sceneDef = (g.scenes && g.scenes[g.scene || 0]) || { nodes: [] };
    for (const rIdx of (sceneDef.nodes || [])) {
      root.add(buildNode(rIdx));
    }
    return root;
  }

const templates=new Map(), T=g.THREE;
const slotNames=['body','rotor','drive','battery','aero','thrust'];
const colors={ion:'Ion',dive:'Dive',arctic:'Arctic'};
function keyOf(opt){
  const skin=colors[String(opt.skin||'Ion').toLowerCase()];
  if(typeof skin!=='string')throw Error('Invalid skin');
  const levels=g.AX07V2.stats(opt.equipped||Array(6).fill(3)).levels;
  return {skin, levels, key:skin+':'+levels.join('')};
}
function get(url){
 if(!templates.has(url)){
  const p=Promise.resolve().then(()=>g.AF1Graphics.binary(url)).then(b=>parseGlbScene(b,T))
   .catch(err=>{templates.delete(url);throw err});
  templates.set(url,p)
 }
 return templates.get(url)
}
function combine(templates,lod){
 const root=new T.Group(),w=new T.Group();root.add(w);
 w.name='AX07R_Mix_'+lod;
 const slices=[];
 let n=0,m=0;
 for(let i=0;i<6;i++){
  if(lod==='Near'&&i===3)continue;
  const shell=templates[i].getObjectByName('Shell');
  const [v,count,j,size]=shell.userData.ranges[slotNames[i]];
  slices.push({geo:shell.children[0].geometry,v,count,j,size});
  n+=count;m+=size;
 }
 const geo=new T.BufferGeometry();
 for(const k of ['position','normal','color']){
  let a=new Float32Array(n*3),to=0;
  for(const {geo:g,v,count} of slices){
   a.set(g.attributes[k].array.subarray(v*3,(v+count)*3),to);to+=count*3
  }
  geo.setAttribute(k,new T.BufferAttribute(a,3))
 }
 const index=new Uint16Array(m);let base=0,ptr=0;
 for(const {geo:g,v,count,j,size} of slices){
  for(let h=j;h<j+size;h++)index[ptr++]=g.index.array[h]-v+base;
  base+=count
 }
 geo.setIndex(new T.BufferAttribute(index,1));geo.computeBoundingSphere();
 let shell=new T.Group();shell.name='Shell';w.add(shell);
 shell.add(new T.Mesh(geo,templates[0].getObjectByName('Shell').children[0].material));
 if(lod==='Near'){
  for(const name of ['Rotor_FL','Rotor_FR','Rotor_RL','Rotor_RR'])w.add(templates[1].getObjectByName(name).clone(true));
  w.add(templates[3].getObjectByName('NearPack').clone(true));
  w.add(templates[5].getObjectByName('Tail_impeller').clone(true));
 }
 return {root,geo}
}
async function spawnRaceCraft(opt={}){
 const {skin,levels,key}=keyOf(opt),uniform=levels.every(v=>v===levels[0]);
 const base=(opt.base||'./game-assets/ax07-v2/').replace(/\/?$/,'/');
 const part=(i,l)=>get(base+'lod/T'+levels[i]+'/AX-07R-'+skin+'-'+l+'.glb');
 const load=l=>uniform?part(0,l):Promise.all(levels.map((_,i)=>part(i,l)));
 // For mixed close-ups request only the six selected modules, never five full craft.
 const detail=!opt.focus?null:uniform?part(0,'Full'):Promise.all(levels.map((v,i)=>
  get(base+skin.toLowerCase()+'/models/'+slotNames[i]+v+'.glb')));
 const [race,near,full]=await Promise.all([load('Race'),load('Near'),detail]);
 const release=[];
 function geometry(t,l){
  if(uniform||!t)return t;
  if(l==='Full'){
    const grp=new T.Group();t.forEach(x=>grp.add(x.clone(true)));return grp
  }
  const {root,geo}=combine(t,l);release.push(geo);return root;
 }
 const ctrl=g.AF1AutoLOD.createFlightLOD(T,{Race:geometry(race,'Race'),Near:geometry(near,'Near'),
  Full:geometry(full,'Full'),forwardZ:opt.forwardZ!==false,fadeSeconds:opt.fadeSeconds??.25});
 const cleanup=ctrl.dispose;ctrl.dispose=()=>{cleanup();release.forEach(v=>v.dispose());release.length=0};
 ctrl.key=key;
 const packs=['Battery','NearPack'].map(n=>ctrl.root.getObjectByName(n)).filter(Boolean);
 ctrl.packs=packs.map(node=>({node,y:node.position.y}));
 return ctrl;
}
function service(bay,ctrl,u,scale=.34){
 const packs=ctrl?.packs||[];
 g.AF1Motion.place(bay,packs[0]||null,u,scale);
 for(let i=1;i<packs.length;i++)g.AF1Motion.place(null,packs[i],u,scale);
}
// Only after all active controllers are disposed.
function clearCache(){
 for(const p of templates.values())p.then(model=>model.traverse(x=>{if(x.isMesh){x.geometry.dispose();x.material.dispose()}})).catch(()=>{});
 templates.clear()
}
// Preview buffers are shared, but the viewer owns the parsed meshes and materials.
// Never hand it race templates, which remain live across garage sessions.
async function previewNear(opt) {
 const {skin,levels}=keyOf(opt),local=new Map();
 for(const n of levels)if(!local.has(n))local.set(n,
   g.AF1Graphics.binary('./game-assets/ax07-v2/lod/T'+n+'/AX-07R-'+skin+'-Near.glb')
     .then(buffer=>parseGlbScene(buffer,T)));
 const parts=await Promise.all(levels.map(n=>local.get(n)));
 return local.size===1 ? parts[0] : combine(parts,'Near').root;
}
g.AX07Flight={spawnRaceCraft,keyOf,service,clearCache,previewNear};
})(window);
