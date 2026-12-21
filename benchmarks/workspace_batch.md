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
