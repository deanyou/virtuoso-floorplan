"use strict";
const { spawnSync } = require("node:child_process");

/** Invoke the optional Rust core without changing the existing Node workflow. */
function analyzePlan(plan, binary = process.env.FLOORPLAN_CORE_BIN || "floorplan-core") {
  const result = spawnSync(binary, [], {
    input: JSON.stringify(plan), encoding: "utf8", maxBuffer: 16 * 1024 * 1024
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr || `floorplan-core exited ${result.status}`);
  return JSON.parse(result.stdout);
}
module.exports = { analyzePlan };
