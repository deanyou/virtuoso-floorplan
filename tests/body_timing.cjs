"use strict";
// Timings use the driver's monotonic clock, not browser trace timestamps.
// Overlap measures coexistence, not causation or actual CPU time.
function overlap(a,b,c,d) {
  return Math.max(0,Math.min(b,d)-Math.max(a,c));
}
function analyse(body,gesture) {
  if(!body||!gesture)return null;
  const {responseAt,start,end}=body, {begin,moved,released,observed,end:finish}=gesture;
  if(![responseAt,start,end,begin,moved,released,observed,finish].every(Number.isFinite)||
     responseAt>start||start>end||begin>moved||moved>released||released>observed||observed>finish)return null;
  return {durationMs:end-start,queueMs:start-responseAt,
    moveOverlapMs:overlap(start,end,begin,moved),
    dispatchOverlapMs:overlap(start,end,begin,released),
    verdictOverlapMs:overlap(start,end,released,observed),
    frameOverlapMs:overlap(start,end,observed,finish),
    e2eOverlapMs:overlap(start,end,begin,finish),
    bytes:Number.isFinite(body.bytes)&&body.bytes>=0?body.bytes:null};
}
module.exports={analyse,overlap};
