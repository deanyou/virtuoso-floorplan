"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {auditWorkspace,auditEdits} = require("../plugins/virtuoso-floorplan/scripts/check_routing.js");
const [work,reference,bin] = process.argv.slice(2);
const file = work+"/dist/routing-plan.js";
const before = fs.readFileSync(file);
require(file);
const plan = global.ROUTING_PLAN;
const wires = plan.masters["demo/receiver"].wires;
const offset = wires.length;
wires.push(["M6","A",100,100,104,100,2],["M6","B",120,100,124,100,2],
           ["M6","A",105,100,110,100,2],["M6","VDD",160,100,165,100,2]);
const encode = ()=>"globalThis.ROUTING_PLAN="+JSON.stringify(plan)+";";
const base = encode();
fs.writeFileSync(file,base);
const edits = [[0,101],[0,113],[0,119],[0,100],[2,106],[1,130],[3,100],[3,160]]
  .map(([i,x],seq)=>({base:seq,index:offset+i,coords:[x,100,x+4,100]}));
async function check(binary) {
  process.env.FLOORPLAN_CORE_BIN=binary;
  const stats={},rows=[];
  const copy=JSON.parse(base.slice(base.indexOf("{"),-1));
  async function* source() {
    for (const edit of edits) { await Promise.resolve(); yield edit; }
  }
  for await (const frame of auditEdits(work,source(),{stats})) {
    assert.equal(frame.seq,rows.length);
    if (frame.seq) {
      const e=edits[frame.seq-1];
      copy.masters["demo/receiver"].wires[e.index].splice(2,4,...e.coords);
    }
    fs.writeFileSync(reference+"/dist/routing-plan.js","globalThis.ROUTING_PLAN="+JSON.stringify(copy)+";");
    assert.deepEqual(frame.report,auditWorkspace(reference));
    rows.push(frame.report.counts);
    frame.report.root="mutated";
  }
  assert.equal(rows.length,edits.length+1);
  assert(rows.some(r=>r.spacing>0) && rows.some(r=>r.short>0) && rows.at(-1).short===0);
  if (binary) assert(stats.local>0 && stats.full>1);
  assert.equal(fs.readFileSync(file,"utf8"),base);
}
async function checkIsolated(binary) {
  process.env.FLOORPLAN_CORE_BIN=binary;
  const stats={};
  // Move through a short, change targets within A, then cross nets without
  // sending an intervening undo. Every reference starts at disk geometry.
  const requests=[[0,119],[2,118],[1,100],[0,113],[1,140],[0,100]].map(
    ([i,x],seq)=>({base:seq,index:offset+i,expected:wires[offset+i],coords:[x,100,x+4,100]}));
  let count=0;
  for await(const {seq,report} of auditEdits(work,requests,{stats,isolated:true})) {
    assert.equal(seq,count++);
    const copy=JSON.parse(base.slice(base.indexOf("{"),-1));
    if(seq) {
      const edit=requests[seq-1];
      copy.masters["demo/receiver"].wires[edit.index].splice(2,4,...edit.coords);
    }
    fs.writeFileSync(reference+"/dist/routing-plan.js","globalThis.ROUTING_PLAN="+JSON.stringify(copy)+";");
    assert.deepEqual(report,auditWorkspace(reference));
  }
  assert.equal(count,requests.length+1);
  if(binary)assert.deepEqual(stats,{full:1,local:requests.length});
  assert.equal(fs.readFileSync(file,"utf8"),base);
}
async function main() {
  await checkIsolated("");
  await checkIsolated(bin);
  await check("");
  await check(bin);
  // Width findings stay first across equal-X overlaps, undo, and net switches.
  const fixture=JSON.parse(base.slice(base.indexOf("{"),-1));
  fixture.masters["demo/receiver"].wires.push(["M6","NARROW",200,100,203,100,.1]);
  const save=dir=>fs.writeFileSync(dir+"/dist/routing-plan.js","globalThis.ROUTING_PLAN="+JSON.stringify(fixture)+";");
  save(work);
  const stats={};
  const moves=[[0,120],[0,100],[1,100],[1,120],[0,113],[0,100]]
    .map(([i,x],base)=>({base,index:offset+i,coords:[x,100,x+4,100]}));
  for await(const {seq,report} of auditEdits(work,moves,{stats})) {
    if(seq) {
      const move=moves[seq-1];
      fixture.masters["demo/receiver"].wires[move.index].splice(2,4,...move.coords);
    }
    save(reference);
    assert.equal(report.violations[0].type,"min_width");
    assert.deepEqual(report,auditWorkspace(reference));
  }
  assert.equal(stats.local,moves.length);
  fs.writeFileSync(file,base);
  const good=edits[0];
  for (const bad of [{base:1},{index:-1},{index:9999},{coords:[0,0,0,NaN]},
                     {coords:[0,1]}, {fingerprint:"stale"}, {net:"ignored"}]) {
    const stream=auditEdits(work,[{...good,...bad}]);
    await stream.next();
    await assert.rejects(stream.next(),/invalid or stale/);
  }
  const stream=auditEdits(work,[good]);
  await stream.next();
  fs.writeFileSync(file,base+"\n");
  await assert.rejects(stream.next(),/workspace changed/);
  // Exercise the large-file verifier at a chunk boundary and at EOF.
  const chunk=256*1024;
  const padded=Buffer.from(base+" ".repeat(chunk+128));
  for(const pos of [chunk-1,chunk,padded.length-1]) {
    fs.writeFileSync(file,padded);
    const stat=fs.statSync(file);
    const edits=auditEdits(work,[good]);
    await edits.next();
    const changed=Buffer.from(padded);
    assert.equal(changed[pos],32);
    changed[pos]=9;
    fs.writeFileSync(file,changed);
    fs.utimesSync(file,stat.atime,stat.mtime);
    await assert.rejects(edits.next(),/workspace changed/);
  }
  // Same-prefix append and truncation cannot bypass the exact check.
  for(const changed of [Buffer.concat([padded,Buffer.from(" ")]),padded.subarray(0,-1)]) {
    fs.writeFileSync(file,padded);
    const stream=auditEdits(work,[good]);
    await stream.next();
    fs.writeFileSync(file,changed);
    await assert.rejects(stream.next(),/workspace changed/);
  }
  fs.writeFileSync(file,base);
  const optional=work+"/dist/signoff-config.json";
  const saved=fs.existsSync(optional)?fs.readFileSync(optional):null;
  const override=work+"/preview-rules.json";
  try {
    // The auxiliary snapshot must catch creation, removal, equal-length
    // changes with restored mtime, and changes beyond the retention cap.
    for(const [initial,changed] of [[null,"{}"],["{}",null],
        ["{} ","{}\t"],["{}"+" ".repeat(4*1024*1024),"{}"]]) {
      fs.rmSync(optional,{force:true});
      if(initial!==null)fs.writeFileSync(optional,initial);
      const stream=auditEdits(work,[good]);
      await stream.next();
      const stat=fs.statSync(optional,{throwIfNoEntry:false});
      if(changed===null)fs.unlinkSync(optional);
      else {
        fs.writeFileSync(optional,changed);
        if(stat)fs.utimesSync(optional,stat.atime,stat.mtime);
      }
      await assert.rejects(stream.next(),/workspace changed|ENOENT/);
    }
    fs.writeFileSync(override,"{}");
    const stream=auditEdits(work,[good],{rulesPath:override});
    await stream.next();
    fs.writeFileSync(override,JSON.stringify({minWidth:{M1:0.123}}));
    await assert.rejects(stream.next(),/workspace changed/);
  } finally {
    fs.rmSync(override,{force:true});
    if(saved===null)fs.rmSync(optional,{force:true});
    else fs.writeFileSync(optional,saved);
  }
  fs.writeFileSync(file,before);
}
main().catch(e=>{console.error(e);process.exitCode=1;});
