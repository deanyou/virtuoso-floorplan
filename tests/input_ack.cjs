"use strict";
// Chromium trace names for the opt-in single-move drag diagnostic.
// They are not an API contract. Missing or ambiguous events yield null.
const names = {
  send:"InputRouterImpl::FilterAndSendWebInputEvent",
  receive:"WidgetInputHandlerImpl::DispatchEvent",
  move:"WidgetBaseInputHandler::OnHandleInputEvent",
  ack:"InputRouterImpl::MouseEventHandled"
};
const inputNames=new Set(Object.values(names));
const boundary=new Set(["pointerover","pointerout","mouseover","mouseout"]);
const relevant=e=>inputNames.has(e.name) ||
  (e.name==="EventDispatch" && boundary.has(e.args?.data?.type));
function lowerBound(rows,t) {
  let lo=0,hi=rows.length;
  while(lo<hi) {
    const mid=(lo+hi)>>>1;
    if(rows[mid].ts<t)lo=mid+1;else hi=mid;
  }
  return lo;
}
// Half-open time intervals. Never pair by rounded 64-bit trace IDs.
const range=(rows,from,to)=>rows.slice(lowerBound(rows,from),lowerBound(rows,to));
const one=rows=>rows.length===1?rows[0]:null;
const sameThread=(a,b)=>a.pid===b.pid && a.tid===b.tid;
function analyse(events,count,includeTimestamps=false) {
  const rows=events.filter(e=>Number.isFinite(e.ts)).sort((a,b)=>a.ts-b.ts);
  const namesAt=new Map();
  for(const e of rows) {
    if(!namesAt.has(e.name))namesAt.set(e.name,[]);
    namesAt.get(e.name).push(e);
  }
  const get=name=>namesAt.get(name)||[];
  const sends=get(names.send), receives=get(names.receive), moves=get(names.move),
    acks=get(names.ack), boundaries=get("EventDispatch");
  const browserMoves=sends.filter(e=>e.args?.type==="MouseMove");
  const rendererMoves=moves.filter(e=>e.args?.event==="MouseMove");
  const moveAcks=acks.filter(e=>e.args?.type==="MouseMove");
  const samples=Array.from({length:count},(_,i)=>{
    const down=one(get("wire-sample-down-"+i));
    const start=one(get("wire-sample-start-"+i));
    const end=one(get("wire-sample-end-"+i));
    if(!down || !start || !end || !sameThread(down,start) ||
       !sameThread(start,end) || down.ts>=start.ts || start.ts>end.ts)return null;
    const send=one(range(browserMoves,down.ts,start.ts+1));
    if(!send)return null;
    // The single-move driver waits before sending the next input. If the
    // trace has overlapping sends on that router, do not guess which ACK
    // or receiver belongs to this move.
    let next;
    for(let j=lowerBound(sends,send.ts+1);j<sends.length;j++) {
      if(sameThread(sends[j],send)){next=sends[j];break;}
    }
    if(range(sends,send.ts,send.ts+1).filter(e=>sameThread(e,send)).length!==1)return null;
    const ack=one(range(moveAcks,send.ts,next?.ts??Infinity).filter(e=>sameThread(e,send)));
    if(!ack)return null;
    const receive=one(range(receives,send.ts,start.ts+1).filter(e=>e.pid===start.pid));
    const move=receive && one(range(rendererMoves,receive.ts,ack.ts+1)
      .filter(e=>sameThread(e,start)));
    if(!move || !Number.isFinite(move.dur) || move.dur<0 || move.ts+move.dur>ack.ts)return null;
    const ms=t=>t/1000, finish=move.ts+move.dur;
    return {...(includeTimestamps?{sendUs:send.ts,ackUs:ack.ts}:{}),ackMs:ms(ack.ts-send.ts),deliveryMs:ms(receive.ts-send.ts),
      alignedWaitMs:ms(move.ts-receive.ts),handlerMs:ms(move.dur),
      returnMs:ms(ack.ts-finish),boundaryEvents:range(boundaries,move.ts,finish)
        .filter(e=>sameThread(e,move) && boundary.has(e.args?.data?.type)).length};
  });
  return {samples,matched:samples.filter(Boolean).length,total:count};
}
module.exports={relevant,analyse};
