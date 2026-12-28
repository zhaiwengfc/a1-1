/* AF1 | P0 · 独立视觉层，单位为秒、弧度、世界单位。 */
(function (host) {
  'use strict';
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(x,hi));
  function smooth(t,a=0,b=1) {
    const u=clamp((t-a)/(b-a),0,1);
    return u*u*u*(10+u*(-15+6*u));
  }
  // u = 1 - pitTimer / 本次维修初始时长。只受比赛时钟驱动，暂停时保持。
  function service(u) {
    const reach=smooth(u,.015,.21)-smooth(u,.78,.98);
    const drop=smooth(u,.23,.43)-smooth(u,.57,.77);
    const tool=smooth(u,.13,.24)-smooth(u,.76,.87);
    return {shoulder:reach*.26,elbow:-reach*.34,wrist:reach*.16,tool:tool*Math.PI,
            liftY:2.75-.55*drop,batteryY:-.55*drop};
  }
  // heading = atan2(tan.x,tan.z)，右转为正，+Z 朝前。dt 为模拟时间差。
  function attitude(state, heading, speedKmh, dt, inPit=false) {
    if (!state || dt>.3) return {heading,speedKmh,roll:0,pitch:0};
    if (dt<=0) return state;
    const dh=Math.atan2(Math.sin(heading-state.heading),Math.cos(heading-state.heading));
    const bank=inPit?0:clamp(-dh/dt*speedKmh/300,-.40,.40);
    const pitch=inPit?0:clamp((speedKmh-state.speedKmh)/dt*.0011,-.115,.095);
    const follow=(a,b,tau,limit)=>a+clamp((b-a)*(-Math.expm1(-dt/tau)),-limit*dt,limit*dt);
    return {heading,speedKmh,roll:follow(state.roll,bank,.23,1.15),pitch:follow(state.pitch,pitch,.18,.58)};
  }
  // 独立预演采用 4.2 的悬停高度差。放飞队列由比赛引擎管理。
  function hover(t) {
    return 4.2*smooth(t,0,1.5)+.035*Math.sin(3.5*(t-1.5))*smooth(t,1.5,1.95);
  }
  host.AF1Motion={smooth,service,attitude,hover};
})(typeof window==='undefined'?globalThis:window);
// Shared by the pit camera and the inspection view. All lengths are world units.
(function(M){
  function place(bay, battery, u, scale=.34) {
    const pose=M.service(u);
    if (bay) {
      bay.arms.forEach((arm,i)=>{
        for (const joint of ['shoulder','elbow','wrist']) {
          if (arm[joint]) arm[joint].rotation.x=arm[joint+'RestX']+pose[joint];
        }
        if (arm.tool) arm.tool.rotation.y=arm.toolRestY+(i%2 ? -1 : 1)*pose.tool;
      });
      if (bay.lift) bay.lift.position.y=pose.liftY;
    }
    if (battery) battery.node.position.y=battery.y+pose.batteryY/scale;
  }
  // Exit has only 1/1.15 seconds. Use its first part when the queue releases immediately.
  function departure(elapsed, exitProgress) {
    const t=Math.max(0,Math.min(1,exitProgress));
    const height=M.hover(elapsed+(1.5/.44-1/1.15)*t);
    return {dy:(height-4.2)*(1-M.smooth(t,0,.48)),u:t*M.smooth(t,0,.56)};
  }
  // Unwrapped yaw follows a single half-turn, even across the +/-pi boundary.
  function approachYaw(outbound,t) {
    return outbound+Math.PI*M.smooth(t,.10,.94);
  }
  Object.assign(M,{place,departure,approachYaw});
})(window.AF1Motion);
