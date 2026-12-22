"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {auditWorkspace,auditBatch,createAuditCache} =
  require("../plugins/virtuoso-floorplan/scripts/check_routing.js");
const [work,binary] = process.argv.slice(2);
const dist = work+"/dist/";
const file = dist+"routing-plan.js";
const original = fs.readFileSync(file);
const jobs = [[work],[work,null,"demo/input_pair"]];
async function check(bin) {
  process.env.FLOORPLAN_CORE_BIN = bin;
  const cache = createAuditCache();
  async function compare() {
    const result = await auditBatch(jobs,cache);
    assert.deepEqual(result,jobs.map(args=>auditWorkspace(...args)));
    assert(result.every(r=>r.connectivityBackend===(bin?"rust":"js")));
    return result;
  }
  const cold = await compare();
  cold[0].counts.short=999;
  await compare();
  assert.equal(cache.stats.hits,2);
  const plan = global.ROUTING_PLAN;
  const save = () => fs.writeFileSync(file,"globalThis.ROUTING_PLAN="+JSON.stringify(plan)+";");
  plan.masters["demo/receiver"].wires.push(["M6","LOOSE",100,100,101,100,2]);
  save();
  assert((await compare())[0].counts.floatingDrop>=2);
  assert.equal(cache.stats.hits,3);
  assert(cache.stats.reused>=2);
  plan.masters["demo/input_pair"].wires.push(["M3","N",2,.8,4,.8,.28]);
  save();
  assert((await compare())[0].counts.short>0);
  assert.equal(cache.stats.hits,3);
  const rules = work+"/rules.json";
  jobs[0][1]=rules;
  fs.writeFileSync(rules,'{"minWidth":{"M1":9}}');
  assert((await compare())[0].counts.width>0);
  jobs[0].length=1;
  for (const name of ["physical-plan.js","pcell-calibration.json","design.js"]) {
    const path = dist+name;
    const saved = fs.existsSync(path)?fs.readFileSync(path):null;
    const hits=cache.stats.hits;
    fs.writeFileSync(path,name.endsWith("json")?'{"variants":{}}':saved+"\n");
    await compare();
    assert.equal(cache.stats.hits,hits);
    if (saved) fs.writeFileSync(path,saved);
    else fs.unlinkSync(path);
    await compare();
  }
  assert(cache.stats.resets>=5);
  fs.writeFileSync(file,original);
  assert((await compare())[0].ok);
  if (!bin) return;
  const inc = createAuditCache();
  const fresh = [];
  const current = global.ROUTING_PLAN;
  const wires = current.masters["demo/receiver"].wires;
  wires.push(["M6","FIXED",100,100,104,100,2],["M6","MOVE",100,110,104,110,2]);
  function* edits() {
    let round=0;
    for (const y of [110,100,110,100,100,100]) {
      wires.at(-1)[3] = wires.at(-1)[5] = y;
      round++;
      if (round===4) { wires.at(-1)[2]=120; wires.at(-1)[4]=124; }
      if (round===5) { wires.at(-1)[2]=103; wires.at(-1)[4]=107; }
      if (round===6) wires.pop();
      fs.writeFileSync(file,"globalThis.ROUTING_PLAN="+JSON.stringify(current)+";");
      fresh.push(auditWorkspace(work));
      yield [work];
    }
  }
  const rows = await auditBatch(edits(),inc);
  assert.deepEqual(rows,fresh);
  assert.deepEqual(rows.map(r=>r.counts.short),[0,1,0,0,1,0]);
  assert(inc.stats.indexHits>0 && inc.stats.netHits>0);
  assert(inc.stats.netChecks>=4);
  assert(inc.stats.omitted>0 && inc.stats.skipped>0 && inc.stats.wireBytes>0);
  // A new batch owns a fresh worker; the first changed request must be full.
  const oldSent=inc.stats.sent;
  wires.push(["M6","RESTART",120,120,124,120,2]);
  fs.writeFileSync(file,"globalThis.ROUTING_PLAN="+JSON.stringify(current)+";");
  assert.deepEqual(await auditBatch([[work]],inc),[auditWorkspace(work)]);
  assert(inc.stats.sent>oldSent);
  if (process.platform !== "win32") {
    // A worker which loses its state between requests forces real resync
    // replies. The driver must resend a full frame, not silently use JS.
    const reset=work+"/reset-worker";
    fs.writeFileSync(reset,`#!/usr/bin/env python3
import os, subprocess, sys
binary = os.environ["TEST_REAL_CORE"]
if "--workspace-worker" not in sys.argv:
    os.execv(binary, [binary, *sys.argv[1:]])
for line in sys.stdin:
    sys.stdout.write(subprocess.check_output([binary, "--workspace-worker"], input=line, text=True))
    sys.stdout.flush()
`,{mode:0o755});
    process.env.TEST_REAL_CORE=bin;
    process.env.FLOORPLAN_CORE_BIN=reset;
    const resetCache=createAuditCache(), expected=[];
    function* restartEdits() {
      for (const y of [120,121,122]) {
        wires.at(-1)[3]=wires.at(-1)[5]=y;
        fs.writeFileSync(file,"globalThis.ROUTING_PLAN="+JSON.stringify(current)+";");
        expected.push(auditWorkspace(work));
        yield [work];
      }
    }
    assert.deepEqual(await auditBatch(restartEdits(),resetCache),expected);
    assert(resetCache.stats.resyncs===2 && expected.every(r=>r.connectivityBackend==="rust"));
    // An executable that exits immediately simulates a dead worker. The
    // remaining requests must be JS reports, never cached as native.
    const shim=work+"/dead-worker";
    fs.writeFileSync(shim,"#!/bin/sh\nexit 1\n",{mode:0o755});
    process.env.FLOORPLAN_CORE_BIN=shim;
    const failed=await auditBatch([[work],[work]],inc);
    process.env.FLOORPLAN_CORE_BIN="";
    assert.deepEqual(failed,[auditWorkspace(work),auditWorkspace(work)]);
    process.env.FLOORPLAN_CORE_BIN=bin;
    assert.deepEqual(await auditBatch([[work]],inc),[auditWorkspace(work)]);
  }
  fs.writeFileSync(file,original);
}
check("").then(()=>check(binary)).catch(err=>{console.error(err);process.exitCode=1;});
