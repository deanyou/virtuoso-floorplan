"use strict";
// Use only a disposable demo copy. Measure file writes and Node work too.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const {auditEdits,auditBatch,createAuditCache} = require(process.argv[4] || "../plugins/virtuoso-floorplan/scripts/check_routing.js");
const [source,binary] = process.argv.slice(2);
const work = fs.mkdtempSync(path.join(os.tmpdir(),"fp-100k-"));
process.on("exit",()=>fs.rmSync(work,{recursive:true,force:true}));
fs.cpSync(path.join(source,"dist"),path.join(work,"dist"),{recursive:true,dereference:true});
process.env.FLOORPLAN_CORE_BIN = binary;
const file = path.join(work,"dist/routing-plan.js");
require(file);
const plan = global.ROUTING_PLAN;
const top = plan.masters["demo/receiver"];
const extra = Array.from({length:100000}, (_,i)=>{
  const x=100 + Math.floor(i/4)*20 + (i%4)*2;
  return ["M3","LOCAL",x,100,x+2,100,.3];
});
top.wires = top.wires.concat(extra);
async function measure(cache) {
  const times = [], writes = [], checks = [];
  function* jobs() {
    for (let i=0;i<7;i++) {
      const start = performance.now();
      const seg=extra[Math.max(0,Math.floor((i-1)/2))*4+1];
      seg[3]=seg[5]=i%2 ? 105 : 100;
      fs.writeFileSync(file,"globalThis.ROUTING_PLAN="+JSON.stringify(plan)+";");
      writes.push(performance.now()-start);
      const before=cache?.stats.endpointChecks;
      yield [work];
      if (before!==undefined) checks.push(cache.stats.endpointChecks-before);
      times.push(performance.now()-start);
    }
  }
  const rows = await auditBatch(jobs(),cache);
  assert(rows.every(r=>r.connectivityBackend==="rust" && r.flattenedMetals>=100000));
  const sorted=times.slice(1).sort((a,b)=>a-b);
  return {rows,checks,writes,cold:times[0],median:(sorted[2]+sorted[3])/2};
}
// Include loopback HTTP, Python and JSONL costs, excluding browser rendering.
// Repeatedly move the same wire between the first two reference states.
async function bridgePreview(rows) {
  const child = require("node:child_process").spawn(process.env.PYTHON || "python3",
    [path.resolve(__dirname,"../plugins/virtuoso-floorplan/scripts/bridge.py"),
     "--work",work,"serve","--port","0"],{stdio:["ignore","pipe","inherit"]});
  const lines = require("node:readline").createInterface({input:child.stdout});
  try {
    const line = (await lines[Symbol.asyncIterator]().next()).value;
    const url = line.match(/http:\/\/127\.0\.0\.1:\d+\//)[0];
    let session={master:"demo/receiver",index:top.wires.length-extra.length+1,expected:extra[1]};
    const times=[];
    for(let i=0;i<13;i++) {
      const y=i%2 ? 100 : 105;
      const start=performance.now();
      const response=await fetch(url+"api/wire-preview",{
        method:"POST",headers:{"X-Floorplan":"1","Content-Type":"application/json"},
        body:JSON.stringify({...session,coords:[extra[1][2],y,extra[1][4],y]}),
        signal:AbortSignal.timeout(20000)
      });
      assert.equal(response.status,200);
      const {token,seq,report}=await response.json();
      times.push(performance.now()-start);
      assert.equal(seq,i+1);
      assert.deepEqual(report,rows[i%2 ? 0 : 1]);
      session={token,base:seq};
    }
    const warm=times.slice(1).sort((a,b)=>a-b);
    return {cold:times[0],median:(warm[5]+warm[6])/2,max:warm.at(-1),samples:warm.length};
  } finally {
    lines.close();
    child.kill();
  }
}
(async()=>{
  const cache=createAuditCache();
  const full=await measure(null);
  const inc=await measure(cache);
  assert.deepEqual(inc.rows,full.rows);
  assert.equal(cache.stats.patchedWires,6);
  assert.equal(cache.stats.localNets,6);
  const islands=inc.rows.map(r=>r.violations.find(v=>v.net==="LOCAL" && v.type==="open_net").islands);
  assert.deepEqual(islands,[25000,25002,25000,25002,25000,25002,25000]);
  if (inc.checks.length) {
    assert(inc.checks[0]>=200000);
    assert(inc.checks.slice(1).every(n=>n>0 && n<=8));
    assert(cache.stats.reusedWires>=599994);
  }
  let preview;
  if (auditEdits) {
    const stats={}, frames=[], times=[];
    const original=fs.readFileSync(file);
    const edits=Array.from({length:6},(_,base)=>{
      const offset=Math.floor(base/2)*4+1;
      const [, ,x,,end]=extra[offset];
      const y=base%2 ? 100 : 105;
      return {base,index:top.wires.length-extra.length+offset,coords:[x,y,end,y]};
    });
    let start=performance.now();
    for await (const {seq,report} of auditEdits(work,edits,{stats})) {
      times.push(performance.now()-start);
      assert.equal(seq,frames.length);
      frames.push(report);
      start=performance.now();
    }
    assert.deepEqual(frames,full.rows);
    assert.deepEqual(fs.readFileSync(file),original);
    assert.equal(stats.local,6);
    const warm=times.slice(1).sort((a,b)=>a-b);
    preview={stats,cold:times[0],edits:times.slice(1),median:(warm[2]+warm[3])/2};
  }
  if (process.env.FLOORPLAN_BENCH_HTTP==="1") {
    const saved=fs.readFileSync(file);
    preview.http=await bridgePreview(full.rows);
    assert.deepEqual(fs.readFileSync(file),saved);
  }
  const digest = require("node:crypto").createHash("sha256").update(JSON.stringify(inc.rows)).digest("hex");
  console.log(JSON.stringify({preview,digest,endpointChecks:inc.checks,writeMs:inc.writes,coldMs:[full.cold,inc.cold],editMs:[full.median,inc.median],stats:cache.stats}));
})().catch(err=>{console.error(err);process.exitCode=1;});
