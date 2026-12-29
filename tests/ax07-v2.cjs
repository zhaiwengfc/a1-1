// Run with Node from a checkout. No packages, network or browser required.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../game-assets/ax07-v2');
const {slots,stats,apply} = require(path.join(root,'physics.js'));
const full = n => Array(6).fill(n);
assert.equal(stats(full(1)).top,275);
assert.equal(stats(full(3)).top,344);
assert.equal(stats(full(3)).score,280);
assert.equal(stats(full(5)).score,286);
assert.equal(stats(full(5)).mass,456);
assert.throws(()=>stats(['rotor1',1,1,1,1,1]));
for (let i=0;i<5**6;i++) {
  const eq=slots.map((_,j)=>1+Math.floor(i/5**j)%5);
  const s=stats(eq);
  const ids=Object.fromEntries(slots.map((k,j)=>[k,k+eq[j]]));
  assert.deepEqual(stats(ids),s);
  const saved=eq.reduce((sum,n,j)=>sum+(n===5?[7,4,3,5,3,2][j]:0),0);
  assert.equal(s.mass,480-saved);
  const pro=stats(eq.map(n=>Math.min(n,3)));
  for(const k of ['top','acceleration','corner','climb','drain']) assert.equal(s[k],pro[k]);
  assert.equal(s.score,pro.score+eq.filter(n=>n===5).length);
  assert.ok(Math.abs(s.wear-pro.wear*(1-saved/100))<1e-10);
  for(const pace of ['std','attack','eco']) {
    const mod=apply(s,.65,.4,pace);
    assert.equal(mod.drain,pro.drain*(pace==='attack'&&eq[3]===5?.92:1));
    assert.equal(mod.wear,s.wear);
  }
}
for (const skin of ['ion','arctic','dive']) {
  const dir=path.join(root,skin);
  const list=require(path.join(dir,'manifest.json'));
  assert.equal(new Set(list.map(p=>p.id)).size,30);
  for(const p of list) {
    assert.equal(fs.statSync(path.join(dir,p.model)).size,p.bytes);
    assert.ok(fs.statSync(path.join(dir,p.preview)).size);
    assert.ok(fs.statSync(path.join(dir,'cards','full'+p.level+'.webp')).size);
  }
}
const models=require(path.join(root,'lod/manifest.json'));
assert.equal(new Set(models.map(m=>m.file)).size,45);
for(const m of models) {
  const buf=fs.readFileSync(path.join(root,'lod',m.file));
  assert.equal(buf.length,m.bytes);
  const gltf=JSON.parse(buf.toString('utf8',20,20+buf.readUInt32LE(12)));
  const named=n=>gltf.nodes.find(x=>x.name===n);
  if(m.level==='Full') assert.ok(named('Battery'));
  else {
    if(m.level==='Near') assert.ok(named('NearPack'));
    for(const k of slots) if(k!=='battery'||m.level==='Race')
      assert.ok(named('Shell').extras.ranges[k].length===4);
  }
}
console.log('AX-07R 2.0.1 OK: 15625 builds, 3 liveries, 45 race assets');
