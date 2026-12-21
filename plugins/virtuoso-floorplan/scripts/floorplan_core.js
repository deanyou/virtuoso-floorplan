"use strict";
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
function baseFingerprint(plan) { return "sha256:" + crypto.createHash("sha256").update(JSON.stringify(plan, Object.keys(plan).sort())).digest("hex"); }
function analyzePlan(plan, binary = process.env.FLOORPLAN_CORE_BIN || "floorplan-core", timeoutMs = 10000) {
  const result = spawnSync(binary, [], {input:JSON.stringify(plan),encoding:"utf8",timeout:timeoutMs,maxBuffer:16*1024*1024});
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr || `floorplan-core exited ${result.status}`);
  const out = JSON.parse(result.stdout);
  if (out.schema !== "evidence-v1" || !out.plan_hash) throw new Error("invalid evidence-v1 response");
  return {...out, backend:"rust", fallback:false, base_fingerprint:baseFingerprint(plan)};
}
function analyzePlanWithFallback(plan, binary, timeoutMs=10000) {
  try { return analyzePlan(plan,binary,timeoutMs); }
  catch (error) { return {schema:"evidence-v1",backend:"node-fallback",fallback:true,status:"degraded",base_fingerprint:baseFingerprint(plan),plan_hash:baseFingerprint(plan),metrics:{area:(plan.instances||[]).reduce((s,i)=>s+Math.max(0,i.bbox?.width||0)*Math.max(0,i.bbox?.height||0),0),overlap_area:null,hpwl:null},error:String(error)}; }
}
module.exports = { analyzePlan, analyzePlanWithFallback, baseFingerprint };
