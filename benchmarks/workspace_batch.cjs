"use strict";
const assert = require("node:assert/strict");
const {auditBatch, auditWorkspace} = require("../plugins/virtuoso-floorplan/scripts/check_routing.js");
const [work, binary, count = "20"] = process.argv.slice(2);
async function run() {
  assert(work && binary);
  const jobs = Array.from({length:Number(count)}, (_,i) =>
    i%2 ? [work, null, "demo/input_pair"] : [work]);
  process.env.FLOORPLAN_CORE_BIN = binary;
  const single = () => jobs.map(args => auditWorkspace(...args));
  const batch = () => auditBatch(jobs, null);
  const cached = () => auditBatch(jobs);
  const reference = single();
  assert(reference.every(x => x.connectivityBackend === "rust"));
  assert.notEqual(reference[0].root, reference[1].root);
  assert.deepEqual(await batch(), reference);
  const times = {single:[], batch:[], cached:[]};
  for (let i=0; i<5; i++) {
    for (const fn of i%2 ? [cached,batch,single] : [single,batch,cached]) {
      const start = performance.now();
      const results = await fn();
      times[fn.name].push(performance.now()-start);
      assert.deepEqual(results, reference);
    }
  }
  process.env.FLOORPLAN_CORE_BIN = binary+".missing";
  const fallback = await auditBatch(jobs.slice(0,2));
  delete process.env.FLOORPLAN_CORE_BIN;
  assert.deepEqual(fallback, single().slice(0,2));
  console.log(JSON.stringify({jobs:jobs.length,medianMs:Object.fromEntries(
    Object.entries(times).map(([k,v])=>[k,v.sort((a,b)=>a-b)[2]]))}));
}
run().catch(e=>{console.error(e);process.exitCode=1;});
