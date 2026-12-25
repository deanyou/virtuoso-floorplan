"use strict";
const assert = require("node:assert/strict");
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { once } = require("node:events"), readline = require("node:readline");
const { chromium } = require("playwright");
const root = path.resolve(process.env.FLOORPLAN_PLUGIN_ROOT || path.join(__dirname,"../plugins/virtuoso-floorplan")), python = process.env.PYTHON || "python";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "floorplan-ui-")), work = path.join(tmp, "demo");
const env = { ...process.env, PYTHONUTF8: "1", FLOORPLAN_CHAT_ID: "browser-regression", FLOORPLAN_AGENT_NAME: "AI" };
const cmd = (name, ...args) => execFileSync(python, ["-B", path.join(root, "scripts", name), ...args], { env, encoding: "utf8" });
const worker = (...args) => JSON.parse(cmd("bridge.py", "--work", work, ...args));

async function main() {
  let server, browser;
  try {
    cmd("floorplan.py", "demo", "--work", work);
    const large=process.env.FLOORPLAN_BROWSER_100K==="1";
    if(large) {
      const file=path.join(work,"dist/routing-plan.js");
      const raw=fs.readFileSync(file,"utf8");
      const plan=JSON.parse(raw.slice(raw.indexOf("{"),raw.lastIndexOf("}")+1));
      const wires=plan.masters["demo/receiver"].wires;
      for(let i=0;i<100000;i++) {
        if(i<1024) {
          const x=(i%32)*.2, y=2+Math.floor(i/32)*.2;
          wires.push(["M6","GRID",x,y,x+.1,y,.08]);
          continue;
        }
        const x=100+Math.floor(i/4)*20+i%4*2;
        wires.push(["M3","LOCAL",x,100,x+2,100,.3]);
      }
      fs.writeFileSync(file,"globalThis.ROUTING_PLAN="+JSON.stringify(plan)+";");
    }
    worker("bind");
    server = spawn(python, ["-B", path.join(root, "scripts/bridge.py"), "--work", work, "serve", "--port", "0"], { env, stdio: ["ignore", "pipe", "inherit"] });
    const lines = readline.createInterface({ input: server.stdout });
    const [line] = await once(lines, "line");
    const url = line.match(/http:\/\/127\.0\.0\.1:\d+\//)[0];
    lines.close();

    browser = await chromium.launch({ ...(process.env.FLOORPLAN_BROWSER_BIN
      ? { executablePath: process.env.FLOORPLAN_BROWSER_BIN } : { channel: "chrome" }), headless: true });
    const page = await browser.newPage({ viewport: { width: 1520, height: 940 } });
    // Exercise the pointermove fallback on the standard default-mode run.
    if(!large && !process.env.FLOORPLAN_CORE_BIN)await page.addInitScript(()=>{
      document.addEventListener("pointerrawupdate",event=>event.stopImmediatePropagation(),true);
    });
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));

    // Audit the final drag position independently on a disposable copy.
    const paint=()=>page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true)))));
    const start=performance.now();
    await page.goto(url);
    await paint();
    const loaded=performance.now();
    await page.locator("#toggleRouting").click();
    await page.waitForSelector('[data-routing-layer="metals"][data-complete="1"]',{state:"attached"});
    await paint();
    const overlay=performance.now();
    const file = path.join(work,"dist/routing-plan.js");
    const saved = fs.readFileSync(file,"utf8");
    const frames = [];
    const bodyDetail=process.env.FLOORPLAN_DIAG_BODY==="1";
    const deferEvidence=process.env.FLOORPLAN_DEFER_EVIDENCE==="1";
    assert.ok(!deferEvidence || (large&&bodyDetail),"deferred evidence is diagnostic-only");
    const bodyProbe=bodyDetail?require("./body_timing.cjs"):null;
    const bodyTimings=[];
    page.on("response", response => {
      if(!response.url().endsWith("/api/wire-preview"))return;
      const request=response.request();
      const binary=request.headers()["content-type"]==="application/octet-stream";
      let edit;
      if(binary) {
        const buf=request.postDataBuffer();
        assert.equal(buf.length,56);
        assert.equal(buf.toString("ascii",0,4),"FPD1");
        edit={token:buf.toString("hex",4,20),base:buf.readUInt32LE(20),
          coords:[0,1,2,3].map(i=>buf.readDoubleLE(24+i*8))};
      } else edit=request.postDataJSON();
      if(!edit.warm && response.ok()) {
        const frame={edit,binary,
          serverMs:Number(response.headers()["server-timing"].split("dur=")[1]),
          summary:JSON.parse(response.headers()["x-floorplan-preview"])};
        if(!bodyProbe)frame.result=response.json();
        else {
          const header=response.headers()["content-length"];
          const body=frame.body={responseAt:performance.now(),bytes:header===undefined?null:Number(header)};
          let result;
          const read=()=>result??=(async()=>{
            body.start=performance.now();
            try {return await response.json();}
            finally {body.end=performance.now();}
          })();
          // The scored path above is unchanged. This optional experiment
          // moves the independent evidence retrieval outside the timer,
          // while still reading and comparing every warm full report.
          Object.defineProperty(frame,"result",{get:read});
          if(!deferEvidence)read();
        }
        frames.push(frame);
      }
    });
    const wire = page.locator("#svg [data-wire-layer=M4]").first();
    const box = await wire.boundingBox();
    const x = box.x+box.width/2, y = box.y+box.height/2;
    if(!large)assert.equal(await wire.locator("title").count(),0);
    await page.mouse.move(x,y);
    if(!large)assert.match(await wire.locator("title").textContent({timeout:2000}),/Shift/);
    await page.keyboard.down("Shift");
    await page.mouse.down();
    const ready = ()=>page.waitForFunction(()=>document.querySelector("#wirePreview")?.textContent.includes("通过"),null,{timeout:5000});
    const first=performance.now();
    await page.mouse.move(x+10,y);
    await ready();
    await paint();
    const firstMs=performance.now()-first;
    await page.mouse.move(x+45,y+12,{steps:5});
    await page.mouse.up();
    await page.keyboard.up("Shift");
    await ready();
    const ghost=await page.locator("#wireOverlay > div").boundingBox();
    assert.ok(Math.abs(ghost.x-box.x-45)<1 && Math.abs(ghost.y-box.y-12)<1);
    assert.ok(Math.abs(ghost.width-box.width)<1 && Math.abs(ghost.height-box.height)<1);
    assert.ok(frames.length>=2);
    assert.ok(frames.at(-1).binary);
    const {edit,result} = frames.at(-1);
    function checkSummary(request,frame) {
      const {token,seq,report:{ok,counts}}=frame;
      assert.deepEqual(request.summary,{token,seq,report:{ok,counts}});
    }
    const frame = await result;
    checkSummary(frames.at(-1),frame);
    assert.equal(frame.seq,frames.length);
    const copy = path.join(tmp,"reference");
    fs.cpSync(work,copy,{recursive:true});
    const plan = JSON.parse(saved.slice(saved.indexOf("{"),saved.lastIndexOf("}")+1));
    const segment = plan.masters["demo/receiver"].wires[frames[0].edit.index];
    assert.notDeepEqual(segment.slice(2,6),edit.coords);
    segment.splice(2,4,...edit.coords);
    fs.writeFileSync(path.join(copy,"dist/routing-plan.js"),"globalThis.ROUTING_PLAN="+JSON.stringify(plan)+";");
    assert.deepEqual(frame.report,require(path.join(root,"scripts/check_routing.js")).auditWorkspace(copy));
    assert.equal(fs.readFileSync(file,"utf8"),saved);
    const timings=[],serverMs=[];
    const loopProbe=process.env.FLOORPLAN_DIAG_DRIVER==="1"?require("./driver_loop.cjs").probe():null;
    const loopCalls=[];
    const traceAck=process.env.FLOORPLAN_TRACE_ACK==="1";
    const ackProbe=traceAck?require("./input_ack.cjs"):null;
    const traceFrame=process.env.FLOORPLAN_TRACE_FRAME==="1";
    const frameProbe=traceFrame?require("./frame_trace.cjs"):null;
    const traceTasks=traceFrame&&process.env.FLOORPLAN_TRACE_TASKS==="1";
    const clockProbe=traceFrame&&traceAck?require("./driver_clock.cjs"):null;
    const clockMarks=[],driverCalls=[];
    async function markClock() {
      if(!clockProbe)return;
      // Outside timed gestures; do not insert an extra CDP call into the timer.
      for(let i=0;i<3;i++) {
        const name="wire-clock-sync-"+clockMarks.length;
        const before=performance.now();
        await page.evaluate(name=>performance.mark(name),name);
        clockMarks.push({name,before,after:performance.now()});
      }
    }
    const trace=traceAck || traceFrame || process.env.FLOORPLAN_TRACE_GC==="1"
      ? await page.context().newCDPSession(page) : null;
    const events=[];
    if(trace) {
      trace.on("Tracing.dataCollected",({value})=>events.push(...value.filter(e=>
        e.name.startsWith("wire-sample-") || (ackProbe && ackProbe.relevant(e)) || (frameProbe && frameProbe.relevant(e)) || (clockProbe && clockProbe.relevant(e)) || /^(MinorGC|MajorGC)$/.test(e.name) ||
        (e.name==="EventDispatch" && /^pointer(rawupdate|move|up)$/.test(e.args?.data?.type)))));
      await trace.send("Tracing.start",{categories:"blink.user_timing,devtools.timeline"+(traceAck?",input,benchmark,latencyInfo,ipc":"")+(traceFrame?",cc,viz,benchmark":"")+(traceTasks?",toplevel,disabled-by-default-devtools.timeline":""),
        transferMode:"ReportEvents"});
    }
    // Also track in-page pointer delivery to the next rendering opportunity
    // after the audited summary. Keep the existing two-frame E2E timer.
    await page.evaluate(tracing=>{
      window.dragSamples=[];
      window.auditSamples=[];
      window.inputQueueMs=[];
      window.presentations=[];
      const inputs=new Map();
      let start,eventTime;
      if(PerformanceObserver.supportedEntryTypes.includes("element")) {
        new PerformanceObserver(list=>{
          for(const entry of list.getEntries()) {
            const input=inputs.get(entry.identifier);
            if(input===undefined || !(entry.presentationTime>0))continue;
            window.presentations.push(entry.presentationTime-input);
            inputs.delete(entry.identifier);
          }
        }).observe({type:"element"});
      }
      // Each timed drag has one move. Record the earliest delivered event
      // and ignore a later frame-aligned duplicate of a raw sample.
      let armed=false;
      window.rawSamples=0;
      document.addEventListener("pointerdown",e=>{
        armed=true;
        if(tracing && e.shiftKey && e.target.wireSegment)
          performance.mark("wire-sample-down-"+window.dragSamples.length);
      },true);
      function capture(e) {
        if(!armed || e.buttons!==1 || !e.shiftKey)return;
        armed=false;
        if(e.type==="pointerrawupdate")window.rawSamples++;
        start=performance.now();
        eventTime=e.timeStamp;
        window.inputQueueMs.push(Math.max(0,start-eventTime));
        if(tracing)performance.mark("wire-sample-start-"+window.dragSamples.length);
      }
      document.addEventListener("pointerrawupdate",capture,true);
      document.addEventListener("pointermove",capture,true);
      new MutationObserver(()=>{
        if(start && document.querySelector("#wirePreview")?.textContent.includes("通过")){
          const t=start;
          const label=document.querySelector("#wirePreview [elementtiming]");
          if(label)inputs.set(label.getAttribute("elementtiming"),eventTime);
          window.auditSamples.push(performance.now()-start);
          start=0;
          requestAnimationFrame(()=>{
            if(tracing)performance.mark("wire-sample-end-"+window.dragSamples.length);
            window.dragSamples.push(performance.now()-t);
          });
        }
      }).observe(document.body,{childList:true,subtree:true});
    },Boolean(trace));
    const scheduler=process.env.FLOORPLAN_SCHED==="1"
      ? await require("./scheduling.cjs").scheduler(browser) : null;
    const scheduling=scheduler && {roles:scheduler.roles,affinity:scheduler.affinity,dispatch:[],endToEnd:[]};
    // Match the in-page event sequence to driver calls without adding
    // any protocol round trips inside a timed gesture.
    const inputDetail=process.env.FLOORPLAN_DIAG_INPUT==="1";
    if(inputDetail)await page.evaluate(()=>{
      window.wireInputs=[];
      let active;
      document.addEventListener("pointerdown",e=>{
        if(e.shiftKey && e.target.wireSegment)active={pid:e.pointerId};
      },true);
      for(const type of ["pointerrawupdate","pointermove","pointerup"]) {
        document.addEventListener(type,e=>{
          if(!active || e.pointerId!==active.pid)return;
          const now=performance.now();
          active.start??=now;
          if(type==="pointermove")active.moveMs??=now-active.start;
          if(type==="pointerup"){
            window.wireInputs.push({moveMs:active.moveMs??null,upMs:now-active.start});
            active=null;
          }
        },true);
      }
    });
    const pattern=large?[0,0,1,1,0,1]:[0,1];
    const count=Number(process.env.FLOORPLAN_DRAGS || pattern.length);
    assert.ok(Number.isSafeInteger(count) && count>0 && count<=10000);
    const samples=[],dispatchMs=[],awaitMs=[],paintMs=[],moveMs=[],releaseMs=[],keyUpMs=[];
    const frameDetail=traceFrame||process.env.FLOORPLAN_DIAG_FRAMES==="1",frameWaits=[];
    let previous=frame;
    if(clockProbe)await markClock();
    for(let step=0;step<count;step++) {
      const n=pattern[step%pattern.length];
      await page.locator("#wirePreview").click();
      const b=await page.locator("#svg [data-wire-layer=M4]").nth(n).boundingBox();
      const cx=b.x+b.width/2, cy=b.y+b.height/2;
      await page.mouse.move(cx,cy);
      await page.keyboard.down("Shift");
      await page.mouse.down();
      const before=scheduler?.sample();
      const loopBefore=loopProbe?.before();
      const begin=performance.now();
      await page.mouse.move(cx+16+(step%12),cy);
      const moved=performance.now();
      await page.mouse.up();
      const up=performance.now();
      await page.keyboard.up("Shift");
      const released=performance.now();
      const dispatched=scheduler?.sample();
      await ready();
      const observed=performance.now();
      const detail=frameDetail?await page.evaluate(({index,tracing})=>new Promise(done=>{
        const requested=performance.now();
        if(tracing)performance.mark("wire-frame-request-"+index);
        requestAnimationFrame(()=>{
          const first=performance.now();
          if(tracing)performance.mark("wire-frame-first-"+index);
          requestAnimationFrame(()=>{
            const second=performance.now();
            if(tracing)performance.mark("wire-frame-second-"+index);
            done([first-requested,second-first]);
          });
        });
      }),{index:step,tracing:traceFrame}):await paint();
      const end=performance.now();
      if(loopProbe)loopCalls.push({begin,moved,released,end,elu:loopProbe.after(loopBefore)});
      if(scheduler) {
        const finished=scheduler.sample();
        scheduling.dispatch.push(scheduler.diff(before,dispatched));
        scheduling.endToEnd.push(scheduler.diff(before,finished));
      }
      if(frameDetail)frameWaits.push({first:detail[0],second:detail[1],roundTrip:end-observed-detail[0]-detail[1]});
      if(clockProbe)driverCalls.push({begin,end:moved});
      timings.push(end-begin);
      dispatchMs.push(released-begin);
      moveMs.push(moved-begin);
      releaseMs.push(up-moved);
      keyUpMs.push(released-up);
      awaitMs.push(observed-released);
      paintMs.push(end-observed);
      const last=frames.at(-1);
      assert.ok(Number.isFinite(last.serverMs));
      serverMs.push(last.serverMs);
      const current=await last.result;
      if(bodyProbe)bodyTimings.push(bodyProbe.analyse(last.body,{begin,moved,released,observed,end}));
      checkSummary(last,current);
      assert.ok(current.reused);
      assert.equal(current.seq,1);
      assert.notEqual(previous.token,current.token);
      previous=current;
      samples.push({n,last,current});
    }
    const driverLoop=loopProbe?await loopProbe.finish(loopCalls):undefined;
    const rendererGcMs=[],pointerHandlerMs=[];
    let acknowledgements,frameTrace,driverClock;
    if(trace) {
      await markClock();
      const complete=new Promise(resolve=>trace.once("Tracing.tracingComplete",resolve));
      await trace.send("Tracing.end");
      assert.ok(!(await complete).dataLossOccurred);
      const marks=new Map(events.filter(e=>e.name.startsWith("wire-sample-")).map(e=>[e.name,e]));
      for(let i=0;i<count;i++) {
        const a=marks.get("wire-sample-start-"+i), b=marks.get("wire-sample-end-"+i);
        assert.ok(a && b && b.ts>=a.ts);
        const dispatch=events.filter(e=>e.pid===a.pid && e.tid===a.tid &&
          e.name==="EventDispatch" && e.ts+e.dur>a.ts && e.ts<b.ts);
        pointerHandlerMs.push(dispatch.length ? dispatch.reduce((total,e)=>total+
          Math.min(e.ts+e.dur,b.ts)-Math.max(e.ts,a.ts),0)/1000 : null);
        const gc=events.filter(e=>e.pid===a.pid && e.tid===a.tid &&
          /^(MinorGC|MajorGC)$/.test(e.name) && e.dur>0);
        rendererGcMs.push(gc.reduce((total,e)=>total+
          Math.max(0,Math.min(e.ts+e.dur,b.ts)-Math.max(e.ts,a.ts)),0)/1000);
      }
      if(traceAck) {
        acknowledgements=ackProbe.analyse(events,count,Boolean(clockProbe));
      }
      if(traceFrame)frameTrace=frameProbe.analyse(events,count);
      if(clockProbe)driverClock=clockProbe.analyse(events,clockMarks,driverCalls,acknowledgements.samples);
      await trace.detach();
    }
    // Do not interleave full audits with the continuous input workload.
    const oracle=new Map();
    for(const {n,last,current} of samples) {
      const key=JSON.stringify([last.edit.index,last.edit.coords]);
      if(oracle.has(key)) {
        assert.deepEqual(current.report,oracle.get(key));
        continue;
      }
      const baseline=JSON.parse(saved.slice(saved.indexOf("{"),saved.lastIndexOf("}")+1));
      const target=baseline.masters["demo/receiver"].wires[last.edit.index];
      assert.equal(target[1],n?"INN":"INP");
      target.splice(2,4,...last.edit.coords);
      fs.writeFileSync(path.join(copy,"dist/routing-plan.js"),"globalThis.ROUTING_PLAN="+JSON.stringify(baseline)+";");
      const full=require(path.join(root,"scripts/check_routing.js")).auditWorkspace(copy);
      assert.deepEqual(current.report,full);
      oracle.set(key,full);
    }
    assert.equal(fs.readFileSync(file,"utf8"),saved);
    if(large) {
      assert.ok(previous.report.flattenedMetals>=100000);
      assert.ok(await page.locator("#svg [data-wire-layer=M6]").count()>=1024);
      const wireInputs=inputDetail?await page.evaluate(()=>window.wireInputs):undefined;
      if(inputDetail)assert.equal(wireInputs.length,count);
      const rawSamples=await page.evaluate(()=>window.rawSamples);
      const presentationMs=await page.evaluate(()=>window.presentations);
      if(process.env.EXPECT_PRESENTATION==="1"){
        assert.equal(presentationMs.length,timings.length);
        assert.ok(presentationMs.every(ms=>Number.isFinite(ms) && ms>=0));
      }
      const auditMs=await page.evaluate(()=>window.auditSamples);
      const inputQueueMs=await page.evaluate(()=>window.inputQueueMs);
      assert.equal(inputQueueMs.length,timings.length);
      const renderReady=await page.evaluate(()=>window.dragSamples);
      assert.equal(renderReady.length,timings.length);
      if(process.env.EXPECT_INDEX_HIT)assert.equal(frame.indexHit,process.env.EXPECT_INDEX_HIT==="yes");
      assert.equal(previous.report.connectivityBackend,"rust");
      const profiles=samples.map(s=>s.current.profile).filter(Boolean);
      if(process.env.FLOORPLAN_PROFILE==="1")assert.equal(profiles.length,count);
      const diagnosticOnly=Boolean(loopProbe||bodyProbe||trace||scheduler||inputDetail||frameDetail||process.env.FLOORPLAN_PROFILE==="1");
      console.log(JSON.stringify({diagnosticOnly,bodyTimings:bodyProbe?bodyTimings:undefined,
        deferredEvidence:bodyProbe?deferEvidence:undefined,driverLoop,wireInputs,acknowledgements,frameTrace,driverClock,scheduling,pointerHandlerMs,rendererGcMs,profiles,frameWaits,dispatchMs,moveMs,releaseMs,keyUpMs,inputQueueMs,awaitMs,paintMs,unique:oracle.size,rawSamples,presentationMs,serverMs,auditMs,renderReady,indexHit:frame.indexHit,load:loaded-start,overlay:overlay-loaded,firstMs,timings,
        visible:await page.locator("#svg [data-wire-layer]").count(),backend:previous.report.connectivityBackend}));
      assert.deepEqual(errors,[]);
      return;
    }
    await page.locator("#wirePreview").click();
    assert.equal(await page.locator("#wireOverlay").count(),0);
    const malformed=await page.request.post(url+"api/wire-preview",{
      data:Buffer.alloc(56),headers:{"X-Floorplan":"1","Content-Type":"application/octet-stream"}});
    assert.equal(malformed.status(),400);
    const postPreview = data=>page.request.post(url+"api/wire-preview",{data,headers:{"X-Floorplan":"1"}});
    assert.equal((await postPreview(edit)).status(),400); // replay
    assert.equal((await postPreview({...frames[0].edit,expected:[]})).status(),400);
    assert.equal((await postPreview({...edit,base:frame.seq})).status(),400); // superseded

    // Cancellation must remove both surfaces and release capture.
    // A stale response must never overwrite the next drag.
    async function startWire() {
      await page.mouse.move(x,y);
      await page.keyboard.down("Shift");
      await page.mouse.down();
    }
    async function releaseWire() {
      await page.mouse.up();
      await page.keyboard.up("Shift");
    }
    await page.evaluate(()=>{
      document.addEventListener("pointerdown",e=>{
        window.wirePointer=e.pointerId;
        window.wireTarget=e.target;
        window.wireExits=0;
      },true);
      document.addEventListener("pointerout",e=>{
        if(e.target===window.wireTarget && e.pointerId===window.wirePointer)
          window.wireExits++;
      },true);
    });
    await startWire();
    const captured=await page.evaluate(()=>{
      return window.wireTarget.hasPointerCapture(window.wirePointer);
    });
    assert.ok(captured);
    await releaseWire(); // no move
    assert.equal(await page.locator("#wirePreview").count(),0);
    assert.equal(await page.locator("#wireOverlay").count(),0);
    assert.ok(await page.evaluate(()=>!window.wireTarget.hasPointerCapture(window.wirePointer)));
    await startWire();
    // Apply pending capture with the first move, then force a lost capture
    // while the button is still down. No new audit may be started afterwards.
    await page.mouse.move(x+4,y);
    await ready();
    assert.equal(await page.evaluate(()=>window.wireExits),0);
    await page.evaluate(()=>{
      window.wireTarget.releasePointerCapture(window.wirePointer);
    });
    await page.mouse.move(x+3,y);
    await releaseWire();
    assert.equal(await page.locator("#wirePreview").count(),0);
    assert.equal(await page.locator("#wireOverlay").count(),0);

    await startWire();
    // Hold page-scheduled animation callbacks until after pointerup.
    // Final coordinates must be applied even when no frame callback runs.
    await page.evaluate(()=>{
      window.savedRAF=window.requestAnimationFrame;
      window.savedCancelRAF=window.cancelAnimationFrame;
      window.framePending=new Set();
      window.frameCancelled=0;
      let sequence=0;
      window.requestAnimationFrame=()=>{window.framePending.add(++sequence);return sequence;};
      window.cancelAnimationFrame=id=>{if(window.framePending.delete(id))window.frameCancelled++;};
    });
    try {
      await page.mouse.move(x+29,y);
      await releaseWire();
      const finalGhost=await page.evaluate(()=>({
        transform:document.querySelector("#wireOverlay > div").style.transform,
        cancelled:window.frameCancelled
      }));
      assert.equal(finalGhost.transform,"translate3d(29px, 0px, 0px)");
      assert.ok(finalGhost.cancelled>=1);
    } finally {
      await page.evaluate(()=>{
        window.requestAnimationFrame=window.savedRAF;
        window.cancelAnimationFrame=window.savedCancelRAF;
      });
    }
    await ready();
    await page.locator("#wirePreview").click();

    // A second move invalidates the first verdict immediately. Hold the
    // binary follow-up through release to make stale-label races visible.
    await startWire();
    await page.mouse.move(x+14,y);
    await ready();
    await Promise.all(frames.map(f=>f.result));
    const firstResult=await page.locator("#wirePreview [elementtiming]").getAttribute("elementtiming");
    // Leave the real POST and its independent Playwright body read intact.
    // Hold only delivery to the UI, padding with valid JSON whitespace.
    await page.evaluate(()=>{
      const original=window.fetch;
      const gate=new Promise(resolve=>{window.resumeWire=resolve;});
      window.fetch=async (...args)=>{
        if(args[0]!=="/api/wire-preview")return original(...args);
        window.fetch=original;
        const response=await original(...args);
        const body=new TextEncoder().encode((await response.text())+" ".repeat(65537));
        const headers=new Headers(response.headers);
        headers.set("Content-Length",String(body.length));
        await gate;
        const padded=new Response(body,{status:response.status,headers});
        const pipe=padded.body.pipeTo.bind(padded.body);
        padded.body.pipeTo=(...params)=>{
          window.wireDrain=pipe(...params);
          return window.wireDrain;
        };
        return padded;
      };
    });
    const prior=frames.length;
    try {
      const request=page.waitForRequest(r=>r.url().endsWith("/api/wire-preview"),{timeout:5000});
      await page.mouse.move(x+31,y);
      assert.equal((await request).postDataBuffer().length,56);
      assert.equal(await page.locator("#wirePreview [elementtiming]").count(),0);
      assert.match(await page.locator("#wirePreview").textContent(),/检查中/);
      // While the 31px request is held, move away and return. Its fresh
      // response must serve the final coordinates without a duplicate POST.
      await page.mouse.move(x+40,y);
      await page.mouse.move(x+31,y);
      await releaseWire();
      assert.match(await page.locator("#wirePreview").textContent(),/检查中/);
    } finally {await page.evaluate(()=>window.resumeWire());}
    await ready();
    assert.ok(await page.evaluate(async ()=>{
      if(!window.wireDrain)return false;
      await window.wireDrain;
      return true;
    }));
    await paint();
    assert.equal(frames.length,prior+1);
    const lastFrame=frames.at(-1);
    const streamed=await lastFrame.result;
    checkSummary(lastFrame,streamed);
    assert.equal(streamed.seq,2);
    const expectedPlan=JSON.parse(saved.slice(saved.indexOf("{"),saved.lastIndexOf("}")+1));
    const streamedWire=expectedPlan.masters["demo/receiver"].wires[frames[prior-1].edit.index];
    streamedWire.splice(2,4,...lastFrame.edit.coords);
    fs.writeFileSync(path.join(copy,"dist/routing-plan.js"),"globalThis.ROUTING_PLAN="+JSON.stringify(expectedPlan)+";");
    assert.deepEqual(streamed.report,require(path.join(root,"scripts/check_routing.js")).auditWorkspace(copy));
    assert.notEqual(await page.locator("#wirePreview [elementtiming]").getAttribute("elementtiming"),firstResult);
    await page.locator("#wirePreview").click();

    await Promise.all(frames.map(f=>f.result));
    let unblock;
    const blocked=new Promise(resolve=>{unblock=resolve;});
    await page.route("**/api/wire-preview",async route=>{
      await blocked;
      await route.fulfill({status:400,body:"stale preview"});
    },{times:1});
    try {
      await startWire();
      const intercepted=page.waitForRequest(r=>r.url().endsWith("/api/wire-preview"),{timeout:5000});
      await page.mouse.move(x+17,y);
      await releaseWire();
      await intercepted;
      assert.match(await page.locator("#wirePreview").textContent(),/检查中/);
      await page.locator("#wirePreview").click();
      await startWire();
      await page.mouse.move(x+23,y);
      await releaseWire();
      await ready();
      const label=await page.locator("#wirePreview").textContent();
      const oldResponse=page.waitForResponse(r=>r.url().endsWith("/api/wire-preview") && r.status()===400);
      unblock();
      await oldResponse;
      await paint();
      assert.equal(await page.locator("#wirePreview").textContent(),label);
      await page.locator("#wirePreview").click();
      assert.equal(await page.locator("#wireOverlay").count(),0);
      assert.equal(fs.readFileSync(file,"utf8"),saved);
    } finally {unblock();}
    await Promise.all(frames.map(f=>f.result));
    await page.goto("about:blank");

    // 1. Open input_pair with multi-finger selection & schematic sync
    await page.goto(url + "#instance=receiver/A/QA");
    assert.equal(await page.locator('#svg [data-selected="true"]').count(), 4);
    await page.locator("#schFit").click();
    await page.locator("#fit").click();
    await page.locator('#schSvg [data-symbol="QB"]').click();
    assert.equal(await page.locator('#svg [data-owner="QB"][data-selected="true"]').count(), 4);

    // 2. Toggle routing overlay, verify Guard Ring + M1/M2/M3 + interactive layer filter + wire->schematic highlight
    await page.locator("#toggleRouting").click();
    assert.equal(await page.locator("#toggleRouting").getAttribute("aria-pressed"), "true");
    assert.ok(await page.locator("#svg [data-guard-ring]").count() >= 1);
    const m3Count = await page.locator('#svg [data-wire-layer="M3"]').count();
    assert.ok(m3Count >= 4);

    // Capture upgraded v1.0.0 demo screenshot with routing overlay & schematic linkage
    if (process.env.FLOORPLAN_DEMO_SCREENSHOT) {
      await page.screenshot({ path: process.env.FLOORPLAN_DEMO_SCREENSHOT });
    }

    // Toggle M3 off via interactive legend pill, then back on
    await page.locator('#routingLegend [data-layer-filter="M3"]').click();
    assert.equal(await page.locator('#svg [data-wire-layer="M3"]').count(), 0);
    await page.locator('#routingLegend [data-layer-filter="M3"]').click();
    assert.equal(await page.locator('#svg [data-wire-layer="M3"]').count(), m3Count);

    // Click a metal wire to trace net P bidirectionally
    await page.locator('#svg [data-wire-layer="M3"][data-route-net="P"]').first().click({ force: true });
    assert.equal(await page.locator("#inspectName").textContent(), "P");

    // 3. Reused guidance box -> Auto Floorplan
    await page.locator("#guidance").fill("保持两侧重心，将短接电阻移至外围。");
    await page.locator("#auto").click();
    await page.locator("#requestStatus").filter({ hasText: /已排队/ }).waitFor();
    const job1 = worker("wait", "--seconds", "0"), s1 = job1.snapshot;
    assert.equal(s1.action, "floorplan");
    assert.equal(s1.userGuidance, "保持两侧重心，将短接电阻移至外围。");
    assert.equal(s1.master, "demo/input_pair");
    assert.deepEqual(s1.dummyDevices.map(d => d.owner).sort(), ["EDGE", "RD"]);
    const rd = s1.blocks.find(b => b.path.endsWith("/RD"));
    const ans1 = path.join(tmp, "answer1.json");
    fs.writeFileSync(ans1, JSON.stringify({ moves: [{ path: rd.path, x: 45, y: 10 }], reason: "短接电阻已移至外围" }));
    assert.equal(worker("reply", job1.id, job1.claim, "--file", ans1).status, "ready");
    await page.locator("#requestStatus").filter({ hasText: /AI 已调整 1 个实例/ }).waitFor();
    assert.equal(await page.locator("#guidance").inputValue(), "");

    // 4. Reused guidance box -> Auto Routing (live inline routing update)
    await page.locator("#guidance").fill("加固 M3 差分对称走线");
    await page.locator("#autoRoute").click();
    await page.locator("#requestStatus").filter({ hasText: /已排队.*Auto Routing/ }).waitFor();
    const job2 = worker("wait", "--seconds", "0");
    assert.equal(job2.snapshot.action, "routing");
    assert.equal(job2.snapshot.userGuidance, "加固 M3 差分对称走线");
    const ans2 = path.join(tmp, "answer2.json");
    fs.writeFileSync(ans2, JSON.stringify({
      moves: [],
      routing: {
        guardRings: [],
        wires: [["M4", "OUT", 1.0, 2.0, 6.0, 2.0, 0.4, "updated_route"]],
        vias: [],
        ports: [{ name: "OUT", net: "OUT", x: 6.0, y: 2.0 }],
        summary: { guardRings: 0, bodyViaGuardRing: 0, wires: 1, vias: 0, shorts: 0 }
      },
      reason: "M4 输出干线已更新"
    }));
    assert.equal(worker("reply", job2.id, job2.claim, "--file", ans2).status, "ready");
    await page.locator("#requestStatus").filter({ hasText: /已更新 input_pair 布线/ }).waitFor();
    assert.equal(await page.locator('#svg [data-wire-layer="M4"]').count(), 1);

    // 5. Reused guidance box -> Reverse Import
    await page.locator("#guidance").fill("从旧库只读导入 input_pair 版图");
    await page.locator("#reverseImport").click();
    await page.locator("#requestStatus").filter({ hasText: /已排队.*反向导入/ }).waitFor();
    const job3 = worker("wait", "--seconds", "0");
    assert.equal(job3.snapshot.action, "reverse_import");
    assert.equal(job3.snapshot.actionOptions.includeRouting, true);
    const ans3 = path.join(tmp, "answer3.json");
    fs.writeFileSync(ans3, JSON.stringify({ reloadRouting: true, reason: "已热刷新磁盘布线" }));
    assert.equal(worker("reply", job3.id, job3.claim, "--file", ans3).status, "ready");
    await page.locator("#requestStatus").filter({ hasText: /已完成反向导入/ }).waitFor();

    // 6. Reused guidance box -> Generate Virtuoso OA Layout (with Independent Review checkbox on/off)
    await page.locator("#guidance").fill("生成 input_pair_ai 并跑 5 步签核");
    assert.equal(await page.locator("#independentReview").isChecked(), true);
    await page.locator("#generateOa").click();
    await page.locator("#requestStatus").filter({ hasText: /已排队.*独立 Agent 复核/ }).waitFor();
    const job4 = worker("wait", "--seconds", "0");
    assert.equal(job4.snapshot.action, "generate_oa");
    assert.equal(job4.snapshot.actionOptions.independentReview, true);
    const ans4 = path.join(tmp, "answer4.json");
    fs.writeFileSync(ans4, JSON.stringify({ oaResult: { verdict: "APPROVE" }, reason: "实片签核与双审均通过" }));
    assert.equal(worker("reply", job4.id, job4.claim, "--file", ans4).status, "ready");
    await page.locator("#requestStatus").filter({ hasText: /已启用独立复核/ }).waitFor();

    // Uncheck independentReview and confirm actionOptions reflects false
    await page.locator("#independentReview").uncheck();
    await page.locator("#generateOa").click();
    await page.locator("#requestStatus").filter({ hasText: /已排队.*生成 Virtuoso 版图/ }).waitFor();
    const job5 = worker("wait", "--seconds", "0");
    assert.equal(job5.snapshot.action, "generate_oa");
    assert.equal(job5.snapshot.actionOptions.independentReview, false);
    fs.writeFileSync(ans4, JSON.stringify({ oaResult: { verdict: "DONE" }, reason: "直接生成副本完成" }));
    assert.equal(worker("reply", job5.id, job5.claim, "--file", ans4).status, "ready");
    await page.locator("#requestStatus").filter({ hasText: /直接生成副本完成/ }).waitFor();

    // 7. Verify shared master persistence across receiver/B
    await page.goto(url + "?peer#instance=receiver/B/RD");
    assert.match(await page.locator("#facts").innerText(), /Dummy 电阻/);
    const pose = await page.evaluate(() => {
      const key = Object.keys(localStorage).find(k => k.startsWith("virtuoso-floorplan:layout:"));
      return JSON.parse(localStorage[key])["demo/input_pair"].RD;
    });
    assert.deepEqual(pose, [45, 10, 0]);

    // 8. Verify v1.3.1 planHash invalidates stale localStorage drafts even when edition string is unchanged
    const stFile = path.join(tmp, "st_v131.json");
    execFileSync("node", [path.join(root, "scripts/engine.js"), work, "dump-baseline", stFile], { env });
    const stObj = JSON.parse(fs.readFileSync(stFile, "utf8"));
    stObj.masters["demo/input_pair"].RD = [62, 14, 0];
    fs.writeFileSync(stFile, JSON.stringify(stObj));
    const exp1 = JSON.parse(execFileSync("node", [path.join(root, "scripts/engine.js"), work, "export", stFile, path.join(work, "dist/physical-plan.js"), "-", "fixed-ed"], { env, encoding: "utf8" }));
    assert.ok(exp1.planHash && exp1.planHash.length === 12);
    await page.goto(url + "?reexport1#instance=receiver/A/RD");
    // Simulate a manual localStorage draft under fixed-ed + exp1.planHash
    const key1 = await page.evaluate(() => {
      const k = Object.keys(localStorage).find(x => x.includes(":fixed-ed:"));
      const val = JSON.parse(localStorage[k] || "null");
      return { k, val };
    });
    // Now re-export a DIFFERENT RD pose under the EXACT SAME edition string "fixed-ed"
    stObj.masters["demo/input_pair"].RD = [75, 18, 0];
    fs.writeFileSync(stFile, JSON.stringify(stObj));
    const exp2 = JSON.parse(execFileSync("node", [path.join(root, "scripts/engine.js"), work, "export", stFile, path.join(work, "dist/physical-plan.js"), "-", "fixed-ed"], { env, encoding: "utf8" }));
    assert.notEqual(exp2.planHash, exp1.planHash);
    // Write a stale draft under the old planHash key and reload; browser MUST show new RD=(75,18), NOT stale draft!
    await page.evaluate(({ rev, h1 }) => {
      const staleKey = `virtuoso-floorplan:layout:${rev}:fixed-ed:${h1}`;
      localStorage.setItem(staleKey, JSON.stringify({ "demo/input_pair": { RD: [11, 11, 0] } }));
    }, { rev: stObj.revision, h1: exp1.planHash });
    await page.goto(url + "?reexport2#instance=receiver/A");
    await page.locator("#auto").click();
    await page.locator("#requestStatus").filter({ hasText: /已排队/ }).waitFor();
    const job6 = worker("wait", "--seconds", "0");
    assert.equal(job6.snapshot.planHash, exp2.planHash);
    const rdAfter = job6.snapshot.blocks.find(b => b.path.endsWith("/RD"));
    assert.equal(rdAfter.x, 75);
    assert.equal(rdAfter.y, 18);
    const ans6 = path.join(tmp, "answer6.json");
    fs.writeFileSync(ans6, JSON.stringify({ moves: [], reason: "已核验新版 planHash" }));
    assert.equal(worker("reply", job6.id, job6.claim, "--file", ans6).status, "ready");
    await page.locator("#requestStatus").filter({ hasText: /已核验新版 planHash/ }).waitFor();

    assert.equal(worker("release").bound, false);
    assert.deepEqual(errors, []);
    console.log("Passed v1.3.2 full browser regression: routing overlay, layer filters, net trace, all 4 actions, independentReview toggle, planHash cache isolation, shared placement, and release.");
  } finally {
    if (browser) await browser.close();
    if (server && server.exitCode === null) {
      const stopped = once(server, "exit");
      server.kill();
      await stopped;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
