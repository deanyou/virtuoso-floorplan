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
    for (const y of [110,100,110]) {
      wires.at(-1)[3] = wires.at(-1)[5] = y;
      fs.writeFileSync(file,"globalThis.ROUTING_PLAN="+JSON.stringify(current)+";");
      fresh.push(auditWorkspace(work));
      yield [work];
    }
  }
  const rows = await auditBatch(edits(),inc);
  assert.deepEqual(rows,fresh);
  assert.deepEqual(rows.map(r=>r.counts.short),[0,1,0]);
  assert(inc.stats.indexHits>0 && inc.stats.netHits>0);
  assert(inc.stats.netChecks>=4);
  fs.writeFileSync(file,original);
}
check("").then(()=>check(binary)).catch(err=>{console.error(err);process.exitCode=1;});
