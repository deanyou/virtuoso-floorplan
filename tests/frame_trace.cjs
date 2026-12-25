"use strict";
// Diagnostic only: names depend on the Chromium build. Presence of a trace
// event does not imply the frame reached a physical display.
const mainTasks=new Set(["RunTask","ThreadControllerImpl::RunTask"]);
const mainWork=new Set(["UpdateLayoutTree","Layout","PrePaint","Paint"]);
const compositor=new Set([
  "BeginFrame","BeginImplFrame","DrawFrame","SubmitCompositorFrame",
  "Display::DrawAndSwap","FramePresented","PipelineReporter"
]);
const relevant=e=>mainTasks.has(e.name)||mainWork.has(e.name)||compositor.has(e.name)||
  e.name.startsWith("wire-frame-");
const sameThread=(a,b)=>a.pid===b.pid&&a.tid===b.tid;
function busy(rows,from,to) {
  const intervals=rows.filter(e=>Number.isFinite(e.dur)&&e.dur>0&&e.ts<to&&e.ts+e.dur>from)
    .map(e=>[Math.max(from,e.ts),Math.min(to,e.ts+e.dur)]).sort((a,b)=>a[0]-b[0]);
  let total=0,longest=0,end=from;
  for(const [a,b] of intervals) {
    total+=Math.max(0,b-Math.max(end,a));
    end=Math.max(end,b);
    longest=Math.max(longest,b-a);
  }
  return {busyMs:total/1000,longestMs:longest/1000};
}
function analyse(events,count) {
  const valid=events.filter(e=>Number.isFinite(e.ts));
  const marks=new Map();
  for(const e of valid)if(e.name.startsWith("wire-frame-")) {
    if(!marks.has(e.name))marks.set(e.name,e);
    else marks.set(e.name,null);
  }
  const taskEvents=valid.filter(e=>mainTasks.has(e.name)&&e.ph==="X");
  const workEvents=valid.filter(e=>mainWork.has(e.name)&&e.ph==="X");
  const frameEvents=valid.filter(e=>compositor.has(e.name));
  const available=[...new Set(frameEvents.map(e=>e.name))].sort();
  const samples=Array.from({length:count},(_,i)=>{
    const a=marks.get("wire-frame-request-"+i),b=marks.get("wire-frame-first-"+i),
      c=marks.get("wire-frame-second-"+i);
    if(!a||!b||!c||!sameThread(a,b)||!sameThread(a,c)||a.ts>b.ts||b.ts>c.ts)return null;
    const tasks=taskEvents.filter(e=>sameThread(a,e));
    const work=workEvents.filter(e=>sameThread(a,e));
    function stage(from,to) {
      const markers=Object.fromEntries(available.map(name=>[name,
        frameEvents.filter(e=>e.name===name&&e.ts>=from&&e.ts<to).length]));
      return {gapMs:(to-from)/1000,mainTask:tasks.length?busy(tasks,from,to):null,
        layoutPaint:work.length?busy(work,from,to):null,markers};
    }
    return {first:stage(a.ts,b.ts),second:stage(b.ts,c.ts)};
  });
  return {samples,matched:samples.filter(Boolean).length,total:count,available};
}
module.exports={relevant,analyse,busy};
