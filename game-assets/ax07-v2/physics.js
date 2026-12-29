/* AX-07R 2.0.1 · deterministic game parameters, no I/O / persistence */
(function(root){
'use strict';
const slots=['body','rotor','drive','battery','aero','thrust'];
const labels=['机身','旋翼','电驱','电池','气动件','尾推'];
const grades=['普通','进阶','专业','品牌合作','珍藏环保'];
const colors=['#8b929b','#2979ee','#ef8016','#dc3544','#089966'];
const impact=['高速稳定','爬升效率','出弯加速','电池续航','弯道速度','直线极速'];
const factor=[0,0,.5,1,1,1];
// T3 / T4 share the same coefficient. Eco has no extra raw power.
function stats(config){
 const levels=slots.map((key,i)=>{
 const n=Array.isArray(config)?config[i]:config[key];
 if(typeof n==='string'&&n.startsWith(key)&&/^[1-5]$/.test(n.slice(key.length)))return +n.slice(-1);
 if(Number.isInteger(n)&&n>=1&&n<=5)return n;
 throw Error('Invalid AX-07R slot: '+key);
 });
 const [body,rotor,drive,pack,aero,thrust]=levels.map(n=>factor[n]);
 const saved=levels.reduce((s,v,i)=>s+(v===5?[7,4,3,5,3,2][i]:0),0),eco=saved/24;
 const mass=480-saved;
 const top=275+9*body+6*rotor+12*drive+6*pack+10*aero+26*thrust;
 const drain=(1-.065*pack)*(1-.02*rotor);
 const wear=(1-.04*pack)*(1-.24*eco);
 const acceleration=1+.16*drive+.04*rotor;
 const corner=.045*aero+.025*body;
 const climb=1-.32*rotor;
 // Each core subsystem earns 30 points with its full performance package.
 // Eco adds 1 per equipped slot, never an additional race multiplier.
 const score=100+30*(body+rotor+drive+pack+aero+thrust)+levels.filter(v=>v===5).length;
 return {levels,score,mass,top,drain,wear,acceleration,corner,climb,eco,seconds:100/(1.02*1.15*drain)};
}
// Re-evaluate on each step. Non-battery parts cannot enable attack savings.
function apply(s,load,climbFraction,pace='balanced'){
 const active=pace==='attack' && s.levels[3]===5;
 return {cornerAdd:s.corner*load,accel:s.acceleration,climbCost:.022*climbFraction*s.climb,drain:s.drain*(active ? 0.92 : 1),wear:s.wear};
}
// v178 centerlines, resampled at equal arc steps. Rolling start, dry solo lap.
function bench(s,track,pace='balanced',laps=3){
 const speed={attack:1.09,balanced:1,eco:.90}[pace],power={attack:1.38,balanced:1,eco:.65}[pace],stress={attack:1.4,balanced:1,eco:.65}[pace];
 let v=0,time=0,energy=0,loss=0,peak=0;
 const usage=[0],trace=[0],n=track.profile.length;
 for(let lap=-1;lap<laps;lap++){
  for(const [load,rise] of track.profile){
   const m=apply(s,load,rise,pace),effort=m.climbCost+.014*load;
   const target=s.top*speed*(track.straight+(track.corner-track.straight)*load*.87+m.cornerAdd)*(1-effort);
   const dt=6200/n/Math.max(100,v);
   v+=(target-v)*(-Math.expm1(-dt*(target<v?5.35:3.85*m.accel)));
   if(lap<0)continue;
   peak=Math.max(peak,v);
   const elapsed=6200/n/v;
   time+=elapsed;trace.push(time);
   energy+=elapsed*1.02*power*1.15*(1+effort)*m.drain;
   usage.push(energy);loss+=elapsed*.18*1.02*stress*m.wear;
  }
 }
 return {time,energy,loss,peak,trace,usage,lap:time/laps,range:100*laps/energy,stops:Math.max(0,Math.ceil(energy/100)-1)};
}
const api={slots,labels,grades,colors,impact,stats,bench,apply};
if(typeof module!=='undefined'&&module.exports)module.exports=api;
else root.AX07V2=api;
})(globalThis);
