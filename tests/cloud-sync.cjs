// Run with node tests/cloud-sync.cjs. In-memory fixtures only. No live network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const game = 'af1_game_save_v1';
const account = 'af1_workspace_v2:pilot';
const session = 'af1_cloud_session_v1';
const save = (activeLivery,coins=13000) => ({
  [game]: JSON.stringify({activeLivery,coins,round:2,seasonPoints:{p0:15}})
});
const row = (paint,version,coins) => ({
  user_id:'pilot', updated_at:new Date(1700000000000+version*1000).toISOString(),
  workspace_data:save(paint,coins)
});
function start({remote='dive',legacy=false}={}) {
  const base = row('ion',1);
  const db = {[session]:JSON.stringify({user:{id:'pilot',email:'qa@example.invalid'},
    access_token:'simulation',expires_at:9999999999999})};
  if (legacy) {
    db.af1_cloud_profile_v1=JSON.stringify(base);
    db.af1_auth_guest_backup_v1=JSON.stringify(save('dive',3100));
    db[game]=base.workspace_data[game];
  } else db[account]=JSON.stringify({base,data:save('arctic')});
  const x = {db,server:row(remote,2),calls:[],events:[],record:()=>JSON.parse(db[account])};
  const env = {
    name:'AF1_GAME_SAVE_V1:obsolete', navigator:{onLine:true},
    localStorage:{getItem:k=>db[k]??null,setItem:(k,v)=>db[k]=v,removeItem:k=>delete db[k]},
    addEventListener(){},dispatchEvent(e){x.events.push(e.type)},setTimeout(){},showAppToast(){},
    document:{readyState:'loading',addEventListener(){},getElementById(id){
      return id==='af1AccountModal'?{classList:{contains:()=>true}}:null;
    }},
    async fetch(url,opts) {
      x.calls.push(opts.method);
      if (x.fail) return {ok:false,status:503};
      if (opts.method==='GET') {
        if (x.pause) await x.pause;
        return {ok:true,text:async()=>JSON.stringify([x.server])};
      }
      assert.equal(opts.method,'PATCH');
      assert(decodeURIComponent(url).includes('updated_at=eq.'+x.server.updated_at));
      if (x.race) {
        x.race=false;
        x.server=row('dive',7,25000);
        return {ok:true,json:async()=>[]};
      }
      x.server={...x.server,...JSON.parse(opts.body)};
      return {ok:true,json:async()=>[x.server]};
    }
  };
  env.window=env;
  vm.createContext(env);
  for (const f of ['af1-workspace.js','af1-auth.js']) {
    const src=fs.readFileSync(path.join(__dirname,'..',f),'utf8');
    vm.runInContext(src.replace('  window.AF1Auth = {',
      '  window.qa={syncCloudNow,gameView,get state(){return {conflict,phase,busy,observed}}};window.AF1Auth = {'),env);
  }
  x.env=env;
  x.api=env.qa;
  x.sync=(choice,comparison=x.api.state.conflict)=>x.api.syncCloudNow(true,true,{choice,comparison});
  return x;
}
async function test() {
  let x=start({remote:'ion',legacy:true});
  assert.equal(x.env.name,'');
  assert.equal(x.db[game],save('dive',3100)[game]);
  assert.equal(x.env.AF1Workspace.getItem(game),save('ion')[game]);
  assert(await x.sync());
  assert.deepEqual(x.calls,['GET']);
  delete x.db[session];
  assert(!x.env.AF1Workspace.setItem(game,save('ion',1)[game]));
  assert.equal(x.db[game],save('dive',3100)[game]);

  x=start();
  assert.equal(await x.sync(),false);
  const c=x.api.state.conflict;
  assert.deepEqual(x.calls,['GET']);
  assert.equal(x.api.state.phase,'conflict');
  assert.equal(x.api.gameView(x.record().base.workspace_data).paint,'离子绿');
  assert.equal(x.api.gameView(c.remote.workspace_data).paint,'俯冲橙');
  assert.equal(x.api.gameView(c.local).paint,'冰川蓝');
  await x.sync();
  assert.equal(x.api.state.conflict,c);
  x.server=row('dive',4,23000);
  assert.equal(await x.sync('local',c),false);
  assert(!x.calls.includes('PATCH'));
  assert.equal(x.api.gameView(x.api.state.conflict.remote.workspace_data).coins,'23,000');
  assert.equal(await x.sync('cloud',c),false);
  assert(await x.sync('local'));
  assert.equal(x.server.workspace_data[game],save('arctic')[game]);
  assert.equal(x.calls.filter(m=>m==='PATCH').length,1);
  assert.equal(x.api.state.conflict,null);
  assert.equal(await x.sync('local',c),false);
  assert.equal(x.api.state.phase,'synced');

  x=start();
  await x.sync();
  assert(await x.sync('cloud'));
  assert.equal(x.record().data[game],save('dive')[game]);
  assert(!x.calls.includes('PATCH'));

  x=start();
  await x.sync();
  x.race=true;
  assert.equal(await x.sync('local'),false);
  assert.equal(x.api.state.phase,'conflict');
  assert.equal(x.api.gameView(x.api.state.conflict.remote.workspace_data).coins,'25,000');
  assert.equal(x.record().data[game],save('arctic')[game]);

  x=start({remote:'ion'});
  x.env.navigator.onLine=false;
  assert.equal(await x.sync(),false);
  assert.equal(x.api.state.phase,'offline');
  assert.equal(x.calls.length,0);
  x.env.navigator.onLine=true;
  let resolve;
  x.pause=new Promise(r=>resolve=r);
  const p=x.sync();
  await new Promise(setImmediate);
  assert(x.api.state.busy);
  assert.equal(x.api.state.phase,'syncing');
  resolve();
  assert(await p);
  assert.equal(x.api.state.phase,'synced');
  assert.equal(x.server.workspace_data[game],save('arctic')[game]);
  x.env.AF1Workspace.setItem(game,save('arctic')[game]);
  assert.equal(x.events.length,0);

  x=start();
  x.fail=true;
  assert.equal(await x.sync(),false);
  assert.equal(x.api.state.phase,'pending');
  assert.equal(x.api.state.observed,null);
  assert.deepEqual(x.calls,['GET']);
  x.fail=false;
  x.server.user_id='someone-else';
  assert.equal(await x.sync(),false);
  assert.deepEqual(x.calls,['GET','GET']);
  assert.equal(x.record().data[game],save('arctic')[game]);
  console.log('OK migration, guest recovery, stale tab, conflicts, both resolutions, conditional write, offline recovery, no-op, read failure, identity');
}
test().catch(e=>{console.error(e);process.exit(1)});
