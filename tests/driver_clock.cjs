"use strict";
// A renderer trace mark made by an untimed evaluate must fall between
// the Node driver's call and return. Intersect multiple brackets instead
// of assuming the browser/Node clocks have an identical origin.
const relevant=e=>e.name.startsWith("wire-clock-sync-");
function calibrate(events,probes) {
  let lo=-Infinity,hi=Infinity,matched=0;
  for(const {name,before,after} of probes) {
    const rows=events.filter(e=>e.name===name&&Number.isFinite(e.ts));
    if(rows.length!==1||!Number.isFinite(before)||!Number.isFinite(after)||after<before)continue;
    const t=rows[0].ts/1000;
    lo=Math.max(lo,t-after);hi=Math.min(hi,t-before);matched++;
  }
  // Do not select a convenient subset when brackets disagree.
  return matched===probes.length&&matched>=2&&lo<=hi?{lo,hi,matched}:null;
}
function analyse(events,probes,calls,acks) {
  const clock=calibrate(events,probes);
  const samples=calls.map(({begin,end},i)=>{
    const a=acks[i];
    if(!clock||!a||!Number.isFinite(begin)||!Number.isFinite(end)||end<begin||
       !Number.isFinite(a.sendUs)||!Number.isFinite(a.ackUs)||a.ackUs<a.sendUs)return null;
    const send=a.sendUs/1000,ack=a.ackUs/1000;
    const pre=[send-clock.hi-begin,send-clock.lo-begin];
    const post=[end-ack+clock.lo,end-ack+clock.hi];
    const outside=end-begin-(ack-send);
    if(pre[1]<0||post[1]<0||outside<0)return null;
    // Nonnegative intervals, constrained by the total time outside ACK.
    const before=[Math.max(0,pre[0]),Math.min(outside,pre[1])];
    const after=[Math.max(0,post[0]),Math.min(outside,post[1])];
    if(before[0]>before[1]||after[0]>after[1])return null;
    return {beforeSendMs:before,afterAckMs:after,outsideAckMs:outside};
  });
  return {samples,matched:samples.filter(Boolean).length,total:calls.length,
    calibration:clock?{matched:clock.matched,widthMs:clock.hi-clock.lo}:null};
}
module.exports={relevant,calibrate,analyse};
