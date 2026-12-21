# Batch workspace audits

Build with `cargo build --release`. Set FLOORPLAN_CORE_BIN to the absolute
path of the release executable. In Node, pass arrays of auditWorkspace
arguments to the async API exported by check_routing.js.

```js
const results = await auditBatch([[work], [work, null, "demo/input_pair"]]);
```

Each batch owns one Rust process. Requests run serially in order with
one JSON line per workspace and a 30 second response timeout. A failed
worker switches to JS for the remaining jobs. Check connectivityBackend
on each result because JS cannot infer all child bridges. No daemon
or workspace cache survives the call. The synchronous API is unchanged.

To benchmark a published demo/receiver workspace, run
`node benchmarks/workspace_batch.cjs WORK /absolute/path/to/floorplan-core 20`.
The script checks result parity, warms both paths and reports median
elapsed milliseconds over five alternating rounds in a single Node process.

## Incremental audits

Each batch gets its own cache. Pass the same createAuditCache() result as
the second argument to auditBatch to reuse it across batches, or null to
force full audits. auditWorkspace always computes a fresh reference.
Cache stats count report hits, transformed pieces reused or built, and
model resets. Limits are 64 reports and 2048 instance pieces per cache.

Model input changes reset all entries. A routing edit reuses unchanged
instance geometry and reports outside the edited dependency subtree.
Affected targets rerun the complete rule set to retain cross-instance
checks. Rule and calibration edits invalidate reports. Use an absolute
Rust executable path. Use published, stable workspace snapshots and
finish each file update between requests. Concurrent writers do not
get transaction isolation.

Run python3 benchmarks/run_workspace.py for repeated audits and ten
parent edits interleaved with child audits. Both compare full reports.

### Network reuse

Within a cached Rust batch, up to 512 net entries are retained. Matching
requires identical net inputs (including child geometry, ports, vias and
boxes), tolerance and bounds. Device plates and cross-net rules are still
checked. Node stores up to 128 layer/via sweep permutations, reused only
when each X start matches, always using the current objects. Inspect
netHits, netChecks and indexHits in cache.stats. Passing null disables
both reuse paths. The Rust cache expires when the batch worker exits.

Run python3 benchmarks/net_reuse.py for an isolated synthetic test of
16 dense nets with 250 coincident segments each, changing one port in
each of ten frames. This excludes Node and is not a production layout.
