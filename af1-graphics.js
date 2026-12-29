// Shared display policy. Keep simulation time independent of display resolution.
(function (global) {
  'use strict';
  const compact = () => matchMedia('(max-width:1023px), (pointer:coarse)').matches;
  const limited = () => (navigator.deviceMemory || 8) <= 4 ||
    (navigator.hardwareConcurrency || 8) <= 4 || !!navigator.connection?.saveData;
  const lowData = () => {
    const c = navigator.connection;
    return !!(c && (c.saveData || ['slow-2g','2g','3g'].includes(c.effectiveType)));
  };
  const light = () => compact() || limited();
  const ratio = () => Math.min(devicePixelRatio || 1, limited() ? 1 : compact() ? 1.25 : 2);

  // Each renderer has its own observation window. Ignore background gaps and HD capture.
  function adaptive() {
    let factor = 1, start = 0, last = 0, frames = 0, fast = 0;
    return {
      ratio: () => Math.max(0.65, ratio() * factor),
      sample(now, hd) {
        if (hd || document.hidden || !start || now - last > 750) {
          start = last = now;
          frames = fast = 0;
          return false;
        }
        last = now;
        frames++;
        if (now - start < 2000) return false;
        const fps = frames * 1000 / (now - start);
        const old = factor;
        fast = fps >= 28 ? fast + 1 : 0;
        if (fps < 22) factor = Math.max(0.6, factor - 0.2);
        if (fast >= 4) { factor = Math.min(1, factor + 0.2); fast = 0; }
        start = now;
        frames = 0;
        return old !== factor;
      }
    };
  }

  // Dedicated canvas leaves the WebGL context intact for browser recovery.
  function createMap(canvas) {
    const g = canvas.getContext('2d');
    if (!g) throw new Error('设备不支持 Canvas 2D');
    let w, h, path, points, circuitId, offset, span, top, scale, midX, midZ;
    function resize() {
      const box = canvas.parentElement;
      w = Math.max(1, box.clientWidth);
      h = Math.max(1, box.clientHeight);
      const pr = Math.min(devicePixelRatio || 1, 1.5);
      canvas.width = Math.round(w * pr);
      canvas.height = Math.round(h * pr);
      g.setTransform(pr, 0, 0, pr, 0, 0);
      // The desktop HUD covers both sides of the full-width scene.
      const desktop = matchMedia('(min-width:1024px)').matches;
      offset = desktop ? w * .23 : 0;
      span = desktop ? w * .54 : w;
      top = 49;
      path = null;
    }
    const routes = new Map();
    let pit,outline,ribbon;
    function route(circuit) {
      // The small route JSON also describes the pit lanes, without any GLB download.
      if (!routes.has(circuit.id)) {
        routes.set(circuit.id, null);
        fetch('./game-assets/tracks/' + circuit.id + '.json')
          .then(r => r.ok ? r.json() : null).then(data => {
            const v = data?.routes;
            if (!v || !['main','entry','approach','clear','exit'].every(k =>
              Array.isArray(v[k]) && v[k].length>2 && v[k].every(p => Array.isArray(p) && p.length===3 && p.every(Number.isFinite)))) return;
            routes.set(circuit.id,v);
            if (circuitId === circuit.id) path = null;
          }).catch(() => {}); // file:// preview keeps the built-in circuit
      }
      const data = routes.get(circuit.id);
      const vec = ([x,y,z]) => data ? new THREE.Vector3(.90*x,y,.90*z) :
        new THREE.Vector3(1.98*x,1.8*(y-22)+122,1.98*z);
      pit = data && ['entry','approach','clear','exit'].map(k => data[k].map(vec));
      const curve = data ? new THREE.CatmullRomCurve3(data.main.slice(0,-1).map(vec),true)
        : new THREE.CatmullRomCurve3(circuit.points.map(vec),true,'catmullrom',0.5);
      points = curve.getSpacedPoints(480);
      circuitId = circuit.id;
      const bounds = new THREE.Box3().setFromPoints(pit ? points.concat(...pit) : points);
      midX = (bounds.max.x + bounds.min.x) / 2;
      midZ = (bounds.max.z + bounds.min.z) / 2;
      scale = Math.max(0.01,Math.min((span - 64)/(bounds.max.x-bounds.min.x),(h-top-60)/(bounds.max.z-bounds.min.z)));
      path = new Path2D();
      points.forEach((p,i) => path[i ? 'lineTo' : 'moveTo'](...project(p)));
      path.closePath();
      // Two closed rings are cached until the course or viewport changes.
      function strip(padding) {
        const shape=new Path2D();
        for(const sign of [1,-1]){
          for(let k=0;k<480;k++){
            const i=sign===1?k:479-k;
            const a=points[(i+479)%480],b=points[(i+1)%480];
            const dx=b.x-a.x,dz=b.z-a.z,[x,y]=project(points[i]);
            const shift=sign*(6.5*circuit.widthAt(i/480)+padding)/(Math.hypot(dx,dz)||1);
            shape[k?'lineTo':'moveTo'](x-dz*shift,y+dx*shift);
          }
          shape.closePath();
        }
        return shape;
      }
      outline=strip(2);ribbon=strip(0);
    }
    function project(p) {
      return [offset + span/2 + (p.x-midX)*scale, (h+top-20)/2 + (p.z-midZ)*scale];
    }
    function dot(x,y,r,color,border) {
      g.beginPath(); g.arc(x,y,r,0,Math.PI*2);
      g.fillStyle=color; g.fill();
      g.lineWidth=1.6; g.strokeStyle=border; g.stroke();
    }
    function mapPosition(p) {
      const t=((p.progress%1+1)%1)*480,i=Math.min(479,Math.floor(t));
      const a=project(points[i]),b=project(points[i+1]),dx=b[0]-a[0],dy=b[1]-a[1];
      const side=Math.max(-6,Math.min(6,p.laneOffset*.387))/(Math.hypot(dx,dy)||1);
      return [a[0]+dx*(t-i)-dy*side,a[1]+dy*(t-i)+dx*side];
    }
    function draw(circuit, pilots) {
      if (!w) resize();
      if (!path || circuit.id !== circuitId) route(circuit);
      g.fillStyle='#f5f8fb'; g.fillRect(0,0,w,h);
      g.fillStyle='#dbe3eb';
      for (let x=12;x<w;x+=22) for(let y=12;y<h;y+=22) g.fillRect(x,y,1.5,1.5);
      g.lineJoin='round';
      g.fillStyle='#fff';g.fill(outline,'evenodd');
      g.fillStyle='#344356';g.fill(ribbon,'evenodd');
      g.strokeStyle='#92a4b6';g.lineWidth=1;g.stroke(path);
      if (pit) pit.forEach((segment,i) => {
        g.beginPath();
        segment.forEach((p,j) => g[j ? 'lineTo' : 'moveTo'](...project(p)));
        g.strokeStyle=i < 2 ? '#cd8700' : '#0284c7'; g.lineWidth=2.5; g.stroke();
      });
      const [sx,sy]=project(points[0]);
      g.fillStyle='#fff';g.fillRect(sx-4,sy-4,8,8);
      let player;
      for (const pilot of pilots) {
        if (pilot.isPlayer) { player=pilot; continue; }
        if (pilot.dnf || pilot.inPit) continue;
        dot(...mapPosition(pilot),4,pilot.color,'#fff');
      }
      if (!player) return;
      let position = points[Math.round(((player.progress % 1 + 1)%1)*480)];
      if (pit && player.inPit) {
        const phase = player.pitPhase;
        const i = phase==='entry' ? 0 : phase==='exit' ? 3 : phase==='exit_funnel' ? 2 : 1;
        const u = i===0 || i===3 ? player.pitProgress :
          phase==='approach' || i===2 ? player.pitSubProgress : 1;
        position = pit[i][Math.round(Math.max(0, Math.min(1,u||0))*(pit[i].length-1))];
      }
      const [x,y]=player.inPit?project(position):mapPosition(player);
      dot(x,y,8,'#facc15','#17283b');
      dot(x,y,2,'#17283b','#17283b');
      g.textAlign='center';g.font='bold 12px sans-serif';g.fillStyle='#13283c';
      const name=player.inPit ? '进站中' : '我';
      g.strokeStyle='#fff';g.lineWidth=3;g.strokeText(name,x,y-13);
      g.fillText(name,x,y-13);
      g.fillText('2D 战术图   ·   我的排名  '+player.rank+' / '+pilots.length,offset+span/2,h-12);
    }
    return {resize,draw,canvas};
  }
  // Compressed responses are optional. On legacy WebViews use the standard GLB.
  async function binary(url) {
    if (global.DecompressionStream && url.startsWith('./game-assets/tracks/') && url.endsWith('.glb')) {
      try {
        const r = await fetch(url + '.gz?v=184');
        if (!r.ok) throw Error('compressed model unavailable');
        const bytes = new Uint8Array(await r.arrayBuffer());
        const raw = bytes[0] === 31 && bytes[1] === 139
          ? await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
          : bytes.buffer;
        const header = new DataView(raw);
        if (header.getUint32(0,true) === 0x46546c67 && header.getUint32(8,true) === raw.byteLength) return raw;
      } catch (_) {}
    }
    const response = await fetch(url.startsWith('./game-assets/tracks/') ? url+'?v=184' : url);
    if (!response.ok) throw Error('HTTP ' + response.status + ' ' + url);
    return response.arrayBuffer();
  }
  // Share only small Near buffers between garage, portal and racing.
  const displayModels = new Map();
  function model(url) {
    if (!url.endsWith('-Near.glb')) return binary(url);
    if (!displayModels.has(url)) displayModels.set(url, binary(url).catch(e => {
      displayModels.delete(url);
      throw e;
    }));
    return displayModels.get(url);
  }
  global.AF1Graphics = {light, limited, ratio, adaptive, createMap, lowData, binary:model};
})(window);
