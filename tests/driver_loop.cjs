"use strict";
const {performance,PerformanceObserver}=require("node:perf_hooks");

function gcOverlap(entries,from,to) {
  if(!Number.isFinite(from)||!Number.isFinite(to)||to<from)return null;
  const spans=entries.filter(e=>Number.isFinite(e.startTime)&&Number.isFinite(e.duration)&&
    e.duration>0&&e.startTime<to&&e.startTime+e.duration>from)
    .map(e=>[Math.max(from,e.startTime),Math.min(to,e.startTime+e.duration)])
    .sort((a,b)=>a[0]-b[0]);
  let end=from,ms=0;
  for(const [a,b] of spans) {
    ms+=Math.max(0,b-Math.max(a,end));
    end=Math.max(end,b);
  }
  return {ms,count:spans.length};
}
function analyse(entries,calls,gcAvailable) {
  const samples=calls.map(({begin,moved,released,end,elu})=>{
    if(![begin,moved,released,end].every(Number.isFinite)||begin>moved||moved>released||released>end)return null;
    const validElu=elu&&[elu.active,elu.idle,elu.utilization].every(Number.isFinite);
    return {moveGc:gcAvailable?gcOverlap(entries,begin,moved):null,
      dispatchGc:gcAvailable?gcOverlap(entries,begin,released):null,
      e2eGc:gcAvailable?gcOverlap(entries,begin,end):null,
      // ELU active is event-loop active wall time, not on-CPU time.
      elu:validElu?{activeMs:elu.active,idleMs:elu.idle,utilization:elu.utilization}:null};
  });
  return {gcAvailable,matched:samples.filter(Boolean).length,total:calls.length,samples};
}
function probe() {
  const entries=[];
  const collect=rows=>{for(const e of rows)entries.push({startTime:e.startTime,duration:e.duration});};
  const gcAvailable=PerformanceObserver.supportedEntryTypes.includes("gc");
  let observer;
  if(gcAvailable) {
    observer=new PerformanceObserver(list=>collect(list.getEntries()));
    observer.observe({entryTypes:["gc"]});
  }
  return {
    before:()=>performance.eventLoopUtilization(),
    after:before=>performance.eventLoopUtilization(before),
    async finish(calls) {
      if(observer) {
        await new Promise(resolve=>setImmediate(resolve));
        collect(observer.takeRecords());
        observer.disconnect();
      }
      return analyse(entries,calls,gcAvailable);
    }
  };
}
module.exports={gcOverlap,analyse,probe};
